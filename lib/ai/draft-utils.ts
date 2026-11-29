import {
  formatDateOnly,
  getLocalTodayDateString,
  numberToWords,
  recalculateInvoiceTotals,
} from '@/lib/invoice-utils';
import { AiDraftItem, AiInvoiceDraft, AiUserMemory } from '@/lib/ai/types';

export function applyMemoriesToDraft(
  draft: AiInvoiceDraft,
  memories: AiUserMemory[]
): AiInvoiceDraft {
  if (!memories.length) return draft;
  let next = { ...draft };

  for (const mem of memories) {
    if (mem.scope !== 'long_term') continue;
    const s = mem.structured_json || {};
    if (typeof s.ignore_stock === 'boolean') {
      next = { ...next, ignore_stock: s.ignore_stock };
    }
    if (typeof s.default_tax_inclusive === 'boolean' && next.items.length === 0) {
      next = { ...next, tax_inclusive: s.default_tax_inclusive };
    }
  }

  return next;
}

export function createEmptyAiDraft(defaultDate?: string): AiInvoiceDraft {
  return {
    customer_id: null,
    customer_name: '',
    customer_address: '',
    customer_phone: '',
    customer_gstin: '',
    customer_outstanding: 0,
    customer_prev_discount: null,
    date: defaultDate ? formatDateOnly(defaultDate) : getLocalTodayDateString(),
    tax_inclusive: false,
    discount: 0,
    discount_amount: 0,
    category_id: null,
    business_id: null,
    type: 'invoice',
    ignore_stock: false,
    saved_invoice_id: null,
    saved_invoice_number: null,
    items: [],
    subtotal: 0,
    effective_discount_amount: 0,
    after_discount: 0,
    cgst_total: 0,
    sgst_total: 0,
    grand_total: 0,
    total_qty: 0,
    amount_words: 'Zero Rupees Only',
  };
}

export function normalizeAiDraft(raw: unknown): AiInvoiceDraft {
  const base = createEmptyAiDraft();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Partial<AiInvoiceDraft>;

  const items: AiDraftItem[] = Array.isArray(r.items)
    ? r.items
        .filter((it) => it && typeof it.item_name === 'string' && it.item_name.trim().length > 0)
        .map((it, idx) => ({
          id: it.id || `draft-item-${idx}-${Date.now()}`,
          product_id: it.product_id ?? null,
          item_name: it.item_name.trim(),
          hsn: (it.hsn || '33074100').trim(),
          quantity: Math.max(0, Number(it.quantity) || 0),
          unit: (it.unit || 'Pcs').trim(),
          rate: Math.max(0, Number(it.rate) || 0),
          mrp: Math.max(0, Number(it.mrp) || 0),
          discount: Math.max(0, Math.min(100, Number(it.discount) || 0)),
          discount_amount: Math.max(0, Number(it.discount_amount) || 0),
          free_qty: Math.max(0, Number(it.free_qty) || 0),
          free_unit: (it.free_unit || 'Pcs').trim(),
          available_stock: it.available_stock ?? null,
          configured_unit: it.configured_unit ?? null,
          stock_warning: it.stock_warning ?? null,
          rate_warning: it.rate_warning ?? null,
        }))
    : [];

  const merged: AiInvoiceDraft = {
    ...base,
    customer_id: r.customer_id ?? null,
    customer_name: typeof r.customer_name === 'string' ? r.customer_name.trim() : '',
    customer_address: typeof r.customer_address === 'string' ? r.customer_address.trim() : '',
    customer_phone: typeof r.customer_phone === 'string' ? r.customer_phone.trim() : '',
    customer_gstin: typeof r.customer_gstin === 'string' ? r.customer_gstin.trim() : '',
    customer_outstanding: Number(r.customer_outstanding) || 0,
    customer_prev_discount: r.customer_prev_discount ?? null,
    date: r.date ? formatDateOnly(r.date) : base.date,
    tax_inclusive: Boolean(r.tax_inclusive),
    discount: Math.max(0, Math.min(100, Number(r.discount) || 0)),
    discount_amount: Math.max(0, Number(r.discount_amount) || 0),
    category_id: r.category_id ?? null,
    business_id: r.business_id ?? null,
    type: r.type === 'credit_note' ? 'credit_note' : 'invoice',
    ignore_stock: Boolean(r.ignore_stock),
    saved_invoice_id: r.saved_invoice_id ?? null,
    saved_invoice_number: r.saved_invoice_number ?? null,
    items,
  };

  return recalculateAiDraft(merged);
}

export function recalculateAiDraft(draft: AiInvoiceDraft): AiInvoiceDraft {
  const effectivePct = draft.discount > 0 ? draft.discount : 0;
  const effectiveFlat = effectivePct > 0 ? 0 : draft.discount_amount;

  const totals = recalculateInvoiceTotals(
    draft.items.map((it) => ({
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
    draft.tax_inclusive,
    effectiveFlat,
    effectivePct
  );

  // Refresh stock warning flags dynamically based on draft.ignore_stock
  const updatedItems = draft.items.map((it) => {
    const overStock =
      !draft.ignore_stock &&
      it.available_stock !== null &&
      it.available_stock !== undefined &&
      it.quantity > Number(it.available_stock);
    return {
      ...it,
      stock_warning: overStock
        ? `Only ${it.available_stock} ${it.unit} in stock (requested ${it.quantity})`
        : null,
    };
  });

  return {
    ...draft,
    items: updatedItems,
    subtotal: totals.subtotal,
    effective_discount_amount: totals.effectiveDiscAmt,
    after_discount: totals.afterDisc,
    cgst_total: totals.cgstTotal,
    sgst_total: totals.sgstTotal,
    grand_total: totals.grandTotal,
    total_qty: totals.totalQty,
    amount_words: numberToWords(Math.round(totals.grandTotal)),
  };
}
