import { randomUUID } from 'node:crypto';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import { prepareInvoiceMutation } from '@/lib/invoice-server';
import { isPositiveIntId, isUuid } from '@/lib/api-auth';
import { AiInvoiceDraft, AiUiBlock } from '@/lib/ai/types';
import { normalizeAiDraft } from '@/lib/ai/draft-utils';

export interface ExecutedActionOutcome {
  ok: boolean;
  alreadyExecuted?: boolean;
  error?: string;
  receipt: Extract<AiUiBlock, { type: 'action_receipt' }>;
  updatedDraft?: AiInvoiceDraft;
}

interface PendingAuditRow {
  id: string;
  action_name: string;
  entity_type: string | null;
  entity_id: string | null;
  idempotency_key: string | null;
  status: string;
  args_json: Record<string, unknown> | null;
  result_json: Record<string, unknown> | null;
  conversation_id: string | null;
}

function receiptFromResultJson(
  actionName: string,
  res: Record<string, unknown> | null | undefined
): Extract<AiUiBlock, { type: 'action_receipt' }> {
  const syncTopics = Array.isArray(res?.sync_topics)
    ? res.sync_topics.map(String)
    : ['invoices', 'customers', 'stats'];
  return {
    type: 'action_receipt',
    action_type: String(res?.action_type || actionName),
    title: String(res?.title || 'Action Completed'),
    subtitle: String(res?.subtitle || 'Executed earlier — no duplicate changes made.'),
    invoice_id: res?.invoice_id ? String(res.invoice_id) : undefined,
    invoice_number: res?.invoice_number ? String(res.invoice_number) : undefined,
    product_id: res?.product_id ? String(res.product_id) : undefined,
    sync_topics: syncTopics,
  };
}

/**
 * Executes a previously proposed & persisted pending AI write action under strict
 * PostgreSQL RLS (`app_tenant`), transaction advisory locking, and atomic gating
 * to guarantee zero duplicates under simultaneous clicks or retries.
 */
