import { useState, useEffect } from 'react';
import { InvoiceItem } from '@/types';
import { formatDateOnly, getLocalTodayDateString, normalizeInvoiceItem } from '@/lib/invoice-utils';
import {
  ACTIVE_USER_KEY,
  getDraftStorageKey,
  syncActiveBrowserUser,
} from '@/lib/client-storage';

export function createDefaultRow(): InvoiceItem {
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    invoice_id: '',
    item_name: '',
    hsn: '33074100',
    quantity: 1,
    unit: 'Pcs',
    rate: 0,
    free_qty: 0,
    free_unit: 'Pcs',
    discount: 0,
    base_amount: 0,
    cgst: 0,
    sgst: 0,
    total: 0,
    mrp: 0,
    discount_amount: 0,
  };
}

export const defaultRow: InvoiceItem = {
  id: 'default-row-0',
  invoice_id: '',
  item_name: '',
  hsn: '33074100',
  quantity: 1,
  unit: 'Pcs',
  rate: 0,
  free_qty: 0,
  free_unit: 'Pcs',
  discount: 0,
  base_amount: 0,
  cgst: 0,
  sgst: 0,
  total: 0,
  mrp: 0,
  discount_amount: 0,
};

interface DraftPayload {
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  customerGstin?: string;
  items?: Partial<InvoiceItem>[];
  invoiceDate?: string;
  taxInclusive?: boolean;
  overallDiscount?: number;
  overallDiscPct?: number;
  categoryId?: string;
  savedAt?: string;
}

function readInitialDraft(
  initialInvoiceId?: string,
  userId?: string
): {
  draft: DraftPayload | null;
  restored: boolean;
} {
  if (initialInvoiceId || !userId || typeof window === 'undefined') {
    return { draft: null, restored: false };
  }

  const params = new URLSearchParams(window.location.search);
  if (
    params.get('duplicate') === '1' ||
    params.get('credit_note') === '1' ||
    Boolean(params.get('updated'))
  ) {
    return { draft: null, restored: false };
  }

  // Never restore a draft belonging to a previous user on a shared browser
  const activeUid = localStorage.getItem(ACTIVE_USER_KEY);
  if (activeUid && activeUid !== userId) {
    return { draft: null, restored: false };
  }

  const draftKey = getDraftStorageKey(userId);
  if (!draftKey) return { draft: null, restored: false };
  const raw = localStorage.getItem(draftKey);
  if (!raw) return { draft: null, restored: false };

  try {
    const parsed = JSON.parse(raw) as DraftPayload;
    const hasContent =
      Boolean(parsed.customerName?.trim()) ||
      Boolean(parsed.items?.some((i) => i.item_name?.trim()));
    if (!hasContent) return { draft: null, restored: false };
    return { draft: parsed, restored: true };
  } catch {
    return { draft: null, restored: false };
  }
}

export function useInvoice(initialInvoiceId?: string, userId?: string) {
  const [initialState] = useState<{ draft: DraftPayload | null; restored: boolean }>(() =>
    readInitialDraft(initialInvoiceId, userId)
  );
  const initialDraft = initialState.draft;

  useEffect(() => {
    if (userId) {
      syncActiveBrowserUser(userId);
    }
  }, [userId]);

  const [customerName, setCustomerName] = useState(initialDraft?.customerName || '');
  const [customerPhone, setCustomerPhone] = useState(initialDraft?.customerPhone || '');
  const [customerAddress, setCustomerAddress] = useState(initialDraft?.customerAddress || '');
  const [customerGstin, setCustomerGstin] = useState(initialDraft?.customerGstin || '');
  const [items, setItems] = useState<InvoiceItem[]>(() =>
    initialDraft?.items && initialDraft.items.length > 0
      ? initialDraft.items.map((item, idx) => ({
          ...normalizeInvoiceItem(item),
          id: item.id || `draft-row-${idx}-${Date.now()}`,
        }))
      : [createDefaultRow()]
  );
  const [invoiceDate, setInvoiceDate] = useState(() =>
    initialDraft?.invoiceDate
      ? formatDateOnly(initialDraft.invoiceDate)
      : getLocalTodayDateString()
  );
  const [taxInclusive, setTaxInclusive] = useState(Boolean(initialDraft?.taxInclusive));
  const [overallDiscount, setOverallDiscount] = useState(Number(initialDraft?.overallDiscount) || 0);
  const [overallDiscPct, setOverallDiscPct] = useState(Number(initialDraft?.overallDiscPct) || 0);
  const [categoryId, setCategoryId] = useState(initialDraft?.categoryId || '');
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(
    initialInvoiceId ?? null
  );
  const [isEditMode, setIsEditMode] = useState<boolean>(Boolean(initialInvoiceId));
  const [isDraftRestored, setIsDraftRestored] = useState<boolean>(
    initialState.restored
  );
  const [lastSaved, setLastSaved] = useState<Date | null>(() =>
    initialDraft?.savedAt ? new Date(initialDraft.savedAt) : null
  );

  // Debounced per-user draft auto-save (skips edit mode, empty forms, or unauthenticated state)
  useEffect(() => {
    const draftKey = getDraftStorageKey(userId);
    if (!draftKey || isEditMode || editingInvoiceId) return;
    const hasContent = customerName.trim() || items.some((i) => i.item_name.trim());
    if (!hasContent) return;

    const timer = setTimeout(() => {
      const now = new Date();
      try {
        syncActiveBrowserUser(userId!);
        localStorage.setItem(
          draftKey,
          JSON.stringify({
            customerName,
            customerPhone,
            customerAddress,
            customerGstin,
            items,
            invoiceDate,
            taxInclusive,
            overallDiscount,
            overallDiscPct,
            categoryId,
            savedAt: now.toISOString(),
          })
        );
        setLastSaved(now);
      } catch {
        // Ignore storage quota errors
      }
    }, 150);

    return () => clearTimeout(timer);
  }, [
    userId,
    customerName,
    customerPhone,
    customerAddress,
    customerGstin,
    items,
    invoiceDate,
    taxInclusive,
    overallDiscount,
    overallDiscPct,
    categoryId,
    isEditMode,
    editingInvoiceId,
  ]);

  return {
    customerName,
    setCustomerName,
    customerPhone,
    setCustomerPhone,
    customerAddress,
    setCustomerAddress,
    customerGstin,
    setCustomerGstin,
    items,
    setItems,
    invoiceDate,
    setInvoiceDate,
    taxInclusive,
    setTaxInclusive,
    overallDiscount,
    setOverallDiscount,
    overallDiscPct,
    setOverallDiscPct,
    categoryId,
    setCategoryId,
    editingInvoiceId,
    setEditingInvoiceId,
    isEditMode,
    setIsEditMode,
    isDraftRestored,
    setIsDraftRestored,
    lastSaved,
    setLastSaved,
  };
}
