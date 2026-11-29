import { NeonQueryFunctionInTransaction, NeonQueryInTransaction } from '@neondatabase/serverless';
import { sql } from '@/lib/db';
import { jsonNoStore } from '@/lib/api-auth';
import {
  formatDateOnly,
  numberToWords,
  RawInvoiceItemInput,
  recalculateInvoiceTotals,
} from '@/lib/invoice-utils';

export interface InvoiceMutationPayload {
  invoice_number?: string;
  auto_number?: boolean;
  date?: string;
  customer_name?: string;
  customer_address?: string;
  customer_phone?: string;
  customer_gstin?: string;
  tax_inclusive?: boolean;
  discount?: number | string;
  discount_amount?: number | string;
  category_id?: string | number | null;
  business_id?: string | number | null;
  type?: string;
  reference_invoice_id?: string | null;
  items?: RawInvoiceItemInput[];
}

export interface PreparedInvoiceMutation {
  customerName: string;
  customerAddress: string | null;
  customerPhone: string | null;
  customerGstin: string | null;
  taxInclusive: boolean;
  discountPct: number;
  subtotal: number;
  effectiveDiscAmt: number;
  afterDisc: number;
  taxableAmount: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  grandTotal: number;
  totalQty: number;
  amountWords: string;
  invoiceDate: string;
  categoryId: string | null;
  itemsCount: number;
  itemsJson: string;
}

export type PrepareResult =
  | { prepared: PreparedInvoiceMutation; errorResponse?: undefined }
  | { prepared?: undefined; errorResponse: Response };

/**
 * Validates and recalculates an invoice payload server-side, verifying category ownership.
 */
export async function prepareInvoiceMutation(
  userId: string,
  body: InvoiceMutationPayload
): Promise<PrepareResult> {
  const customerName =
    typeof body.customer_name === 'string' ? body.customer_name.trim() : '';
  if (!customerName) {
    return { errorResponse: jsonNoStore({ error: 'Customer name is required' }, 400) };
  }
  if (customerName.length > 200) {
    return {
      errorResponse: jsonNoStore({ error: 'Customer name too long (max 200 chars)' }, 400),
    };
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return { errorResponse: jsonNoStore({ error: 'At least one item is required' }, 400) };
  }
  if (body.items.length > 100) {
    return {
      errorResponse: jsonNoStore({ error: 'Too many items (max 100 per invoice)' }, 400),
    };
  }

  const validItems = body.items.filter(
    (i) => i && typeof i.item_name === 'string' && i.item_name.trim().length > 0
  );
  if (validItems.length === 0) {
    return {
      errorResponse: jsonNoStore({ error: 'At least one item with a name is required' }, 400),
    };
  }

  let categoryId: string | null = null;
  if (
    body.category_id !== undefined &&
    body.category_id !== null &&
    String(body.category_id).trim() !== ''
  ) {
    const catCheck = await sql`
      SELECT id FROM categories
      WHERE id::text = ${String(body.category_id)} AND user_id = ${userId}
      LIMIT 1
    `;
    if (catCheck.length === 0) {
      return { errorResponse: jsonNoStore({ error: 'Invalid category selected' }, 400) };
    }
    categoryId = String(catCheck[0].id);
  }

  const taxInclusive = Boolean(body.tax_inclusive);
  const discountAmt = Math.max(0, Number(body.discount_amount) || 0);
  const discountPct = Math.max(0, Math.min(100, Number(body.discount) || 0));

  const {
    processedItems,
    subtotal,
    effectiveDiscAmt,
    afterDisc,
    taxableAmount,
    cgstTotal,
    sgstTotal,
    igstTotal,
    grandTotal,
    totalQty,
  } = recalculateInvoiceTotals(validItems, taxInclusive, discountAmt, discountPct);

  const cleanItems = processedItems.map((item, idx) => ({
    item_name: item.item_name,
    hsn: item.hsn || '33074100',
    quantity: item.quantity,
    unit: item.unit || 'Pcs',
    rate: item.rate,
    free_qty: item.free_qty || 0,
    free_unit: item.free_unit || 'Pcs',
    discount: item.discount || 0,
    discount_amount: item.discount_amount || 0,
    base_amount: item.base_amount,
    cgst: item.cgst,
    sgst: item.sgst,
    total: item.total,
    mrp: item.mrp || 0,
    sort_order: idx,
  }));

  return {
    prepared: {
      customerName,
      customerAddress: body.customer_address?.trim() || null,
      customerPhone: body.customer_phone?.trim() || null,
      customerGstin: body.customer_gstin?.trim() || null,
      taxInclusive,
      discountPct,
      subtotal,
      effectiveDiscAmt,
      afterDisc,
      taxableAmount,
      cgstTotal,
      sgstTotal,
      igstTotal,
      grandTotal,
      totalQty,
      amountWords: numberToWords(Math.round(grandTotal)),
      invoiceDate: formatDateOnly(body.date),
      categoryId,
      itemsCount: cleanItems.length,
      itemsJson: JSON.stringify(cleanItems),
    },
  };
}

export function buildInsertItemsQuery(
  txn: NeonQueryFunctionInTransaction<false, false>,
  invoiceId: string,
  itemsJson: string
): NeonQueryInTransaction {
  return txn`
    INSERT INTO invoice_items (
      invoice_id, item_name, hsn, quantity, unit, rate,
      free_qty, free_unit, discount, base_amount,
      cgst, sgst, total, mrp, discount_amount, sort_order
    )
    SELECT
      ${invoiceId}::uuid, item_name, hsn, quantity, unit, rate,
      free_qty, free_unit, discount, base_amount,
      cgst, sgst, total, mrp, discount_amount, sort_order
    FROM jsonb_to_recordset(${itemsJson}::jsonb) AS x(
      item_name text, hsn text, quantity numeric, unit text, rate numeric,
      free_qty numeric, free_unit text, discount numeric, base_amount numeric,
      cgst numeric, sgst numeric, total numeric, mrp numeric, discount_amount numeric, sort_order integer
    )
  `;
}

export function buildUpsertCustomerQuery(
  txn: NeonQueryFunctionInTransaction<false, false>,
  userId: string,
  p: PreparedInvoiceMutation
): NeonQueryInTransaction {
  return txn`
    INSERT INTO customers (user_id, name, address, phone, gstin)
    VALUES (${userId}, ${p.customerName}, ${p.customerAddress}, ${p.customerPhone}, ${p.customerGstin})
    ON CONFLICT (user_id, name)
    DO UPDATE SET
      address = COALESCE(NULLIF(EXCLUDED.address, ''), customers.address),
      phone = COALESCE(NULLIF(EXCLUDED.phone, ''), customers.phone),
      gstin = COALESCE(NULLIF(EXCLUDED.gstin, ''), customers.gstin),
      updated_at = NOW()
  `;
}

export function buildSyncSequenceQuery(
  txn: NeonQueryFunctionInTransaction<false, false>,
  userId: string,
  seq: number
): NeonQueryInTransaction {
  return txn`
    INSERT INTO user_invoice_sequences (user_id, last_sequence, updated_at)
    VALUES (${userId}, ${seq}, NOW())
    ON CONFLICT (user_id) DO UPDATE SET
      last_sequence = GREATEST(user_invoice_sequences.last_sequence, EXCLUDED.last_sequence),
      updated_at = NOW()
  `;
}