export async function executePendingAiAction(params: {
  userId: string;
  actionId: string;
  overrideRate?: number;
  overrideMrp?: number;
}): Promise<ExecutedActionOutcome> {
  const { userId, actionId, overrideRate, overrideMrp } = params;
  if (!isUuid(actionId)) {
    throw new Error('Invalid action ID');
  }

  const rows = await queryAsTenant<PendingAuditRow>(
    userId,
    (txn) => txn`
      SELECT id, action_name, entity_type, entity_id, idempotency_key, status, args_json, result_json, conversation_id
      FROM ai_audit_logs
      WHERE id = ${actionId}::uuid AND user_id = ${userId}::uuid
      LIMIT 1
    `
  );

  if (rows.length === 0) {
    throw new Error('Pending action not found or unauthorized');
  }

  const audit = rows[0];
  if (audit.status === 'cancelled') {
    throw new Error('This action was cancelled');
  }

  if (audit.status === 'completed') {
    return {
      ok: true,
      alreadyExecuted: true,
      receipt: receiptFromResultJson(audit.action_name, audit.result_json),
    };
  }

  if (audit.status !== 'pending' || !audit.args_json) {
    throw new Error('Action cannot be executed');
  }

  const args = audit.args_json;

  // ── 1. Confirmed Product Rate / Details Update ─────────────────────────────
  if (audit.action_name === 'update_product') {
    const productId = String(args.product_id || '');
    if (!isUuid(productId)) throw new Error('Invalid product ID');

    const finalRate =
      overrideRate !== undefined && Number.isFinite(overrideRate) && overrideRate >= 0
        ? Math.min(10_000_000, overrideRate)
        : args.new_rate !== undefined && args.new_rate !== null
          ? Number(args.new_rate)
          : undefined;

    const finalMrp =
      overrideMrp !== undefined && Number.isFinite(overrideMrp) && overrideMrp >= 0
        ? Math.min(10_000_000, overrideMrp)
        : args.new_mrp !== undefined && args.new_mrp !== null
          ? Number(args.new_mrp)
          : undefined;

    const newUnit =
      typeof args.new_unit === 'string' && args.new_unit.trim()
        ? args.new_unit.trim().slice(0, 20)
        : null;
    const newStock =
      args.new_stock_qty !== undefined && args.new_stock_qty !== null
        ? Math.max(0, Math.floor(Number(args.new_stock_qty)))
        : null;

    const txResults = await runAsTenant(userId, (txn) => [
      txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
      txn`
        UPDATE product_rates SET
          rate = COALESCE(${finalRate ?? null}, rate),
          mrp = COALESCE(${finalMrp ?? null}, mrp),
          unit = COALESCE(${newUnit}, unit),
          stock_qty = COALESCE(${newStock}, stock_qty),
          updated_at = NOW()
        WHERE id = ${productId}::uuid
          AND user_id = ${userId}::uuid
          AND EXISTS (
            SELECT 1 FROM ai_audit_logs a
            WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
          )
        RETURNING *
      `,
      txn`
        UPDATE ai_audit_logs a
        SET
          status = 'completed',
          result_json = jsonb_build_object(
            'type', 'action_receipt',
            'action_type', 'update_product',
            'title', 'Updated ' || p.name,
            'subtitle', 'New Rate: ₹' || TRIM(TO_CHAR(p.rate, 'FM999999990.00')) || ' / ' || COALESCE(p.unit, 'Pcs'),
            'product_id', p.id::text,
            'sync_topics', '["products"]'::jsonb
          )
        FROM product_rates p
        WHERE a.id = ${actionId}::uuid
          AND a.user_id = ${userId}::uuid
          AND a.status = 'pending'
          AND p.id = ${productId}::uuid
          AND p.user_id = ${userId}::uuid
        RETURNING a.id, a.result_json
      `,
    ]);

    const claimed = txResults[2];
    if (!claimed || claimed.length === 0) {
      const recheck = await queryAsTenant<PendingAuditRow>(
        userId,
        (txn) => txn`
          SELECT id, action_name, status, result_json
          FROM ai_audit_logs
          WHERE id = ${actionId}::uuid AND user_id = ${userId}::uuid
          LIMIT 1
        `
      );
      if (recheck[0]?.status === 'completed') {
        return {
          ok: true,
          alreadyExecuted: true,
          receipt: receiptFromResultJson('update_product', recheck[0].result_json),
        };
      }
      throw new Error('Product not found or action cancelled');
    }

    const receipt = receiptFromResultJson(
      'update_product',
      claimed[0].result_json as Record<string, unknown> | undefined
    );
    return { ok: true, receipt };
  }

  // ── 2. Confirmed Save Invoice ──────────────────────────────────────────────
  if (audit.action_name === 'save_invoice') {
    const draft = normalizeAiDraft(args.draft);
    return executeSaveInvoiceFromDraft({
      userId,
      draft,
      conversationId: audit.conversation_id,
      pendingActionId: actionId,
    });
  }

  // ── 3. Confirmed Payment Status Update ─────────────────────────────────────
  if (audit.action_name === 'record_payment') {
    const invoiceId = String(args.invoice_id || '');
    if (!isUuid(invoiceId)) throw new Error('Invalid invoice ID');

    const status = ['paid', 'partial', 'unpaid'].includes(String(args.payment_status || ''))
      ? String(args.payment_status)
      : 'paid';
    const notes = typeof args.payment_notes === 'string' ? args.payment_notes.slice(0, 500) : null;

    const existing = await queryAsTenant<{ grand_total: string | number; invoice_number: string }>(
      userId,
      (txn) => txn`
        SELECT grand_total, invoice_number
        FROM invoices
        WHERE id = ${invoiceId}::uuid AND user_id = ${userId}::uuid AND COALESCE(is_deleted, false) = false
      `
    );
    if (existing.length === 0) {
      throw new Error('Invoice not found or unauthorized');
    }

    const totalAmt = Number(existing[0].grand_total) || 0;
    const rawPaid = Number(args.amount_paid ?? 0);
    const amountPaid =
      status === 'paid'
        ? totalAmt
        : status === 'partial'
          ? Math.max(0, Math.min(totalAmt, Number.isFinite(rawPaid) ? rawPaid : 0))
          : 0;

    const txResults = await runAsTenant(userId, (txn) => [
      txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
      txn`
        UPDATE invoices SET
          payment_status = ${status},
          paid_at = CASE WHEN ${status} = 'paid' THEN NOW() ELSE NULL END,
          amount_paid = ${amountPaid},
          payment_date = CASE WHEN ${status} = 'unpaid' THEN NULL ELSE (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date END,
          payment_notes = COALESCE(${notes}, payment_notes),
          updated_at = NOW()
        WHERE id = ${invoiceId}::uuid
          AND user_id = ${userId}::uuid
          AND COALESCE(is_deleted, false) = false
          AND EXISTS (
            SELECT 1 FROM ai_audit_logs a
            WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
          )
        RETURNING id, invoice_number, customer_name, payment_status, amount_paid, grand_total
      `,
      txn`
        UPDATE ai_audit_logs a
        SET
          status = 'completed',
          result_json = jsonb_build_object(
            'type', 'action_receipt',
            'action_type', 'record_payment',
            'title', 'Payment Updated — ' || i.invoice_number,
            'subtitle', i.customer_name || ' • Status: ' || UPPER(${status}) || ' (₹' || TRIM(TO_CHAR(${amountPaid}::numeric, 'FM999999990.00')) || ' / ₹' || TRIM(TO_CHAR(i.grand_total, 'FM999999990.00')) || ')',
            'invoice_id', i.id::text,
            'invoice_number', i.invoice_number,
            'sync_topics', '["invoices","customers","stats"]'::jsonb
          )
        FROM invoices i
        WHERE a.id = ${actionId}::uuid
          AND a.user_id = ${userId}::uuid
          AND a.status = 'pending'
          AND i.id = ${invoiceId}::uuid
          AND i.user_id = ${userId}::uuid
        RETURNING a.id, a.result_json
      `,
    ]);

    const claimed = txResults[2];
    if (!claimed || claimed.length === 0) {
      const recheck = await queryAsTenant<PendingAuditRow>(
        userId,
        (txn) => txn`
          SELECT id, action_name, status, result_json
          FROM ai_audit_logs
          WHERE id = ${actionId}::uuid AND user_id = ${userId}::uuid
          LIMIT 1
        `
      );
      if (recheck[0]?.status === 'completed') {
        return {
          ok: true,
          alreadyExecuted: true,
          receipt: receiptFromResultJson('record_payment', recheck[0].result_json),
        };
      }
      throw new Error('Invoice update failed or action was cancelled');
    }

    const receipt = receiptFromResultJson(
      'record_payment',
      claimed[0].result_json as Record<string, unknown> | undefined
    );
    return { ok: true, receipt };
  }

  // ── 4. Confirmed Record Deletion (Mandatory Second-Turn / Card Confirm) ────
  if (audit.action_name === 'delete_record') {
    const entityType = String(args.entity_type || audit.entity_type || '').toLowerCase();
    const entityId = String(args.entity_id || audit.entity_id || '');
    if (!['invoice', 'product', 'customer'].includes(entityType) || !isUuid(entityId)) {
      throw new Error('Invalid delete target');
    }

    const txResults = await runAsTenant(userId, (txn) => {
      if (entityType === 'invoice') {
        return [
          txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
          txn`
            WITH mutated AS (
              UPDATE invoices
              SET is_deleted = true, updated_at = NOW()
              WHERE id = ${entityId}::uuid
                AND user_id = ${userId}::uuid
                AND COALESCE(is_deleted, false) = false
                AND EXISTS (
                  SELECT 1 FROM ai_audit_logs a
                  WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
                )
              RETURNING id, invoice_number AS label
            )
            UPDATE ai_audit_logs a
            SET
              status = 'completed',
              entity_id = m.id::text,
              result_json = jsonb_build_object(
                'type', 'action_receipt',
                'action_type', 'delete_record',
                'title', 'Deleted Invoice ' || m.label,
                'subtitle', 'Soft-deleted safely to preserve GST numbering history',
                'invoice_id', m.id::text,
                'invoice_number', m.label,
                'sync_topics', '["invoices","customers","stats"]'::jsonb
              )
            FROM mutated m
            WHERE a.id = ${actionId}::uuid
              AND a.user_id = ${userId}::uuid
              AND a.status = 'pending'
            RETURNING a.id, a.result_json
          `,
        ];
      }

      if (entityType === 'product') {
        return [
          txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
          txn`
            WITH mutated AS (
              DELETE FROM product_rates
              WHERE id = ${entityId}::uuid
                AND user_id = ${userId}::uuid
                AND EXISTS (
                  SELECT 1 FROM ai_audit_logs a
                  WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
                )
              RETURNING id, name AS label
            )
            UPDATE ai_audit_logs a
            SET
              status = 'completed',
              entity_id = m.id::text,
              result_json = jsonb_build_object(
                'type', 'action_receipt',
                'action_type', 'delete_record',
                'title', 'Deleted Product ' || m.label,
                'subtitle', 'Removed from product catalog',
                'product_id', m.id::text,
                'sync_topics', '["products"]'::jsonb
              )
            FROM mutated m
            WHERE a.id = ${actionId}::uuid
              AND a.user_id = ${userId}::uuid
              AND a.status = 'pending'
            RETURNING a.id, a.result_json
          `,
        ];
      }

      return [
        txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
        txn`
          WITH mutated AS (
            DELETE FROM customers
            WHERE id = ${entityId}::uuid
              AND user_id = ${userId}::uuid
              AND EXISTS (
                SELECT 1 FROM ai_audit_logs a
                WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
              )
            RETURNING id, name AS label
          )
          UPDATE ai_audit_logs a
          SET
            status = 'completed',
            entity_id = m.id::text,
            result_json = jsonb_build_object(
              'type', 'action_receipt',
              'action_type', 'delete_record',
              'title', 'Deleted Customer ' || m.label,
              'subtitle', 'Customer profile removed cleanly',
              'sync_topics', '["customers","stats"]'::jsonb
            )
          FROM mutated m
          WHERE a.id = ${actionId}::uuid
            AND a.user_id = ${userId}::uuid
            AND a.status = 'pending'
          RETURNING a.id, a.result_json
        `,
      ];
    });

    const claimed = txResults[1];
    if (!claimed || claimed.length === 0) {
      const recheck = await queryAsTenant<PendingAuditRow>(
        userId,
        (txn) => txn`
          SELECT id, action_name, status, result_json
          FROM ai_audit_logs
          WHERE id = ${actionId}::uuid AND user_id = ${userId}::uuid
          LIMIT 1
        `
      );
      if (recheck[0]?.status === 'completed') {
        return {
          ok: true,
          alreadyExecuted: true,
          receipt: receiptFromResultJson('delete_record', recheck[0].result_json),
        };
      }
      throw new Error('Target record not found, already deleted, or action cancelled');
    }

    const receipt = receiptFromResultJson(
      'delete_record',
      claimed[0].result_json as Record<string, unknown> | undefined
    );
    return { ok: true, receipt };
  }

  throw new Error(`Unsupported action type: ${audit.action_name}`);
}

