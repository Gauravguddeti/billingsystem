import { NextRequest } from 'next/server';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import {
  getPgErrorCode,
  isPositiveIntId,
  isUuid,
  jsonNoStore,
  requireAuthUser,
  serverErrorJson,
} from '@/lib/api-auth';
import {
  buildInsertItemsQuery,
  buildSyncSequenceQuery,
  buildUpsertCustomerQuery,
  InvoiceMutationPayload,
  prepareInvoiceMutation,
} from '@/lib/invoice-server';
import { parseInvoiceSequenceNumber } from '@/lib/invoice-utils';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid invoice ID' }, 400);
    }

    const [invoices, items] = await runAsTenant(user.id, (txn) => [
      txn`
        SELECT
          *,
          date::text AS date,
          payment_date::text AS payment_date
        FROM invoices
        WHERE id = ${id}::uuid AND user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
      `,
      txn`
        SELECT *
        FROM invoice_items
        WHERE invoice_id = ${id}::uuid
        ORDER BY COALESCE(sort_order, 0) ASC, created_at ASC, id ASC
      `,
    ]);

    if (invoices.length === 0) {
      return jsonNoStore({ error: 'Invoice not found' }, 404);
    }

    return jsonNoStore({ ...invoices[0], items });
  } catch (error) {
    return serverErrorJson('GET /api/invoices/[id] error:', error);
  }
}

