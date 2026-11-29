import { InvoiceItem } from '@/types';

export interface RawInvoiceItemInput {
  id?: string;
  invoice_id?: string;
  item_name?: string;
  hsn?: string;
  quantity?: number | string;
  unit?: string;
  rate?: number | string;
  free_qty?: number | string;
  free_unit?: string;
  discount?: number | string;
  discount_amount?: number | string;
  mrp?: number | string;
  sort_order?: number;
}

export interface CalculatedLineItem extends InvoiceItem {
  line_discount_amount: number;
}

export interface CalculatedInvoiceTotals {
  processedItems: CalculatedLineItem[];
  subtotal: number;
  effectiveDiscAmt: number;
  discAmt: number;
  afterDisc: number;
  taxableAmount: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  grandTotal: number;
  totalQty: number;
  validItemCount: number;
}

/**
 * Returns local YYYY-MM-DD for today without UTC off-by-one shifts.
 */
export function getLocalTodayDateString(): string {
  return new Date().toLocaleDateString('en-CA');
}

/**
 * Normalizes a date value (YYYY-MM-DD, ISO timestamp, DD/MM/YYYY, or Date) to YYYY-MM-DD.
 * Preserves pure YYYY-MM-DD strings without timezone conversion.
 */
export function formatDateOnly(value?: string | Date | null): string {
  if (!value) return getLocalTodayDateString();
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return getLocalTodayDateString();
    return value.toLocaleDateString('en-CA');
  }

  const trimmed = String(value).trim();
  if (!trimmed) return getLocalTodayDateString();

  // Pure YYYY-MM-DD — return as-is so UTC/local differences never shift the day
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // DD/MM/YYYY or DD-MM-YYYY (common in WhatsApp screenshot extraction)
  const dmyMatch = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    const year = dmyMatch[3].length === 2 ? `20${dmyMatch[3]}` : dmyMatch[3];
    return `${year}-${month}-${day}`;
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString('en-CA');
  }

  return getLocalTodayDateString();
}

/**
 * Formats a date string cleanly for display in DD/MM/YYYY without timezone shifts.
 */
export function formatDisplayDate(value?: string | Date | null): string {
  const ymd = formatDateOnly(value);
  const [y, m, d] = ymd.split('-');
  if (y && m && d) {
    return `${d}/${m}/${y}`;
  }
  return ymd;
}

/**
 * Coerces numeric fields on an InvoiceItem loaded from Postgres (where NUMERIC arrives as string).
 */
export function normalizeInvoiceItem(item: Partial<InvoiceItem>): InvoiceItem {
  return {
    id: item.id || '',
    invoice_id: item.invoice_id || '',
    item_name: item.item_name || '',
    hsn: item.hsn || '33074100',
    quantity: Number(item.quantity) || 0,
    unit: item.unit || 'Pcs',
    rate: Number(item.rate) || 0,
    free_qty: Number(item.free_qty) || 0,
    free_unit: item.free_unit || 'Pcs',
    discount: Number(item.discount) || 0,
    discount_amount: Number(item.discount_amount) || 0,
    base_amount: Number(item.base_amount) || 0,
    cgst: Number(item.cgst) || 0,
    sgst: Number(item.sgst) || 0,
    total: Number(item.total) || 0,
    mrp: Number(item.mrp) || 0,
    sort_order: item.sort_order,
    created_at: item.created_at,
  };
}

/**
 * Single source of truth for invoice line and total calculations across client & server.
 *
 * taxBillMode=true  (Tax Invoice):
 *   - Rate entered is selling price inclusive of 5% GST (2.5% CGST + 2.5% SGST)
 *   - base = sellingPrice * 100/105
 *   - CGST = afterDisc * 0.025, SGST = afterDisc * 0.025
 *   - Grand Total = afterDisc + CGST + SGST
 *
 * taxBillMode=false (Normal Invoice):
 *   - Rate is final price, no GST
 *   - Grand Total = subtotal - discount
 */
