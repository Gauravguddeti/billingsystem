import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import { isUuid, jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { executePendingAiAction } from '@/lib/ai/confirm-executor';

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await req.json().catch(() => ({}))) as {
      action_id?: string;
      decision?: 'confirm' | 'cancel';
      override_rate?: number | string;
      override_mrp?: number | string;
    };

    const actionId = typeof body.action_id === 'string' ? body.action_id.trim() : '';
    if (!isUuid(actionId)) {
      return jsonNoStore({ error: 'Invalid action ID' }, 400);
    }

    const decision = body.decision === 'cancel' ? 'cancel' : 'confirm';

    if (decision === 'cancel') {
      const cancelled = await queryAsTenant<{ conversation_id: string | null }>(
        user.id,
        (txn) => txn`
          UPDATE ai_audit_logs
          SET status = 'cancelled'
          WHERE id = ${actionId}::uuid AND user_id = ${user.id}::uuid AND status = 'pending'
          RETURNING conversation_id
        `
      );
      if (cancelled.length === 0) {
        return jsonNoStore({ error: 'Pending action not found or already resolved' }, 404);
      }

      const convId = cancelled[0].conversation_id;
      if (convId && isUuid(convId)) {
        await queryAsTenant(
          user.id,
          (txn) => txn`
            INSERT INTO ai_messages (id, conversation_id, user_id, role, content)
            VALUES (${randomUUID()}::uuid, ${convId}::uuid, ${user.id}::uuid, 'assistant', 'Action cancelled — no database changes were made.')
          `
        );
      }
      return jsonNoStore({ ok: true, status: 'cancelled' });
    }

    const overrideRate =
      body.override_rate !== undefined && body.override_rate !== ''
        ? Number(body.override_rate)
        : undefined;
    const overrideMrp =
      body.override_mrp !== undefined && body.override_mrp !== ''
        ? Number(body.override_mrp)
        : undefined;

    if (overrideRate !== undefined && (!Number.isFinite(overrideRate) || overrideRate < 0)) {
      return jsonNoStore({ error: 'Invalid rate override' }, 400);
    }
    if (overrideMrp !== undefined && (!Number.isFinite(overrideMrp) || overrideMrp < 0)) {
      return jsonNoStore({ error: 'Invalid MRP override' }, 400);
    }

    const outcome = await executePendingAiAction({
      userId: user.id,
      actionId,
      overrideRate,
      overrideMrp,
    });

    if (!outcome.alreadyExecuted) {
      const convRows = await queryAsTenant<{ conversation_id: string | null }>(
        user.id,
        (txn) => txn`
          SELECT conversation_id FROM ai_audit_logs WHERE id = ${actionId}::uuid AND user_id = ${user.id}::uuid LIMIT 1
        `
      );
      const convId = convRows[0]?.conversation_id;
      if (convId && isUuid(convId)) {
        await runAsTenant(user.id, (txn) => [
          txn`
            INSERT INTO ai_messages (id, conversation_id, user_id, role, content, ui_payload)
            VALUES (
              ${randomUUID()}::uuid,
              ${convId}::uuid,
              ${user.id}::uuid,
              'assistant',
              ${`Confirmed: ${outcome.receipt.title} (${outcome.receipt.subtitle})`},
              ${JSON.stringify([outcome.receipt])}::jsonb
            )
          `,
          txn`
            UPDATE ai_conversations SET updated_at = NOW()
            WHERE id = ${convId}::uuid AND user_id = ${user.id}::uuid
          `,
        ]);
      }
    }

    return jsonNoStore({ ...outcome, status: 'completed' });
  } catch (error) {
    if (error instanceof Error && (
      error.message.includes('not found') ||
      error.message.includes('Invalid') ||
      error.message.includes('cancelled') ||
      error.message.includes('Cannot')
    )) {
      return jsonNoStore({ error: error.message }, 400);
    }
    return serverErrorJson('POST /api/ai/actions/confirm error:', error);
  }
}
