import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import { isUuid, jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { normalizeAiDraft } from '@/lib/ai/draft-utils';
import { executeSaveInvoiceFromDraft } from '@/lib/ai/confirm-executor';

export async function POST(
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

    const convRows = await queryAsTenant<{ id: string; draft_json: unknown }>(
      user.id,
      (txn) => txn`
        SELECT id, draft_json
        FROM ai_conversations
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
        LIMIT 1
      `
    );
    if (convRows.length === 0) {
      return jsonNoStore({ error: 'Conversation not found' }, 404);
    }

    const serverDraft = normalizeAiDraft(convRows[0].draft_json);
    const body = (await req.json().catch(() => ({}))) as { draft?: unknown };

    // Use latest client draft edits if unsaved, while preserving server-side saved flags
    const candidateDraft =
      !serverDraft.saved_invoice_id && body.draft && typeof body.draft === 'object'
        ? normalizeAiDraft({
            ...(body.draft as Record<string, unknown>),
            saved_invoice_id: null,
            saved_invoice_number: null,
          })
        : serverDraft;

    const outcome = await executeSaveInvoiceFromDraft({
      userId: user.id,
      draft: candidateDraft,
      conversationId: id,
    });

    // Collect any pending save_invoice action IDs that were resolved so UI cards unlock cleanly
    const resolvedRows = await queryAsTenant<{ id: string }>(
      user.id,
      (txn) => txn`
        SELECT id FROM ai_audit_logs
        WHERE user_id = ${user.id}::uuid
          AND conversation_id = ${id}::uuid
          AND action_name = 'save_invoice'
          AND status = 'completed'
        ORDER BY created_at DESC
        LIMIT 5
      `
    );

    if (!outcome.alreadyExecuted) {
      const msgId = randomUUID();
      await queryAsTenant(
        user.id,
        (txn) => txn`
          INSERT INTO ai_messages (id, conversation_id, user_id, role, content, ui_payload)
          VALUES (
            ${msgId}::uuid,
            ${id}::uuid,
            ${user.id}::uuid,
            'assistant',
            ${`Saved invoice cleanly: ${outcome.receipt.title}`},
            ${JSON.stringify([outcome.receipt])}::jsonb
          )
        `
      );
    }

    return jsonNoStore({
      ok: true,
      alreadyExecuted: Boolean(outcome.alreadyExecuted),
      receipt: outcome.receipt,
      updatedDraft: outcome.updatedDraft,
      resolvedActionIds: resolvedRows.map((r) => r.id),
    });
  } catch (error) {
    return serverErrorJson('POST /api/ai/conversations/[id]/save-draft error:', error);
  }
}
