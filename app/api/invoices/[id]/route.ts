import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import {
  getErrorMessage,
  getPgErrorCode,
  jsonNoStore,
  requireAuthUser,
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

    const invoices = await sql`
      SELECT
        *,
        date::text AS date,
        payment_date::text AS payment_date
      FROM invoices
      WHERE id = ${id} AND user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
    `;
    if (invoices.length === 0) {
      return jsonNoStore({ error: 'Invoice not found' }, 404);
    }

    const items = await sql`
      SELECT *
      FROM invoice_items
      WHERE invoice_id = ${id}
      ORDER BY COALESCE(sort_order, 0) ASC, created_at ASC, id ASC
    `;

    return jsonNoStore({ ...invoices[0], items });
  } catch (error) {
    console.error('GET /api/invoices/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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

    const existing = await sql`
      SELECT id, grand_total, invoice_number, type
      FROM invoices
      WHERE id = ${id} AND user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
    `;
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Not found or unauthorized' }, 404);
    }

    const body = (await request.json()) as UpdateInvoiceBody;

    // Action 1: Mark invoice as fully paid
    if (body._action === 'mark_paid') {
      const totalAmt = Number(existing[0].grand_total) || 0;
      const updated = await sql`
        UPDATE invoices SET
          payment_status = 'paid',
          paid_at = NOW(),
          amount_paid = ${totalAmt},
          payment_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date,
          updated_at = NOW()
        WHERE id = ${id} AND user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
        RETURNING *, date::text AS date, payment_date::text AS payment_date
      `;
      return jsonNoStore(updated[0]);
    }

    // Action 2: Set explicit payment status (unpaid / partial / paid)
    if (body._action === 'set_payment_status') {
      const status = ['unpaid', 'paid', 'partial'].includes(body.payment_status || '')
        ? body.payment_status!
        : 'unpaid';
      const totalAmt = Number(existing[0].grand_total) || 0;
      const amountPaid =
        status === 'paid'
          ? totalAmt
          : status === 'partial'
            ? Math.max(0, Math.min(totalAmt, Number(body.amount_paid) || 0))
            : 0;
      const notes = body.payment_notes !== undefined ? body.payment_notes : null;

      const updated = await sql`
        UPDATE invoices SET
          payment_status = ${status},
          paid_at = CASE WHEN ${status} = 'paid' THEN NOW() ELSE NULL END,
          amount_paid = ${amountPaid},
          payment_date = CASE WHEN ${status} = 'unpaid' THEN NULL ELSE (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date END,
          payment_notes = COALESCE(${notes}, payment_notes),
          updated_at = NOW()
        WHERE id = ${id} AND user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
        RETURNING *, date::text AS date, payment_date::text AS payment_date
      `;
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

    const docType =
      body.type === 'credit_note'
        ? 'credit_note'
        : body.type === 'invoice'
          ? 'invoice'
          : String(existing[0].type || 'invoice');

    const editedSeq = parseInvoiceSequenceNumber(invoiceNumber);

    const txResults = await sql.transaction((txn) => {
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
            type = ${docType},
            updated_at = NOW()
          WHERE id = ${id} AND user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
          RETURNING *, date::text AS date, payment_date::text AS payment_date
        `,
        txn`DELETE FROM invoice_items WHERE invoice_id = ${id}::uuid`,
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
    console.error('PUT /api/invoices/[id] error:', error);
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore(
        { error: 'Invoice number already exists. Please use a unique number.' },
        409
      );
    }
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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

    // Soft delete — preserve historical invoice numbers & GST compliance
    const deleted = await sql`
      UPDATE invoices
      SET is_deleted = true, updated_at = NOW()
      WHERE id = ${id} AND user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
      RETURNING id
    `;
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Not found or unauthorized' }, 404);
    }
    return jsonNoStore({ success: true, deletedId: id });
  } catch (error) {
    console.error('DELETE /api/invoices/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
