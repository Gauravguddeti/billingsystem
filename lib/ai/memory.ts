import { randomUUID } from 'node:crypto';
import { queryAsTenant } from '@/lib/db';
import { isUuid } from '@/lib/api-auth';
import { applyMemoriesToDraft } from '@/lib/ai/draft-utils';
import { AiMemoryScope, AiUserMemory } from '@/lib/ai/types';

export { applyMemoriesToDraft };

export interface SaveMemoryInput {
  scope: AiMemoryScope;
  memory_key: string;
  memory_value: string;
  structured_json?: Record<string, unknown>;
  ttl_days?: number;
  confidence?: string;
}

function normalizeMemoryKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

/**
 * Fetches active (unexpired) tenant-scoped memories for a user under strict PostgreSQL RLS.
 */
export async function getActiveUserMemories(userId: string): Promise<AiUserMemory[]> {
  if (!isUuid(userId)) return [];
  try {
    const rows = await queryAsTenant<AiUserMemory>(
      userId,
      (txn) => txn`
        SELECT
          id,
          scope,
          memory_key,
          memory_value,
          COALESCE(structured_json, '{}'::jsonb) AS structured_json,
          confidence,
          last_used_at::text AS last_used_at,
          expires_at::text AS expires_at,
          created_at::text AS created_at,
          updated_at::text AS updated_at
        FROM ai_user_memories
        WHERE user_id = ${userId}::uuid
          AND (expires_at IS NULL OR expires_at > NOW())
        ORDER BY
          CASE WHEN scope = 'long_term' THEN 0 ELSE 1 END ASC,
          last_used_at DESC,
          updated_at DESC
        LIMIT 30
      `
    );
    return rows;
  } catch {
    // Graceful fallback if table hasn't been created in an ephemeral DB environment
    return [];
  }
}

/**
 * Validates and saves/upserts a user memory with smart allocation rules:
 * - Rejects transient single-invoice numbers/noise
 * - Enforces concise summaries (max 240 chars)
 * - Short-term memories default to a 14-day TTL; long-term persist indefinitely
 */
export async function saveUserMemory(
  userId: string,
  input: SaveMemoryInput
): Promise<AiUserMemory> {
  const scope: AiMemoryScope = input.scope === 'short_term' ? 'short_term' : 'long_term';
  const key = normalizeMemoryKey(input.memory_key || '');
  const value = String(input.memory_value || '').trim().slice(0, 240);

  if (!key || key.length < 2) {
    throw new Error('memory_key must be a concise snake_case identifier');
  }
  if (!value || value.length < 3) {
    throw new Error('memory_value cannot be empty');
  }
  if (/^inv[-_]?\d+$/i.test(key) || /^inv-\d+$/i.test(value)) {
    throw new Error('Single invoice numbers are transient and should not be stored in user memory');
  }

  const structured: Record<string, unknown> =
    input.structured_json && typeof input.structured_json === 'object'
      ? { ...input.structured_json }
      : {};

  // Infer structured ignore_stock if the key clearly targets stock policy
  if (
    scope === 'long_term' &&
    typeof structured.ignore_stock !== 'boolean' &&
    /(ignore_stock|skip_stock|no_stock_check)/.test(key)
  ) {
    structured.ignore_stock = !/\b(enable|require|always_check)\b/i.test(value);
  }

  const ttlDays =
    scope === 'short_term'
      ? Math.max(1, Math.min(90, Math.round(Number(input.ttl_days) || 14)))
      : null;
  const expiresAtIso =
    ttlDays !== null ? new Date(Date.now() + ttlDays * 86_400_000).toISOString() : null;
  const confidence =
    typeof input.confidence === 'string' && input.confidence.trim()
      ? input.confidence.trim().slice(0, 32)
      : 'explicit';

  const id = randomUUID();
  const rows = await queryAsTenant<AiUserMemory>(
    userId,
    (txn) => txn`
      INSERT INTO ai_user_memories (
        id, user_id, scope, memory_key, memory_value, structured_json,
        confidence, last_used_at, expires_at, created_at, updated_at
      )
      VALUES (
        ${id}::uuid,
        ${userId}::uuid,
        ${scope},
        ${key},
        ${value},
        ${JSON.stringify(structured)}::jsonb,
        ${confidence},
        NOW(),
        ${expiresAtIso}::timestamptz,
        NOW(),
        NOW()
      )
      ON CONFLICT (user_id, scope, memory_key) DO UPDATE SET
        memory_value = EXCLUDED.memory_value,
        structured_json = EXCLUDED.structured_json,
        confidence = EXCLUDED.confidence,
        last_used_at = NOW(),
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW()
      RETURNING
        id, scope, memory_key, memory_value,
        COALESCE(structured_json, '{}'::jsonb) AS structured_json,
        confidence,
        last_used_at::text AS last_used_at,
        expires_at::text AS expires_at,
        created_at::text AS created_at,
        updated_at::text AS updated_at
    `
  );

  // Clean up any expired rows for this user silently
  await queryAsTenant(
    userId,
    (txn) => txn`
      DELETE FROM ai_user_memories
      WHERE user_id = ${userId}::uuid
        AND expires_at IS NOT NULL
        AND expires_at <= NOW()
    `
  ).catch(() => {});

  return rows[0];
}

export async function deleteUserMemory(
  userId: string,
  opts: { id?: string; scope?: AiMemoryScope; memory_key?: string }
): Promise<boolean> {
  if (opts.id && isUuid(opts.id)) {
    const deleted = await queryAsTenant<{ id: string }>(
      userId,
      (txn) => txn`
        DELETE FROM ai_user_memories
        WHERE id = ${opts.id}::uuid AND user_id = ${userId}::uuid
        RETURNING id
      `
    );
    return deleted.length > 0;
  }

  const key = opts.memory_key ? normalizeMemoryKey(opts.memory_key) : '';
  if (!key) return false;

  const scopeFilter = opts.scope ?? null;
  const deleted = await queryAsTenant<{ id: string }>(
    userId,
    (txn) => txn`
      DELETE FROM ai_user_memories
      WHERE user_id = ${userId}::uuid
        AND memory_key = ${key}
        AND (${scopeFilter}::text IS NULL OR scope = ${scopeFilter}::text)
      RETURNING id
    `
  );
  return deleted.length > 0;
}

/**
 * Formats compact memory lines for injection into the AI system prompt within Groq token budget.
 */
export function formatMemoriesForPrompt(memories: AiUserMemory[]): string {
  const activeLong = memories.filter((m) => m.scope === 'long_term').slice(0, 8);
  const activeShort = memories.filter((m) => m.scope === 'short_term').slice(0, 5);

  if (activeLong.length === 0 && activeShort.length === 0) {
    return '(none yet)';
  }

  const lines: string[] = [];
  for (const m of activeLong) {
    lines.push(`[LONG-TERM] ${m.memory_key}: ${m.memory_value.slice(0, 140)}`);
  }
  for (const m of activeShort) {
    const exp = m.expires_at ? ` (expires ${m.expires_at.slice(0, 10)})` : '';
    lines.push(`[SHORT-TERM] ${m.memory_key}: ${m.memory_value.slice(0, 140)}${exp}`);
  }
  return lines.join('\n');
}
