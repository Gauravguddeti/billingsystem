import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'groq-sdk/resources/chat/completions';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import { isUuid } from '@/lib/api-auth';
import { createEmptyAiDraft, normalizeAiDraft } from '@/lib/ai/draft-utils';
import { applyMemoriesToDraft, getActiveUserMemories } from '@/lib/ai/memory';
import { createAiProvider, AiProvider } from '@/lib/ai/provider';
import { buildAiSystemPrompt } from '@/lib/ai/system-prompt';
import { AI_TOOL_DEFINITIONS, executeAiTool, ToolExecutionContext } from '@/lib/ai/tools';
import { AiInvoiceDraft, AiUiBlock } from '@/lib/ai/types';

export type AiStreamEvent =
  | { type: 'meta'; conversation_id: string; title: string }
  | { type: 'tool_status'; tool: string; label: string }
  | { type: 'draft'; draft: AiInvoiceDraft }
  | { type: 'delta'; text: string }
  | { type: 'ui_blocks'; blocks: AiUiBlock[] }
  | {
      type: 'done';
      conversation_id: string;
      message_id: string;
      content: string;
      draft: AiInvoiceDraft;
      ui_blocks: AiUiBlock[];
      sync_topics: string[];
    }
  | { type: 'error'; error: string };

const TOOL_LABELS: Record<string, string> = {
  search_products: 'Searching product catalog...',
  get_product_details: 'Checking product rates & sales history...',
  search_customers: 'Searching customer records...',
  get_customer_insights: 'Reviewing customer balance & history...',
  list_top_outstanding_customers: 'Calculating top pending balances...',
  search_invoices: 'Searching invoices...',
  get_invoice_details: 'Reading invoice line items...',
  get_sales_summary: 'Calculating sales summary...',
  get_business_settings: 'Checking business & category settings...',
  set_draft_customer: 'Updating invoice customer...',
  upsert_draft_item: 'Updating invoice items & checking stock...',
  update_draft_settings: 'Recalculating invoice totals...',
  reset_draft: 'Clearing invoice draft...',
  propose_update_product: 'Preparing product rate confirmation...',
  propose_save_invoice: 'Preparing final invoice summary...',
  propose_record_payment: 'Preparing payment confirmation...',
  propose_delete_record: 'Preparing delete confirmation...',
  manage_user_memory: 'Updating assistant memory...',
  execute_confirmed_action: 'Executing confirmed update...',
};

function isPureAffirmativeConfirmation(msg: string): boolean {
  const normalized = msg.trim().toLowerCase().replace(/[.!?]+$/g, '');
  if (!normalized || normalized.length > 80) return false;
  if (
    /\d|[%₹]|\b(with|and|also|but|except|change|edit|modify|instead|cancel|no|not|don't|dont|wait|add|remove|different|discount|rate|qty|quantity)\b/i.test(
      normalized
    )
  ) {
    return false;
  }
  return /^(yes|yeah|yep|yup|confirm|save|save it|save the invoice|save invoice|go ahead|proceed|ok|okay|do it|sure|update|update it|delete|delete it|approved|apply it)\b/.test(
    normalized
  );
}