/**
 * Shared atomic invoice save path used by both confirmed `save_invoice` cards
 * and direct 1-click Save on `AiDraftInvoiceCard`. Uses advisory locking and DB
 * guards so double-clicks or concurrent requests never allocate duplicate numbers.
 */
export async function executeSaveInvoiceFromDraft(params: {
  userId: string;
  draft: AiInvoiceDraft;
  conversationId?: string | null;
  pendingActionId?: string;
}): Promise<ExecutedActionOutcome> {
  const { userId, draft: rawDraft, conversationId, pendingActionId } = params;
  const draft = normalizeAiDraft(rawDraft);
  const convId = conversationId && isUuid(conversationId) ? conversationId : null;
  const actionId = pendingActionId && isUuid(pendingActionId) ? pendingActionId : null;

  if (!draft.customer_name.trim() || draft.items.length === 0) {
    throw new Error('Cannot save invoice: customer name and at least one item are required');
  }

  // Short-circuit if draft already carries a saved invoice ID
  if (!actionId && draft.saved_invoice_id && draft.saved_invoice_number) {
    const syncTopicsList =
      !draft.ignore_stock && draft.type !== 'credit_note'
        ? ['invoices', 'customers', 'stats', 'products']
        : ['invoices', 'customers', 'stats'];
    return {
      ok: true,
      alreadyExecuted: true,
      updatedDraft: draft,
      receipt: {
        type: 'action_receipt',
        action_type: 'save_invoice',
        title: `Saved ${draft.saved_invoice_number}`,
        subtitle: `${draft.customer_name} • Total ₹${draft.grand_total.toFixed(2)} (${draft.total_qty} qty)`,
        invoice_id: draft.saved_invoice_id,
        invoice_number: draft.saved_invoice_number,
        sync_topics: syncTopicsList,
      },
    };
  }

  const prep = await prepareInvoiceMutation(userId, {
    date: draft.date,
    customer_name: draft.customer_name,
    customer_address: draft.customer_address,
    customer_phone: draft.customer_phone,
    customer_gstin: draft.customer_gstin,
    tax_inclusive: draft.tax_inclusive,
    discount: draft.discount,
    discount_amount: draft.discount_amount,
    category_id: draft.category_id,
    type: draft.type,
    items: draft.items.map((it) => ({
      item_name: it.item_name,
      hsn: it.hsn,
      quantity: it.quantity,
      unit: it.unit,
      rate: it.rate,
      mrp: it.mrp,
      free_qty: it.free_qty,
      free_unit: it.free_unit,
      discount: it.discount,
      discount_amount: it.discount_amount,
    })),
  });

  if (prep.errorResponse) {
    const errBody = (await prep.errorResponse.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || 'Invoice validation failed');
  }
  const p = prep.prepared;

  // Resolve business ID safely under RLS
  let businessId: string | null = null;
  if (draft.business_id && isPositiveIntId(String(draft.business_id))) {
    const bizCheck = await queryAsTenant<{ id: string }>(
      userId,
      (txn) => txn`
        SELECT id::text AS id FROM businesses WHERE id = ${String(draft.business_id)}::bigint AND user_id = ${userId}::uuid LIMIT 1
      `
    );
    if (bizCheck.length > 0) businessId = bizCheck[0].id;
  }
  if (!businessId) {
    const defaultBiz = await queryAsTenant<{ id: string }>(
      userId,
      (txn) => txn`
        SELECT id::text AS id FROM businesses WHERE user_id = ${userId}::uuid ORDER BY is_default DESC, created_at ASC LIMIT 1
      `
    );
    if (defaultBiz.length > 0) businessId = defaultBiz[0].id;
  }

  const invoiceId = randomUUID();
  const auditRecordId = actionId ?? randomUUID();
  const shouldDeductStock = !draft.ignore_stock && draft.type !== 'credit_note';
  const syncTopicsList = shouldDeductStock
    ? ['invoices', 'customers', 'stats', 'products']
    : ['invoices', 'customers', 'stats'];
  const hasActionGate = Boolean(actionId);

  const txResults = await runAsTenant(userId, (txn) => {
    const queries = [
      txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
      txn`
        INSERT INTO user_invoice_sequences (user_id, last_sequence, updated_at)
        SELECT
          ${userId}::uuid,
          COALESCE((
            SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
            FROM invoices
            WHERE user_id = ${userId}::uuid AND invoice_number ~ '^INV-[0-9]+$'
          ), 0) + 1,
          NOW()
        WHERE (
          (${hasActionGate}::boolean = true AND EXISTS (
            SELECT 1 FROM ai_audit_logs a
            WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
          ))
          OR (
            ${hasActionGate}::boolean = false AND (
              ${convId}::uuid IS NULL
              OR EXISTS (
                SELECT 1 FROM ai_conversations c
                WHERE c.id = ${convId}::uuid
                  AND c.user_id = ${userId}::uuid
                  AND COALESCE(c.draft_json->>'saved_invoice_id', '') = ''
              )
            )
          )
        )
        ON CONFLICT (user_id) DO UPDATE SET
          last_sequence = GREATEST(
            user_invoice_sequences.last_sequence,
            COALESCE((
              SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
              FROM invoices
              WHERE user_id = ${userId}::uuid AND invoice_number ~ '^INV-[0-9]+$'
            ), 0)
          ) + 1,
          updated_at = NOW()
        RETURNING last_sequence
      `,
      txn`
        INSERT INTO invoices (
          id, user_id, business_id, category_id, invoice_number, date,
          customer_name, customer_address, customer_phone, customer_gstin,
          tax_inclusive, discount, subtotal, discount_amount, after_discount,
          taxable_amount, cgst, sgst, igst, grand_total, total_quantity,
          total_items, amount_words, type, payment_status
        )
        SELECT
          ${invoiceId}::uuid, ${userId}::uuid, ${businessId}, ${p.categoryId},
          'INV-' || LPAD(seq.last_sequence::text, 3, '0'),
          ${p.invoiceDate}::date,
          ${p.customerName}, ${p.customerAddress}, ${p.customerPhone}, ${p.customerGstin},
          ${p.taxInclusive}, ${p.discountPct}, ${p.subtotal}, ${p.effectiveDiscAmt}, ${p.afterDisc},
          ${p.taxableAmount}, ${p.cgstTotal}, ${p.sgstTotal}, ${p.igstTotal}, ${p.grandTotal}, ${p.totalQty},
          ${p.itemsCount}, ${p.amountWords}, ${draft.type}, 'unpaid'
        FROM user_invoice_sequences seq
        WHERE seq.user_id = ${userId}::uuid
          AND (
            (${hasActionGate}::boolean = true AND EXISTS (
              SELECT 1 FROM ai_audit_logs a
              WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
            ))
            OR (
              ${hasActionGate}::boolean = false AND (
                ${convId}::uuid IS NULL
                OR EXISTS (
                  SELECT 1 FROM ai_conversations c
                  WHERE c.id = ${convId}::uuid
                    AND c.user_id = ${userId}::uuid
                    AND COALESCE(c.draft_json->>'saved_invoice_id', '') = ''
                )
              )
            )
          )
        RETURNING *, date::text AS date
      `,
      txn`
        INSERT INTO invoice_items (
          invoice_id, item_name, hsn, quantity, unit, rate,
          free_qty, free_unit, discount, base_amount,
          cgst, sgst, total, mrp, discount_amount, sort_order
        )
        SELECT
          ${invoiceId}::uuid, x.item_name, x.hsn, x.quantity, x.unit, x.rate,
          x.free_qty, x.free_unit, x.discount, x.base_amount,
          x.cgst, x.sgst, x.total, x.mrp, x.discount_amount, x.sort_order
        FROM jsonb_to_recordset(${p.itemsJson}::jsonb) AS x(
          item_name text, hsn text, quantity numeric, unit text, rate numeric,
          free_qty numeric, free_unit text, discount numeric, base_amount numeric,
          cgst numeric, sgst numeric, total numeric, mrp numeric, discount_amount numeric, sort_order integer
        )
        WHERE EXISTS (
          SELECT 1 FROM invoices i WHERE i.id = ${invoiceId}::uuid AND i.user_id = ${userId}::uuid
        )
      `,
      txn`
        INSERT INTO customers (user_id, name, address, phone, gstin)
        SELECT ${userId}::uuid, ${p.customerName}, ${p.customerAddress}, ${p.customerPhone}, ${p.customerGstin}
        WHERE EXISTS (
          SELECT 1 FROM invoices i WHERE i.id = ${invoiceId}::uuid AND i.user_id = ${userId}::uuid
        )
        ON CONFLICT (user_id, name)
        DO UPDATE SET
          address = COALESCE(NULLIF(EXCLUDED.address, ''), customers.address),
          phone = COALESCE(NULLIF(EXCLUDED.phone, ''), customers.phone),
          gstin = COALESCE(NULLIF(EXCLUDED.gstin, ''), customers.gstin),
          updated_at = NOW()
      `,
    ];

    if (shouldDeductStock) {
      for (const it of draft.items) {
        if (it.product_id && isUuid(it.product_id) && it.quantity > 0) {
          queries.push(
            txn`
              UPDATE product_rates
              SET stock_qty = GREATEST(0, stock_qty - ${Math.round(it.quantity)}), updated_at = NOW()
              WHERE id = ${it.product_id}::uuid
                AND user_id = ${userId}::uuid
                AND stock_qty IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM invoices i WHERE i.id = ${invoiceId}::uuid AND i.user_id = ${userId}::uuid
                )
            `
          );
        }
      }
    }

    if (convId) {
      queries.push(
        txn`
          UPDATE ai_conversations c
          SET
            draft_json = ${JSON.stringify(draft)}::jsonb || jsonb_build_object(
              'saved_invoice_id', i.id::text,
              'saved_invoice_number', i.invoice_number
            ),
            updated_at = NOW()
          FROM invoices i
          WHERE c.id = ${convId}::uuid
            AND c.user_id = ${userId}::uuid
            AND i.id = ${invoiceId}::uuid
            AND i.user_id = ${userId}::uuid
        `
      );
    }

    if (actionId) {
      queries.push(
        txn`
          UPDATE ai_audit_logs a
          SET
            status = 'completed',
            entity_id = ${invoiceId},
            result_json = jsonb_build_object(
              'type', 'action_receipt',
              'action_type', 'save_invoice',
              'title', 'Saved ' || i.invoice_number,
              'subtitle', i.customer_name || ' • Total ₹' || TRIM(TO_CHAR(i.grand_total, 'FM999999990.00')) || ' (' || i.total_quantity || ' qty)',
              'invoice_id', i.id::text,
              'invoice_number', i.invoice_number,
              'sync_topics', ${JSON.stringify(syncTopicsList)}::jsonb
            )
          FROM invoices i
          WHERE a.id = ${actionId}::uuid
            AND a.user_id = ${userId}::uuid
            AND a.status = 'pending'
            AND i.id = ${invoiceId}::uuid
            AND i.user_id = ${userId}::uuid
          RETURNING a.id, a.result_json, i.invoice_number
        `
      );
    } else {
      if (convId) {
        queries.push(
          txn`
            UPDATE ai_audit_logs a
            SET
              status = 'completed',
              entity_id = ${invoiceId},
              result_json = jsonb_build_object(
                'type', 'action_receipt',
                'action_type', 'save_invoice',
                'title', 'Saved ' || i.invoice_number,
                'subtitle', i.customer_name || ' • Total ₹' || TRIM(TO_CHAR(i.grand_total, 'FM999999990.00')) || ' (' || i.total_quantity || ' qty)',
                'invoice_id', i.id::text,
                'invoice_number', i.invoice_number,
                'sync_topics', ${JSON.stringify(syncTopicsList)}::jsonb
              )
            FROM invoices i
            WHERE a.conversation_id = ${convId}::uuid
              AND a.user_id = ${userId}::uuid
              AND a.action_name = 'save_invoice'
              AND a.status = 'pending'
              AND i.id = ${invoiceId}::uuid
              AND i.user_id = ${userId}::uuid
          `
        );
      }

      queries.push(
        txn`
          INSERT INTO ai_audit_logs (
            id, user_id, conversation_id, idempotency_key, action_name,
            risk_tier, entity_type, entity_id, summary, args_json, result_json, status
          )
          SELECT
            ${auditRecordId}::uuid,
            ${userId}::uuid,
            ${convId}::uuid,
            ${`direct-save:${invoiceId}`},
            'save_invoice',
            'write',
            'invoice',
            i.id::text,
            'Direct save ' || i.invoice_number || ' for ' || i.customer_name,
            ${JSON.stringify({ direct: true })}::jsonb,
            jsonb_build_object(
              'type', 'action_receipt',
              'action_type', 'save_invoice',
              'title', 'Saved ' || i.invoice_number,
              'subtitle', i.customer_name || ' • Total ₹' || TRIM(TO_CHAR(i.grand_total, 'FM999999990.00')) || ' (' || i.total_quantity || ' qty)',
              'invoice_id', i.id::text,
              'invoice_number', i.invoice_number,
              'sync_topics', ${JSON.stringify(syncTopicsList)}::jsonb
            ),
            'completed'
          FROM invoices i
          WHERE i.id = ${invoiceId}::uuid AND i.user_id = ${userId}::uuid
          ON CONFLICT DO NOTHING
          RETURNING id, result_json, ${invoiceId}::text AS invoice_id
        `
      );
    }

    return queries;
  });

  const claimIdx = txResults.length - 1;
  const claimed = txResults[claimIdx];

  if (!claimed || claimed.length === 0) {
    if (actionId) {
      const recheck = await queryAsTenant<PendingAuditRow>(
        userId,
        (txn) => txn`
          SELECT id, action_name, status, result_json
          FROM ai_audit_logs
          WHERE id = ${actionId}::uuid AND user_id = ${userId}::uuid
          LIMIT 1
        `
      );
      if (recheck[0]?.status === 'completed') {
        return {
          ok: true,
          alreadyExecuted: true,
          receipt: receiptFromResultJson('save_invoice', recheck[0].result_json),
        };
      }
      throw new Error('Action was already executed or cancelled');
    }

    if (convId) {
      const recheckConv = await queryAsTenant<{ draft_json: unknown }>(
        userId,
        (txn) => txn`
          SELECT draft_json FROM ai_conversations
          WHERE id = ${convId}::uuid AND user_id = ${userId}::uuid
          LIMIT 1
        `
      );
      const latestDraft = normalizeAiDraft(recheckConv[0]?.draft_json);
      if (latestDraft.saved_invoice_id && latestDraft.saved_invoice_number) {
        return {
          ok: true,
          alreadyExecuted: true,
          updatedDraft: latestDraft,
          receipt: {
            type: 'action_receipt',
            action_type: 'save_invoice',
            title: `Saved ${latestDraft.saved_invoice_number}`,
            subtitle: `${latestDraft.customer_name} • Total ₹${latestDraft.grand_total.toFixed(2)} (${latestDraft.total_qty} qty)`,
            invoice_id: latestDraft.saved_invoice_id,
            invoice_number: latestDraft.saved_invoice_number,
            sync_topics: syncTopicsList,
          },
        };
      }
    }

    throw new Error('Could not save draft invoice');
  }

  const receipt = receiptFromResultJson(
    'save_invoice',
    claimed[0].result_json as Record<string, unknown> | undefined
  );
  const assignedNumber = receipt.invoice_number || String(claimed[0].invoice_number || '');
  const savedDraft: AiInvoiceDraft = {
    ...draft,
    saved_invoice_id: invoiceId,
    saved_invoice_number: assignedNumber,
  };

  return { ok: true, receipt, updatedDraft: savedDraft };
}