interface UpdateInvoiceBody extends InvoiceMutationPayload {
  _action?: 'mark_paid' | 'set_payment_status';
  payment_status?: string;
  amount_paid?: number | string;
  payment_notes?: string;
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid invoice ID' }, 400);
    }

    const existing = await queryAsTenant<{
      id: string;
      grand_total: string | number;
      invoice_number: string;
      type: string | null;
      business_id: string | number | null;
      reference_invoice_id: string | null;
    }>(
      user.id,
      (txn) => txn`
        SELECT id, grand_total, invoice_number, type, business_id, reference_invoice_id
        FROM invoices
        WHERE id = ${id}::uuid AND user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
      `
    );
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Not found or unauthorized' }, 404);
    }

    const body = (await request.json()) as UpdateInvoiceBody;

    // Action 1: Mark invoice as fully paid
    if (body._action === 'mark_paid') {
      const totalAmt = Number(existing[0].grand_total) || 0;
      const updated = await queryAsTenant(
        user.id,
        (txn) => txn`
          UPDATE invoices SET
            payment_status = 'paid',
            paid_at = NOW(),
            amount_paid = ${totalAmt},
            payment_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date,
            updated_at = NOW()
          WHERE id = ${id}::uuid AND user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
          RETURNING *, date::text AS date, payment_date::text AS payment_date
        `
      );
      return jsonNoStore(updated[0]);
    }

    // Action 2: Set explicit payment status (unpaid / partial / paid)
    if (body._action === 'set_payment_status') {
      const status = ['unpaid', 'paid', 'partial'].includes(body.payment_status || '')
        ? body.payment_status!
        : 'unpaid';
      const totalAmt = Number(existing[0].grand_total) || 0;
      const parsedPaid = Number(body.amount_paid ?? 0);
      if (status === 'partial' && (!Number.isFinite(parsedPaid) || parsedPaid < 0)) {
        return jsonNoStore({ error: 'Invalid payment amount' }, 400);
      }
      const amountPaid =
        status === 'paid'
          ? totalAmt
          : status === 'partial'
            ? Math.max(0, Math.min(totalAmt, parsedPaid))
            : 0;
      const notes =
        typeof body.payment_notes === 'string' ? body.payment_notes.slice(0, 500) : null;

      const updated = await queryAsTenant(
        user.id,
        (txn) => txn`
          UPDATE invoices SET
            payment_status = ${status},
            paid_at = CASE WHEN ${status} = 'paid' THEN NOW() ELSE NULL END,
            amount_paid = ${amountPaid},
            payment_date = CASE WHEN ${status} = 'unpaid' THEN NULL ELSE (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date END,
            payment_notes = COALESCE(${notes}, payment_notes),
            updated_at = NOW()
          WHERE id = ${id}::uuid AND user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
          RETURNING *, date::text AS date, payment_date::text AS payment_date
        `
      );
      return jsonNoStore(updated[0]);
    }

    // Full invoice update
    const prepResult = await prepareInvoiceMutation(user.id, body);
    if (prepResult.errorResponse) return prepResult.errorResponse;
    const p = prepResult.prepared;

    const invoiceNumber =
      typeof body.invoice_number === 'string' && body.invoice_number.trim()
        ? body.invoice_number.trim()
        : String(existing[0].invoice_number);
    if (invoiceNumber.length > 64) {
      return jsonNoStore({ error: 'Invoice number too long (max 64 chars)' }, 400);
    }

    let businessId: string | null =
      existing[0].business_id !== null && existing[0].business_id !== undefined
        ? String(existing[0].business_id)
        : null;
    if (
      body.business_id !== undefined &&
      body.business_id !== null &&
      String(body.business_id).trim() !== ''
    ) {
      const rawBizId = String(body.business_id).trim();
      if (!isPositiveIntId(rawBizId)) {
        return jsonNoStore({ error: 'Invalid business ID' }, 400);
      }
      const bizCheck = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM businesses
          WHERE id = ${rawBizId}::bigint AND user_id = ${user.id}
          LIMIT 1
        `
      );
      if (bizCheck.length === 0) {
        return jsonNoStore({ error: 'Invalid business selected' }, 400);
      }
      businessId = String(bizCheck[0].id);
    }

    let refInvoiceId: string | null = existing[0].reference_invoice_id ?? null;
    if (body.reference_invoice_id !== undefined) {
      if (body.reference_invoice_id === null || String(body.reference_invoice_id).trim() === '') {
        refInvoiceId = null;
      } else {
        const rawRefId = String(body.reference_invoice_id).trim();
        if (!isUuid(rawRefId) || rawRefId.toLowerCase() === id.toLowerCase()) {
          return jsonNoStore({ error: 'Invalid referenced invoice ID' }, 400);
        }
        const refCheck = await queryAsTenant<{ id: string }>(
          user.id,
          (txn) => txn`
            SELECT id::text AS id FROM invoices
            WHERE id = ${rawRefId}::uuid AND user_id = ${user.id} AND COALESCE(is_deleted, false) = false
            LIMIT 1
          `
        );
        if (refCheck.length === 0) {
          return jsonNoStore({ error: 'Referenced invoice not found' }, 400);
        }
        refInvoiceId = String(refCheck[0].id);
      }
    }

    const docType =
      body.type === 'credit_note'
        ? 'credit_note'
        : body.type === 'invoice'
          ? 'invoice'
          : String(existing[0].type || 'invoice');

    const editedSeq = parseInvoiceSequenceNumber(invoiceNumber);

    const txResults = await runAsTenant(user.id, (txn) => {
      const queries = [
        txn`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`,
        txn`
          UPDATE invoices SET
            invoice_number = ${invoiceNumber},
            date = ${p.invoiceDate}::date,
            customer_name = ${p.customerName},
            customer_address = ${p.customerAddress},
            customer_phone = ${p.customerPhone},
            customer_gstin = ${p.customerGstin},
            tax_inclusive = ${p.taxInclusive},
            discount = ${p.discountPct},
            subtotal = ${p.subtotal},
            discount_amount = ${p.effectiveDiscAmt},
            after_discount = ${p.afterDisc},
            taxable_amount = ${p.taxableAmount},
            cgst = ${p.cgstTotal},
            sgst = ${p.sgstTotal},
            igst = ${p.igstTotal},
            grand_total = ${p.grandTotal},
            total_quantity = ${p.totalQty},
            total_items = ${p.itemsCount},
            amount_words = ${p.amountWords},
            category_id = ${p.categoryId},
            business_id = ${businessId},
            reference_invoice_id = ${refInvoiceId}::uuid,
            type = ${docType},
            updated_at = NOW()
          WHERE id = ${id}::uuid AND user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
          RETURNING *, date::text AS date, payment_date::text AS payment_date
        `,
        txn`
          DELETE FROM invoice_items
          WHERE invoice_id = ${id}::uuid
            AND invoice_id IN (
              SELECT id FROM invoices WHERE id = ${id}::uuid AND user_id = ${user.id}
            )
        `,
        buildInsertItemsQuery(txn, id, p.itemsJson),
        buildUpsertCustomerQuery(txn, user.id, p),
      ];

      if (editedSeq !== null && editedSeq > 0) {
        queries.push(buildSyncSequenceQuery(txn, user.id, editedSeq));
      }

      return queries;
    });

    const updatedInvoice = txResults[1]?.[0];
    if (!updatedInvoice) {
      return jsonNoStore({ error: 'Not found or unauthorized' }, 404);
    }

    return jsonNoStore(updatedInvoice);
  } catch (error) {
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore(
        { error: 'Invoice number already exists. Please use a unique number.' },
        409
      );
    }
    return serverErrorJson('PUT /api/invoices/[id] error:', error);
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid invoice ID' }, 400);
    }

    // Soft delete — preserve historical invoice numbers & GST compliance
    const deleted = await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE invoices
        SET is_deleted = true, updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
        RETURNING id
      `
    );
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Not found or unauthorized' }, 404);
    }
    return jsonNoStore({ success: true, deletedId: id });
  } catch (error) {
    return serverErrorJson('DELETE /api/invoices/[id] error:', error);
  }
}
