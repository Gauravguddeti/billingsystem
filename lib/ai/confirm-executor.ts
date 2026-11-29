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
    const convId = audit.conversation_id;
    const draft = normalizeAiDraft(args.draft);

    if (!draft.customer_name.trim() || draft.items.length === 0) {
      throw new Error('Cannot save invoice: customer name and at least one item are required');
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
    const shouldDeductStock = !draft.ignore_stock && draft.type !== 'credit_note';
    const syncTopicsList = shouldDeductStock
      ? ['invoices', 'customers', 'stats', 'products']
      : ['invoices', 'customers', 'stats'];

    const txResults = await runAsTenant(userId, (txn) => {
      // Every mutation is gated on pg_advisory_xact_lock AND a.status = 'pending' in one atomic tx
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
          WHERE EXISTS (
            SELECT 1 FROM ai_audit_logs a
            WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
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
            AND EXISTS (
              SELECT 1 FROM ai_audit_logs a
              WHERE a.id = ${actionId}::uuid AND a.user_id = ${userId}::uuid AND a.status = 'pending'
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

      // Final query: atomically mark completed & persist receipt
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

      return queries;
    });

    const claimIdx = txResults.length - 1;
    const claimed = txResults[claimIdx];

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
          receipt: receiptFromResultJson('save_invoice', recheck[0].result_json),
        };
      }
      throw new Error('Action was already executed or cancelled');
    }

    const assignedNumber = String(claimed[0].invoice_number);
    const savedDraft: AiInvoiceDraft = {
      ...draft,
      saved_invoice_id: invoiceId,
      saved_invoice_number: assignedNumber,
    };

    if (convId && isUuid(convId)) {
      await queryAsTenant(
        userId,
        (txn) => txn`
          UPDATE ai_conversations
          SET draft_json = ${JSON.stringify(savedDraft)}::jsonb, updated_at = NOW()
          WHERE id = ${convId}::uuid AND user_id = ${userId}::uuid
        `
      );
    }

    const receipt = receiptFromResultJson(
      'save_invoice',
      claimed[0].result_json as Record<string, unknown> | undefined
    );
    return { ok: true, receipt, updatedDraft: savedDraft };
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

  throw new Error(`Unsupported action type: ${audit.action_name}`);
}
