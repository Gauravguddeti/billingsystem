import { randomUUID } from 'crypto';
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

export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const searchParams = request.nextUrl.searchParams;
    const rawFrom = searchParams.get('from')?.trim() || null;
    const rawTo = searchParams.get('to')?.trim() || null;
    const rawLimit = searchParams.get('limit');
    const rawPaymentStatus = searchParams.get('payment_status')?.trim() || null;
    const rawType = searchParams.get('type')?.trim() || null;

    const from = rawFrom && /^\d{4}-\d{2}-\d{2}$/.test(rawFrom) ? rawFrom : null;
    const to = rawTo && /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : null;
    const paymentStatus =
      rawPaymentStatus && ['unpaid', 'paid', 'partial'].includes(rawPaymentStatus)
        ? rawPaymentStatus
        : null;
    const docType =
      rawType && ['invoice', 'credit_note'].includes(rawType) ? rawType : null;

    let safeLimit: number | null = null;
    if (rawLimit !== null) {
      const parsed = parseInt(rawLimit, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        safeLimit = Math.min(parsed, 1000);
      }
    }

    const data = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT
          id, user_id, business_id, category_id, invoice_number,
          date::text AS date,
          customer_name, customer_address, customer_gstin, customer_phone,
          tax_inclusive, discount, subtotal, discount_amount, after_discount,
          taxable_amount, cgst, sgst, igst, grand_total, total_quantity, total_items,
          amount_words, payment_status, paid_at, amount_paid,
          payment_date::text AS payment_date,
          payment_notes, type, reference_invoice_id, is_deleted, created_at, updated_at
        FROM invoices
        WHERE user_id = ${user.id}
          AND COALESCE(is_deleted, false) = false
          AND (${from}::date IS NULL OR date >= ${from}::date)
          AND (${to}::date IS NULL OR date <= ${to}::date)
          AND (${paymentStatus}::text IS NULL OR COALESCE(payment_status, 'unpaid') = ${paymentStatus})
          AND (${docType}::text IS NULL OR COALESCE(type, 'invoice') = ${docType})
        ORDER BY
          date DESC,
          CASE
            WHEN invoice_number ~ '^INV-[0-9]+$'
            THEN substring(invoice_number from '^INV-([0-9]+)$')::bigint
            ELSE 0
          END DESC,
          created_at DESC
        LIMIT ${safeLimit}
      `
    );

    return jsonNoStore(data);
  } catch (error) {
    return serverErrorJson('GET /api/invoices error:', error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await request.json()) as InvoiceMutationPayload;
    const prepResult = await prepareInvoiceMutation(user.id, body);
    if (prepResult.errorResponse) return prepResult.errorResponse;
    const p = prepResult.prepared;

    const requestedNumber =
      typeof body.invoice_number === 'string' ? body.invoice_number.trim() : '';
    if (requestedNumber.length > 64) {
      return jsonNoStore({ error: 'Invoice number too long (max 64 chars)' }, 400);
    }

    const useAutoNumber = body.auto_number === true || requestedNumber.length === 0;
    const docType = body.type === 'credit_note' ? 'credit_note' : 'invoice';

    // Validate optional business ownership or attach default business under RLS
    let businessId: string | null = null;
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
    } else {
      const defaultBiz = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM businesses
          WHERE user_id = ${user.id}
          ORDER BY is_default DESC, created_at ASC
          LIMIT 1
        `
      );
      if (defaultBiz.length > 0) {
        businessId = String(defaultBiz[0].id);
      }
    }

    // Validate optional credit note reference invoice ownership under RLS
    let refInvoiceId: string | null = null;
    if (body.reference_invoice_id && String(body.reference_invoice_id).trim() !== '') {
      const rawRefId = String(body.reference_invoice_id).trim();
      if (!isUuid(rawRefId)) {
        return jsonNoStore({ error: 'Invalid referenced invoice ID' }, 400);
      }
      const refCheck = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM invoices
          WHERE id = ${rawRefId}::uuid
            AND user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
          LIMIT 1
        `
      );
      if (refCheck.length === 0) {
        return jsonNoStore({ error: 'Referenced invoice not found' }, 400);
      }
      refInvoiceId = String(refCheck[0].id);
    }

    const invoiceId = randomUUID();
    let createdInvoice: Record<string, unknown> | undefined;

    if (useAutoNumber) {
      const txResults = await runAsTenant(user.id, (txn) => [
        txn`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`,
        txn`
          INSERT INTO user_invoice_sequences (user_id, last_sequence, updated_at)
          VALUES (
            ${user.id},
            COALESCE((
              SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
              FROM invoices
              WHERE user_id = ${user.id} AND invoice_number ~ '^INV-[0-9]+$'
            ), 0) + 1,
            NOW()
          )
          ON CONFLICT (user_id) DO UPDATE SET
            last_sequence = GREATEST(
              user_invoice_sequences.last_sequence,
              COALESCE((
                SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
                FROM invoices
                WHERE user_id = ${user.id} AND invoice_number ~ '^INV-[0-9]+$'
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
            total_items, amount_words, type, reference_invoice_id, payment_status
          )
          SELECT
            ${invoiceId}::uuid, ${user.id}, ${businessId}, ${p.categoryId},
            'INV-' || LPAD(seq.last_sequence::text, 3, '0'),
            ${p.invoiceDate}::date,
            ${p.customerName}, ${p.customerAddress}, ${p.customerPhone}, ${p.customerGstin},
            ${p.taxInclusive}, ${p.discountPct}, ${p.subtotal}, ${p.effectiveDiscAmt}, ${p.afterDisc},
            ${p.taxableAmount}, ${p.cgstTotal}, ${p.sgstTotal}, ${p.igstTotal}, ${p.grandTotal}, ${p.totalQty},
            ${p.itemsCount}, ${p.amountWords}, ${docType}, ${refInvoiceId}::uuid, 'unpaid'
          FROM user_invoice_sequences seq
          WHERE seq.user_id = ${user.id}
          RETURNING *, date::text AS date, payment_date::text AS payment_date
        `,
        buildInsertItemsQuery(txn, invoiceId, p.itemsJson),
        buildUpsertCustomerQuery(txn, user.id, p),
      ]);
      createdInvoice = txResults[2]?.[0];
    } else {
      const customSeq = parseInvoiceSequenceNumber(requestedNumber);
      const txResults = await runAsTenant(user.id, (txn) => {
        const queries = [
          txn`SELECT pg_advisory_xact_lock(hashtext(${user.id}))`,
          txn`
            INSERT INTO invoices (
              id, user_id, business_id, category_id, invoice_number, date,
              customer_name, customer_address, customer_phone, customer_gstin,
              tax_inclusive, discount, subtotal, discount_amount, after_discount,
              taxable_amount, cgst, sgst, igst, grand_total, total_quantity,
              total_items, amount_words, type, reference_invoice_id, payment_status
            ) VALUES (
              ${invoiceId}::uuid, ${user.id}, ${businessId}, ${p.categoryId},
              ${requestedNumber},
              ${p.invoiceDate}::date,
              ${p.customerName}, ${p.customerAddress}, ${p.customerPhone}, ${p.customerGstin},
              ${p.taxInclusive}, ${p.discountPct}, ${p.subtotal}, ${p.effectiveDiscAmt}, ${p.afterDisc},
              ${p.taxableAmount}, ${p.cgstTotal}, ${p.sgstTotal}, ${p.igstTotal}, ${p.grandTotal}, ${p.totalQty},
              ${p.itemsCount}, ${p.amountWords}, ${docType}, ${refInvoiceId}::uuid, 'unpaid'
            )
            RETURNING *, date::text AS date, payment_date::text AS payment_date
          `,
          buildInsertItemsQuery(txn, invoiceId, p.itemsJson),
          buildUpsertCustomerQuery(txn, user.id, p),
        ];
        if (customSeq !== null && customSeq > 0) {
          queries.push(buildSyncSequenceQuery(txn, user.id, customSeq));
        }
        return queries;
      });
      createdInvoice = txResults[1]?.[0];
    }

    if (!createdInvoice) {
      return jsonNoStore({ error: 'Failed to create invoice' }, 500);
    }

    return jsonNoStore(createdInvoice);
  } catch (error) {
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore(
        { error: 'Invoice number already exists. Please use a unique number.' },
        409
      );
    }
    return serverErrorJson('POST /api/invoices error:', error);
  }
}
