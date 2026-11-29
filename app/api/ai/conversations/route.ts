import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import { jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { createEmptyAiDraft, normalizeAiDraft } from '@/lib/ai/draft-utils';
import { applyMemoriesToDraft, getActiveUserMemories } from '@/lib/ai/memory';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const rows = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT id, title, draft_json, created_at, updated_at
        FROM ai_conversations
        WHERE user_id = ${user.id}::uuid AND COALESCE(is_archived, false) = false
        ORDER BY updated_at DESC
        LIMIT 30
      `
    );

    return jsonNoStore(
      rows.map((r) => ({
        ...r,
        draft_json: normalizeAiDraft(r.draft_json),
      }))
    );
  } catch (error) {
    return serverErrorJson('GET /api/ai/conversations error:', error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await req.json().catch(() => ({}))) as { title?: string };
    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 100)
        : 'New Conversation';

    const convId = randomUUID();
    const memories = await getActiveUserMemories(user.id);
    const emptyDraft = applyMemoriesToDraft(createEmptyAiDraft(), memories);

    const rows = await queryAsTenant(
      user.id,
      (txn) => txn`
        INSERT INTO ai_conversations (id, user_id, title, draft_json)
        VALUES (${convId}::uuid, ${user.id}::uuid, ${title}, ${JSON.stringify(emptyDraft)}::jsonb)
        RETURNING id, title, draft_json, created_at, updated_at
      `
    );

    return jsonNoStore({
      ...rows[0],
      draft_json: normalizeAiDraft(rows[0]?.draft_json),
    });
  } catch (error) {
    return serverErrorJson('POST /api/ai/conversations error:', error);
  }
}
