import { NextRequest } from 'next/server';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import { isUuid, jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { normalizeAiDraft } from '@/lib/ai/draft-utils';

export async function GET(
  _req: NextRequest,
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

    const [convs, messages, auditRows] = await runAsTenant(user.id, (txn) => [
      txn`
        SELECT id, title, draft_json, created_at, updated_at
        FROM ai_conversations
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
        LIMIT 1
      `,
      txn`
        SELECT id, conversation_id, role, content, ui_payload, created_at
        FROM ai_messages
        WHERE conversation_id = ${id}::uuid AND user_id = ${user.id}::uuid
        ORDER BY created_at ASC
        LIMIT 100
      `,
      txn`
        SELECT id, status
        FROM ai_audit_logs
        WHERE conversation_id = ${id}::uuid AND user_id = ${user.id}::uuid
        ORDER BY created_at DESC
        LIMIT 50
      `,
    ]);

    if (convs.length === 0) {
      return jsonNoStore({ error: 'Conversation not found' }, 404);
    }

    const actionStatuses: Record<string, string> = {};
    for (const a of auditRows) {
      actionStatuses[String(a.id)] = String(a.status);
    }

    return jsonNoStore({
      conversation: {
        ...convs[0],
        draft_json: normalizeAiDraft(convs[0].draft_json),
      },
      messages,
      actionStatuses,
    });
  } catch (error) {
    return serverErrorJson('GET /api/ai/conversations/[id] error:', error);
  }
}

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

    const body = (await req.json().catch(() => ({}))) as {
      title?: string;
      is_archived?: boolean;
    };

    const nextTitle =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 100)
        : null;
    const isArchived =
      typeof body.is_archived === 'boolean' ? body.is_archived : null;

    const updated = await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE ai_conversations SET
          title = COALESCE(${nextTitle}, title),
          is_archived = COALESCE(${isArchived}, is_archived),
          updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
        RETURNING id, title, draft_json, is_archived, updated_at
      `
    );

    if (updated.length === 0) {
      return jsonNoStore({ error: 'Conversation not found' }, 404);
    }

    return jsonNoStore({
      ...updated[0],
      draft_json: normalizeAiDraft(updated[0].draft_json),
    });
  } catch (error) {
    return serverErrorJson('PATCH /api/ai/conversations/[id] error:', error);
  }
}

export async function DELETE(
  _req: NextRequest,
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

    const deleted = await queryAsTenant(
      user.id,
      (txn) => txn`
        DELETE FROM ai_conversations
        WHERE id = ${id}::uuid AND user_id = ${user.id}::uuid
        RETURNING id
      `
    );
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Conversation not found' }, 404);
    }
    return jsonNoStore({ ok: true });
  } catch (error) {
    return serverErrorJson('DELETE /api/ai/conversations/[id] error:', error);
  }
}
