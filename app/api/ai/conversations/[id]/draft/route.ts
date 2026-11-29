import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import { isUuid, jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { createEmptyAiDraft, normalizeAiDraft, recalculateAiDraft } from '@/lib/ai/draft-utils';
import { applyMemoriesToDraft, getActiveUserMemories } from '@/lib/ai/memory';
import { AiInvoiceDraft } from '@/lib/ai/types';

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid conversation ID' }, 400);
    }

    const existing = await queryAsTenant<{ id: string; draft_json: unknown }>(
      user.id,
      (txn) => txn`
        SELECT id, draft_json
        FROM ai_conversations
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
        LIMIT 1
      `
    );
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Conversation not found' }, 404);
    }

    const body = (await req.json().catch(() => ({}))) as {
      reset?: boolean;
      draft?: Partial<AiInvoiceDraft>;
    };

    const nextDraft = body.reset
      ? applyMemoriesToDraft(createEmptyAiDraft(), await getActiveUserMemories(user.id))
      : recalculateAiDraft(normalizeAiDraft(body.draft ?? existing[0].draft_json));

    await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE ai_conversations
        SET draft_json = ${JSON.stringify(nextDraft)}::jsonb, updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
      `
    );

    return jsonNoStore({ ok: true, draft: nextDraft });
  } catch (error) {
    return serverErrorJson('PATCH /api/ai/conversations/[id]/draft error:', error);
  }
}