export function recalculateInvoiceTotals(
  items: RawInvoiceItemInput[],
  taxBillMode: boolean,
  overallDiscountAmt: number,
  overallDiscountPct: number = 0
): CalculatedInvoiceTotals {
  let subtotal = 0;
  let totalQty = 0;

  const processedItems: CalculatedLineItem[] = items.map((item, idx) => {
    const qty = Math.max(0, Number(item.quantity) || 0);
    const rate = Math.max(0, Number(item.rate) || 0);
    const itemDiscPct = Math.max(0, Math.min(100, Number(item.discount) || 0));
    const itemDiscAmt = Math.max(0, Number(item.discount_amount) || 0);
    const itemName = String(item.item_name || '').trim();

    const gross = qty * rate;
    // Per-item discount: flat amount per unit takes priority over %
    const sellingRate =
      itemDiscAmt > 0
        ? Math.max(0, rate - itemDiscAmt)
        : Math.max(0, rate - (rate * itemDiscPct) / 100);
    const afterItemDisc = sellingRate * qty;
    const base = taxBillMode ? afterItemDisc * (100 / 105) : afterItemDisc;

    if (itemName) {
      subtotal += base;
      totalQty += qty;
    }

    const lineDiscount =
      itemDiscAmt > 0
        ? Math.min(gross, itemDiscAmt * qty)
        : (gross * itemDiscPct) / 100;

    return {
      id: item.id || '',
      invoice_id: item.invoice_id || '',
      item_name: itemName,
      hsn: String(item.hsn || '33074100').trim() || '33074100',
      quantity: qty,
      unit: String(item.unit || 'Pcs'),
      rate,
      free_qty: Math.max(0, Number(item.free_qty) || 0),
      free_unit: String(item.free_unit || 'Pcs'),
      discount: itemDiscPct,
      discount_amount: itemDiscAmt,
      base_amount: base,
      cgst: 0,
      sgst: 0,
      total: afterItemDisc,
      mrp: Math.max(0, Number(item.mrp) || 0),
      sort_order: typeof item.sort_order === 'number' ? item.sort_order : idx,
      line_discount_amount: lineDiscount,
    };
  });

  const cleanOverallAmt = Math.max(0, Number(overallDiscountAmt) || 0);
  const cleanOverallPct = Math.max(0, Math.min(100, Number(overallDiscountPct) || 0));

  // Overall discount: flat amount takes priority over %
  const effectiveDiscAmt =
    cleanOverallAmt > 0
      ? Math.min(subtotal, cleanOverallAmt)
      : (subtotal * cleanOverallPct) / 100;
  const afterDisc = Math.max(0, subtotal - effectiveDiscAmt);
  const taxableAmount = afterDisc;

  let cgstTotal = 0;
  let sgstTotal = 0;
  const igstTotal = 0;
  let grandTotal = afterDisc;

  if (taxBillMode) {
    cgstTotal = afterDisc * 0.025;
    sgstTotal = afterDisc * 0.025;
    grandTotal = afterDisc + cgstTotal + sgstTotal;
  }

  return {
    processedItems,
    subtotal,
    effectiveDiscAmt,
    discAmt: effectiveDiscAmt,
    afterDisc,
    taxableAmount,
    cgstTotal,
    sgstTotal,
    igstTotal,
    grandTotal,
    totalQty,
    validItemCount: processedItems.filter((i) => i.item_name.length > 0).length,
  };
}

export function calculateTotals(
  items: InvoiceItem[],
  taxBillMode: boolean,
  overallDiscountAmt: number,
  overallDiscountPct: number = 0
) {
  return recalculateInvoiceTotals(items, taxBillMode, overallDiscountAmt, overallDiscountPct);
}

export function numberToWords(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return 'Zero Rupees Only';

  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
  const teens = ['Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  const convert = (n: number): string => {
    if (n <= 0) return '';
    if (n < 10) return ones[n];
    if (n < 20) return teens[n - 10];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : '');
    if (n < 1000) return ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + convert(n % 100) : '');
    if (n < 100000) return convert(Math.floor(n / 1000)) + ' Thousand' + (n % 1000 ? ' ' + convert(n % 1000) : '');
    if (n < 10000000) return convert(Math.floor(n / 100000)) + ' Lakh' + (n % 100000 ? ' ' + convert(n % 100000) : '');
    return convert(Math.floor(n / 10000000)) + ' Crore' + (n % 10000000 ? ' ' + convert(n % 10000000) : '');
  };

  const rounded = Math.round(num * 100) / 100;
  const rupees = Math.floor(rounded);
  const paise = Math.round((rounded - rupees) * 100);
  const rupeesText = rupees > 0 ? convert(rupees) : 'Zero';
  let result = rupeesText + ' Rupees';
  if (paise > 0) result += ' and ' + convert(paise) + ' Paise';
  return result + ' Only';
}

export function parseInvoiceSequenceNumber(invoiceNumber?: string | null): number | null {
  if (!invoiceNumber) return null;
  const match = String(invoiceNumber).trim().match(/^INV-(\d+)$/i);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function formatInvoiceNumber(seq: number): string {
  const safeSeq = Math.max(1, Math.floor(seq));
  return `INV-${safeSeq.toString().padStart(3, '0')}`;
}

export function generateNextInvoiceNumber(lastNumber?: string): string {
  const parsed = parseInvoiceSequenceNumber(lastNumber);
  if (parsed === null) return 'INV-001';
  return formatInvoiceNumber(parsed + 1);
}