export async function runAiConversationTurn(params: {
  userId: string;
  conversationId?: string | null;
  userMessage: string;
  activeRoute?: string;
  provider?: AiProvider;
  signal?: AbortSignal;
  onEvent?: (event: AiStreamEvent) => void;
}): Promise<Extract<AiStreamEvent, { type: 'done' }>> {
  const {
    userId,
    conversationId: requestedConvId,
    userMessage,
    activeRoute,
    provider = createAiProvider(),
    signal,
    onEvent,
  } = params;

  const trimmedMsg = userMessage.trim();
  if (!trimmedMsg) {
    throw new Error('Message cannot be empty');
  }
  if (trimmedMsg.length > 4000) {
    throw new Error('Message too long (max 4000 characters)');
  }

  // 1. Resolve or create conversation
  const initialMemories = await getActiveUserMemories(userId);
  let conversationId = requestedConvId && isUuid(requestedConvId) ? requestedConvId : '';
  let conversationTitle = 'New Conversation';
  let draft = applyMemoriesToDraft(createEmptyAiDraft(), initialMemories);

  if (conversationId) {
    const convRows = await queryAsTenant<{
      id: string;
      title: string;
      draft_json: unknown;
    }>(
      userId,
      (txn) => txn`
        SELECT id, title, draft_json
        FROM ai_conversations
        WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
        LIMIT 1
      `
    );
    if (convRows.length > 0) {
      conversationTitle = convRows[0].title || 'New Conversation';
      draft = normalizeAiDraft(convRows[0].draft_json);
    } else {
      conversationId = '';
    }
  }

  if (!conversationId) {
    const newConvId = randomUUID();
    const autoTitle = trimmedMsg.replace(/\s+/g, ' ').slice(0, 56) || 'New Conversation';
    await queryAsTenant(
      userId,
      (txn) => txn`
        INSERT INTO ai_conversations (id, user_id, title, draft_json)
        VALUES (${newConvId}::uuid, ${userId}::uuid, ${autoTitle}, ${JSON.stringify(draft)}::jsonb)
      `
    );
    conversationId = newConvId;
    conversationTitle = autoTitle;
  } else if (conversationTitle === 'New Conversation') {
    const autoTitle = trimmedMsg.replace(/\s+/g, ' ').slice(0, 56);
    if (autoTitle) {
      conversationTitle = autoTitle;
      await queryAsTenant(
        userId,
        (txn) => txn`
          UPDATE ai_conversations
          SET title = ${autoTitle}, updated_at = NOW()
          WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
        `
      );
    }
  }

  onEvent?.({ type: 'meta', conversation_id: conversationId, title: conversationTitle });
  onEvent?.({ type: 'draft', draft });

  // 2. Persist user message and fetch recent thread context + pending confirmation actions
  const userMsgId = randomUUID();
  const [, recentMsgs, pendingRows] = await runAsTenant(userId, (txn) => [
    txn`
      INSERT INTO ai_messages (id, conversation_id, user_id, role, content)
      VALUES (${userMsgId}::uuid, ${conversationId}::uuid, ${userId}::uuid, 'user', ${trimmedMsg})
    `,
    txn`
      SELECT role, content
      FROM ai_messages
      WHERE conversation_id = ${conversationId}::uuid AND user_id = ${userId}::uuid
      ORDER BY created_at DESC
      LIMIT 8
    `,
    txn`
      SELECT id, action_name, summary
      FROM ai_audit_logs
      WHERE user_id = ${userId}::uuid
        AND conversation_id = ${conversationId}::uuid
        AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 5
    `,
  ]);

  const orderedHistory = [...recentMsgs].reverse();

  const priorPendingActions = new Map<string, string>(
    pendingRows.map((p) => [String(p.id), String(p.action_name)])
  );

  const ctx: ToolExecutionContext = {
    userId,
    conversationId,
    draft,
    uiBlocks: [],
    syncTopics: new Set<string>(),
    lastUserMessage: trimmedMsg,
    priorPendingActions,
    createdActionIdsInTurn: new Set<string>(),
  };

  const pendingActions = pendingRows.map((p) => ({
    id: String(p.id),
    action_name: String(p.action_name),
    summary: String(p.summary),
  }));

  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content: buildAiSystemPrompt({
        draft: ctx.draft,
        pendingActions,
        activeRoute,
        memories: initialMemories,
      }),
    },
    ...orderedHistory.map((m) => ({
      role: (m.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
      content: String(m.content || ''),
    })),
  ];

  // 3. Deterministic execution when user purely confirms a prior pending action, else LLM tool loop
  let finalAssistantText = '';
  const executedToolsSummary: Array<{ name: string; status: string }> = [];
  const MAX_ROUNDS = 6;

  if (pendingActions.length > 0 && isPureAffirmativeConfirmation(trimmedMsg)) {
    const targetPending = pendingActions[0];
    onEvent?.({
      type: 'tool_status',
      tool: 'execute_confirmed_action',
      label: TOOL_LABELS.execute_confirmed_action,
    });
    const outcome = (await executeAiTool(
      'execute_confirmed_action',
      JSON.stringify({ action_id: targetPending.id }),
      ctx
    )) as {
      ok?: boolean;
      error?: string;
      receipt?: Extract<AiUiBlock, { type: 'action_receipt' }>;
    };
    executedToolsSummary.push({
      name: 'execute_confirmed_action',
      status: outcome?.ok ? 'ok' : 'error',
    });
    onEvent?.({ type: 'draft', draft: ctx.draft });
    if (outcome?.ok && outcome.receipt) {
      finalAssistantText = `${outcome.receipt.title} (${outcome.receipt.subtitle}).`;
      onEvent?.({ type: 'delta', text: finalAssistantText });
    } else if (outcome?.error) {
      finalAssistantText = outcome.error;
      onEvent?.({ type: 'delta', text: finalAssistantText });
    }
  }

  for (let round = 0; !finalAssistantText && round < MAX_ROUNDS; round++) {
    let bufferedRoundTokens = '';

    // Omit verbose tool list if a write confirmation or execution already produced the final card
    const terminalActionDone = ctx.uiBlocks.some(
      (b) => b.type === 'action_receipt' || b.type === 'confirm_action' || b.type === 'rate_editor'
    );

    const result = await provider.streamChatCompletion({
      messages,
      tools: terminalActionDone ? undefined : AI_TOOL_DEFINITIONS,
      temperature: 0.2,
      maxTokens: 700,
      signal,
      onToken: (delta) => {
        bufferedRoundTokens += delta;
        onEvent?.({ type: 'delta', text: delta });
      },
    });

    if (result.toolCalls.length === 0) {
      finalAssistantText = result.content.trim() || bufferedRoundTokens.trim();
      break;
    }

    messages.push({
      role: 'assistant',
      content: result.content || null,
      tool_calls: result.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function' as const,
        function: {
          name: tc.name,
          arguments: tc.arguments,
        },
      })),
    });

    const draftBefore = JSON.stringify(ctx.draft);

    for (const tc of result.toolCalls) {
      onEvent?.({
        type: 'tool_status',
        tool: tc.name,
        label: TOOL_LABELS[tc.name] || `Running ${tc.name}...`,
      });

      let toolOutput: unknown;
      try {
        toolOutput = await executeAiTool(tc.name, tc.arguments, ctx);
        executedToolsSummary.push({ name: tc.name, status: 'ok' });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Tool execution error';
        toolOutput = { error: errMsg };
        executedToolsSummary.push({ name: tc.name, status: 'error' });
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(toolOutput),
      });
    }

    const draftAfter = JSON.stringify(ctx.draft);
    if (draftBefore !== draftAfter) {
      onEvent?.({ type: 'draft', draft: ctx.draft });
    }

    // Refresh system prompt state so subsequent rounds see latest draft, memories & pending confirmations
    const [updatedPending, refreshedMemories] = await Promise.all([
      queryAsTenant<{ id: string; action_name: string; summary: string }>(
        userId,
        (txn) => txn`
          SELECT id, action_name, summary
          FROM ai_audit_logs
          WHERE user_id = ${userId}::uuid AND conversation_id = ${conversationId}::uuid AND status = 'pending'
          ORDER BY created_at DESC
          LIMIT 5
        `
      ),
      getActiveUserMemories(userId),
    ]);
    messages[0] = {
      role: 'system',
      content: buildAiSystemPrompt({
        draft: ctx.draft,
        pendingActions: updatedPending.map((p) => ({
          id: String(p.id),
          action_name: String(p.action_name),
          summary: String(p.summary),
        })),
        activeRoute,
        memories: refreshedMemories,
      }),
    };
  }

  if (!finalAssistantText) {
    finalAssistantText =
      ctx.uiBlocks.length > 0
        ? 'Please review the options below to continue.'
        : 'Done.';
    onEvent?.({ type: 'delta', text: finalAssistantText });
  }

  // Deduplicate identical quick_replies if multiple fired
  const dedupBlocks = deduplicateUiBlocks(ctx.uiBlocks);
  if (dedupBlocks.length > 0) {
    onEvent?.({ type: 'ui_blocks', blocks: dedupBlocks });
  }

  // 4. Persist assistant message & update conversation timestamp
  const assistantMsgId = randomUUID();
  await runAsTenant(userId, (txn) => [
    txn`
      INSERT INTO ai_messages (id, conversation_id, user_id, role, content, ui_payload, tool_calls)
      VALUES (
        ${assistantMsgId}::uuid,
        ${conversationId}::uuid,
        ${userId}::uuid,
        'assistant',
        ${finalAssistantText},
        ${dedupBlocks.length > 0 ? JSON.stringify(dedupBlocks) : null}::jsonb,
        ${executedToolsSummary.length > 0 ? JSON.stringify(executedToolsSummary) : null}::jsonb
      )
    `,
    txn`
      UPDATE ai_conversations
      SET updated_at = NOW(), draft_json = ${JSON.stringify(ctx.draft)}::jsonb
      WHERE id = ${conversationId}::uuid AND user_id = ${userId}::uuid
    `,
  ]);

  const doneEvent: Extract<AiStreamEvent, { type: 'done' }> = {
    type: 'done',
    conversation_id: conversationId,
    message_id: assistantMsgId,
    content: finalAssistantText,
    draft: ctx.draft,
    ui_blocks: dedupBlocks,
    sync_topics: Array.from(ctx.syncTopics),
  };

  onEvent?.(doneEvent);
  return doneEvent;
}

function deduplicateUiBlocks(blocks: AiUiBlock[]): AiUiBlock[] {
  const seen = new Set<string>();
  const result: AiUiBlock[] = [];
  for (const b of blocks) {
    const key =
      b.type === 'confirm_action' || b.type === 'rate_editor'
        ? `${b.type}:${b.action_id}`
        : JSON.stringify(b);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(b);
    }
  }
  return result;
}
