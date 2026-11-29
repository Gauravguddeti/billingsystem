'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, Trash2 } from 'lucide-react';
import { createPortal } from 'react-dom';

import { useInvoice, createDefaultRow } from '@/hooks/useInvoice';
import {
  calculateTotals,
  formatDateOnly,
  getLocalTodayDateString,
  normalizeInvoiceItem,
  numberToWords,
} from '@/lib/invoice-utils';
import { notifyDataChanged, useRealtimeSync } from '@/lib/realtime-sync';
import { getDraftStorageKey, LEGACY_DRAFT_KEY } from '@/lib/client-storage';
import { useEscapeLayer, useRegisterShortcuts } from '@/hooks/useShortcuts';
import { InvoicePrint } from './InvoicePrint';
import { ImportOrderButton, OrderBlock } from './ImportOrderButton';
import { MultiOrderModal } from './MultiOrderModal';
import { Toast, ToastProps } from '../ui/Toast';
import { Business, Category, Customer, Invoice, InvoiceItem, Product } from '@/types';

interface InvoiceWithItems extends Invoice {
  items?: Partial<InvoiceItem>[];
  error?: string;
}

function makeSnapshot(state: {
  invoiceNumber: string;
  invoiceDate: string;
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  customerGstin: string;
  taxBillMode: boolean;
  overallDiscount: number;
  overallDiscPct: number;
  categoryId: string;
  isCreditNote: boolean;
  items: InvoiceItem[];
}): string {
  return JSON.stringify(state);
}

export function InvoiceForm({
  initialInvoiceId,
  userId,
}: {
  initialInvoiceId?: string;
  userId?: string;
}) {
  const router = useRouter();
  const isEditingExisting = Boolean(initialInvoiceId);
  const {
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
    taxInclusive: taxBillMode,
    setTaxInclusive: setTaxBillMode,
    overallDiscount,
    setOverallDiscount,
    overallDiscPct,
    setOverallDiscPct,
    editingInvoiceId,
    setEditingInvoiceId,
    isEditMode,
    setIsEditMode,
    isDraftRestored,
    setIsDraftRestored,
    categoryId,
    setCategoryId,
    lastSaved,
    setLastSaved,
  } = useInvoice(initialInvoiceId, userId);

  const [invoiceNumber, setInvoiceNumber] = useState('INV-001');
  const [suggestedInvoiceNumber, setSuggestedInvoiceNumber] = useState('INV-001');
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);

  // Autocomplete UI state
  const [showCustAuto, setShowCustAuto] = useState(false);
  const [activeItemAuto, setActiveItemAuto] = useState<number | null>(null);
  const [dropdownPos, setDropdownPos] = useState<{ top: number; left: number; width: number } | null>(null);
  const [itemAutoHighlight, setItemAutoHighlight] = useState(-1);
  const [custAutoHighlight, setCustAutoHighlight] = useState(-1);
  const customerNameRef = useRef<HTMLInputElement>(null);
  const inputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const qtyRefs = useRef<(HTMLInputElement | null)[]>([]);
  const rateRefs = useRef<(HTMLInputElement | null)[]>([]);
  const discRefs = useRef<(HTMLInputElement | null)[]>([]);
  const pendingFocusRowRef = useRef<number | null>(null);

  const [toast, setToast] = useState<ToastProps | null>(null);
  const [multiOrders, setMultiOrders] = useState<OrderBlock[]>([]);
  const [showMultiModal, setShowMultiModal] = useState(false);
  const [showPrintPreview, setShowPrintPreview] = useState(false);

  const [saving, setSaving] = useState(false);
  const [businessData, setBusinessData] = useState<Business | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [isCreditNote, setIsCreditNote] = useState(false);

  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info') => {
    setToast({ message, type, onClose: () => setToast(null) });
  }, []);

  const currentSnapshot = useMemo(
    () =>
      makeSnapshot({
        invoiceNumber,
        invoiceDate,
        customerName,
        customerPhone,
        customerAddress,
        customerGstin,
        taxBillMode,
        overallDiscount,
        overallDiscPct,
        categoryId,
        isCreditNote,
        items,
      }),
    [
      invoiceNumber,
      invoiceDate,
      customerName,
      customerPhone,
      customerAddress,
      customerGstin,
      taxBillMode,
      overallDiscount,
      overallDiscPct,
      categoryId,
      isCreditNote,
      items,
    ]
  );

  const isSaved = savedSnapshot !== null && savedSnapshot === currentSnapshot;

  const fetchReferenceData = useCallback(async () => {
    try {
      const [prodRes, custRes, catRes, settingsRes] = await Promise.all([
        fetch('/api/products', { cache: 'no-store' }),
        fetch('/api/customers', { cache: 'no-store' }),
        fetch('/api/categories', { cache: 'no-store' }),
        fetch('/api/settings', { cache: 'no-store' }),
      ]);

      const [prodData, custData, catData, settingsData] = await Promise.all([
        prodRes.json(),
        custRes.json(),
        catRes.json(),
        settingsRes.json(),
      ]);

      if (Array.isArray(prodData)) {
        // Sort most-recently-updated first so name matching prefers latest rate if legacy duplicates exist
        const sorted = [...prodData].sort((a: Product, b: Product) => {
          const ta = a.updated_at ? new Date(a.updated_at).getTime() : 0;
          const tb = b.updated_at ? new Date(b.updated_at).getTime() : 0;
          return tb - ta;
        });
        setProducts(sorted);
      }
      if (Array.isArray(custData)) setCustomers(custData);
      if (Array.isArray(catData)) setCategories(catData);
      if (settingsData && !settingsData.error) setBusinessData(settingsData as Business);
    } catch (err) {
      console.error('Failed to load reference data:', err);
    }
  }, []);

  const fetchNextNumber = useCallback(async () => {
    try {
      const res = await fetch('/api/invoices/next-number', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as { nextNumber?: string };
      if (data.nextNumber) {
        setSuggestedInvoiceNumber(data.nextNumber);
        return data.nextNumber;
      }
    } catch (err) {
      console.error('Failed to fetch next invoice number:', err);
    }
    return null;
  }, []);

  // Load reference data + edit/duplicate invoice on mount
  useEffect(() => {
    let active = true;
    const initTimer = setTimeout(() => {
      void fetchReferenceData();

      if (initialInvoiceId) {
        fetch(`/api/invoices/${initialInvoiceId}`, { cache: 'no-store' })
          .then((res) => res.json())
          .then((data: InvoiceWithItems) => {
            if (!active || data.error) return;

            const loadedInvNum = data.invoice_number || '';
            const loadedDate = formatDateOnly(data.date);
            const loadedCustName = data.customer_name || '';
            const loadedCustAddr = data.customer_address || '';
            const loadedCustPhone = data.customer_phone || '';
            const loadedCustGstin = data.customer_gstin || '';
            const loadedTaxMode = Boolean(data.tax_inclusive);
            const pct = Number(data.discount) || 0;
            const flatAmt = Number(data.discount_amount) || 0;
            const loadedOverallDiscPct = pct > 0 ? pct : 0;
            const loadedOverallDiscount = pct > 0 ? 0 : flatAmt;
            const loadedCategoryId = data.category_id ? String(data.category_id) : '';
            const loadedIsCreditNote = data.type === 'credit_note';
            const loadedItems =
              data.items && data.items.length > 0
                ? data.items.map((i, idx) => ({
                    ...normalizeInvoiceItem(i),
                    id: i.id || `loaded-${idx}-${Date.now()}`,
                  }))
                : [createDefaultRow()];

            setIsEditMode(true);
            setEditingInvoiceId(initialInvoiceId);
            setInvoiceNumber(loadedInvNum);
            setCustomerName(loadedCustName);
            setCustomerAddress(loadedCustAddr);
            setCustomerPhone(loadedCustPhone);
            setCustomerGstin(loadedCustGstin);
            setInvoiceDate(loadedDate);
            setTaxBillMode(loadedTaxMode);
            setOverallDiscPct(loadedOverallDiscPct);
            setOverallDiscount(loadedOverallDiscount);
            setCategoryId(loadedCategoryId);
            setIsCreditNote(loadedIsCreditNote);
            setItems(loadedItems);

            setSavedSnapshot(
              makeSnapshot({
                invoiceNumber: loadedInvNum,
                invoiceDate: loadedDate,
                customerName: loadedCustName,
                customerPhone: loadedCustPhone,
                customerAddress: loadedCustAddr,
                customerGstin: loadedCustGstin,
                taxBillMode: loadedTaxMode,
                overallDiscount: loadedOverallDiscount,
                overallDiscPct: loadedOverallDiscPct,
                categoryId: loadedCategoryId,
                isCreditNote: loadedIsCreditNote,
                items: loadedItems,
              })
            );
          })
          .catch(() => {
            if (active) showToast('Failed to load invoice for editing', 'error');
          });
      } else {
        fetchNextNumber().then((nextNum) => {
          if (active && nextNum) {
            setInvoiceNumber(nextNum);
          }
        });

        const params = new URLSearchParams(window.location.search);
        const updatedNum = params.get('updated');
        if (updatedNum) {
          showToast(`✅ Updated ${updatedNum} — ready for new invoice`, 'success');
          window.history.replaceState({}, '', '/invoice');
        }
        if (params.get('duplicate') === '1') {
          try {
            const raw = sessionStorage.getItem('duplicateInvoice');
            if (raw) {
              const src = JSON.parse(raw) as InvoiceWithItems;
              setCustomerName(src.customer_name || '');
              setCustomerAddress(src.customer_address || '');
              setCustomerPhone(src.customer_phone || '');
              setCustomerGstin(src.customer_gstin || '');
              setTaxBillMode(Boolean(src.tax_inclusive));
              const pct = Number(src.discount) || 0;
              const flatAmt = Number(src.discount_amount) || 0;
              setOverallDiscPct(pct > 0 ? pct : 0);
              setOverallDiscount(pct > 0 ? 0 : flatAmt);
              setCategoryId(src.category_id ? String(src.category_id) : '');
              setIsCreditNote(src.type === 'credit_note');
              if (src.items?.length) {
                setItems(
                  src.items.map((i, idx) => ({
                    ...normalizeInvoiceItem(i),
                    id: `dup-${idx}-${Date.now()}`,
                  }))
                );
              }
            }
          } catch (e) {
            console.error('Duplicate prefill error', e);
          }
        } else if (params.get('credit_note') === '1') {
          setIsCreditNote(true);
        }
      }
    }, 0);

    return () => {
      active = false;
      clearTimeout(initTimer);
    };
  }, [
    initialInvoiceId,
    fetchReferenceData,
    fetchNextNumber,
    setIsEditMode,
    setEditingInvoiceId,
    setCustomerName,
    setCustomerAddress,
    setCustomerPhone,
    setCustomerGstin,
    setInvoiceDate,
    setTaxBillMode,
    setOverallDiscPct,
    setOverallDiscount,
    setCategoryId,
    setItems,
    showToast,
  ]);

  // Realtime cross-component & cross-tab sync for products, customers, categories, settings
  useRealtimeSync(['products', 'customers', 'categories', 'settings', 'businesses'], () => {
    void fetchReferenceData();
  });

  // Realtime sync for next invoice number when creating a new invoice
  useRealtimeSync(['invoices'], () => {
    if (!isEditMode && !editingInvoiceId) {
      const wasUsingSuggested = invoiceNumber.trim() === suggestedInvoiceNumber;
      fetchNextNumber().then((nextNum) => {
        if (nextNum && wasUsingSuggested) {
          setInvoiceNumber(nextNum);
        }
      });
    }
  });

  // Reposition active item dropdown if page scrolls/resizes
  useEffect(() => {
    if (activeItemAuto === null) return;
    const updatePos = () => {
      const inputEl = inputRefs.current[activeItemAuto];
      if (!inputEl) return;
      const rect = inputEl.getBoundingClientRect();
      setDropdownPos({
        top: rect.bottom + window.scrollY + 2,
        left: rect.left + window.scrollX,
        width: Math.max(rect.width, 260),
      });
    };
    window.addEventListener('scroll', updatePos, true);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('scroll', updatePos, true);
      window.removeEventListener('resize', updatePos);
    };
  }, [activeItemAuto]);

  const {
    processedItems,
    subtotal,
    cgstTotal,
    sgstTotal,
    grandTotal,
    discAmt,
    afterDisc,
    totalQty,
    validItemCount,
  } = calculateTotals(items, taxBillMode, overallDiscount, overallDiscPct);

  const getFilteredProducts = useCallback(
    (query: string) => {
      const q = query.trim().toLowerCase();
      return products.filter(
        (p) =>
          (!categoryId || !p.category_id || String(p.category_id) === String(categoryId)) &&
          p.name.toLowerCase().includes(q)
      );
    },
    [products, categoryId]
  );

  const getFilteredCustomers = useCallback(
    (query: string) => {
      const q = query.trim().toLowerCase();
      return customers.filter(
        (c) => c.name.toLowerCase().includes(q) && c.name !== query
      );
    },
    [customers]
  );

  const clearDraftKeys = useCallback(() => {
    localStorage.removeItem(LEGACY_DRAFT_KEY);
    const scopedKey = getDraftStorageKey(userId);
    if (scopedKey) localStorage.removeItem(scopedKey);
    sessionStorage.removeItem('duplicateInvoice');
    sessionStorage.removeItem('creditNoteSource');
  }, [userId]);

  const proceedWithNewInvoice = async () => {
    clearDraftKeys();

    if (isEditingExisting) {
      router.push('/invoice');
      return;
    }

    setIsEditMode(false);
    setEditingInvoiceId(null);
    setIsDraftRestored(false);
    setLastSaved(null);
    setSavedSnapshot(null);

    const blankItems = [createDefaultRow()];
    const today = getLocalTodayDateString();

    setCustomerName('');
    setCustomerPhone('');
    setCustomerAddress('');
    setCustomerGstin('');
    setItems(blankItems);
    setOverallDiscount(0);
    setOverallDiscPct(0);
    setTaxBillMode(false);
    setIsCreditNote(false);
    setInvoiceDate(today);
    setSavedSnapshot(null);

    const nextNum = await fetchNextNumber();
    if (nextNum) {
      setInvoiceNumber(nextNum);
    }
  };

  const handleNewInvoice = () => {
    if (!isSaved && (customerName.trim() || items.some((i) => i.item_name.trim()))) {
      setShowUnsavedModal(true);
    } else {
      void proceedWithNewInvoice();
    }
  };

  const selectCustomer = (c: Customer) => {
    setCustomerName(c.name);
    setCustomerAddress(c.address || '');
    setCustomerPhone(c.phone || '');
    setCustomerGstin(c.gstin || '');
    setShowCustAuto(false);
    setCustAutoHighlight(-1);
  };

  const selectProductForRow = (index: number, prod: Product) => {
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        item_name: prod.name,
        rate: Number(prod.rate) || 0,
        mrp: Number(prod.mrp) || 0,
        hsn: prod.hsn || '33074100',
        unit: prod.unit || next[index].unit || 'Pcs',
      };
      return next;
    });
    setActiveItemAuto(null);
    setDropdownPos(null);
    setItemAutoHighlight(-1);
  };

  const handleItemChange = (index: number, field: keyof InvoiceItem, value: string | number) => {
    setItems((prev) => {
      const next = [...prev];
      const updated: InvoiceItem = { ...next[index], [field]: value };
      if (field === 'item_name' && typeof value === 'string') {
        const trimmedLower = value.trim().toLowerCase();
        const prod = products.find((p) => p.name.trim().toLowerCase() === trimmedLower);
        if (prod) {
          updated.rate = Number(prod.rate) || 0;
          updated.mrp = Number(prod.mrp) || 0;
          updated.hsn = prod.hsn || '33074100';
        }
      }
      next[index] = updated;
      return next;
    });
    if (field === 'item_name') {
      setItemAutoHighlight(-1);
    }
  };

  const handleItemDiscountPctChange = (index: number, value: string) => {
    const parsed = value === '' ? 0 : Math.max(0, Math.min(100, Number(value) || 0));
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        discount: parsed,
        discount_amount: value !== '' ? 0 : next[index].discount_amount,
      };
      return next;
    });
  };

  const handleItemDiscountAmtChange = (index: number, value: string) => {
    const parsed = value === '' ? 0 : Math.max(0, Number(value) || 0);
    setItems((prev) => {
      const next = [...prev];
      next[index] = {
        ...next[index],
        discount_amount: parsed,
        discount: value !== '' ? 0 : next[index].discount,
      };
      return next;
    });
  };

  const openItemDropdown = (index: number, inputEl: HTMLInputElement | null) => {
    if (inputEl) {
      const rect = inputEl.getBoundingClientRect();
      setDropdownPos({
        top: rect.bottom + window.scrollY + 2,
        left: rect.left + window.scrollX,
        width: Math.max(rect.width, 260),
      });
    }
    setActiveItemAuto(index);
    setItemAutoHighlight(-1);
  };

  const addRow = () => setItems((prev) => [...prev, createDefaultRow()]);
  const removeRow = (index: number) => {
    if (items.length > 1) {
      setItems((prev) => prev.filter((_, i) => i !== index));
    }
  };

  useEffect(() => {
    if (pendingFocusRowRef.current !== null) {
      const targetIndex = pendingFocusRowRef.current;
      pendingFocusRowRef.current = null;
      inputRefs.current[targetIndex]?.focus();
    }
  }, [items.length]);

  useEscapeLayer(showCustAuto, () => setShowCustAuto(false), 70);
  useEscapeLayer(
    activeItemAuto !== null,
    () => {
      setActiveItemAuto(null);
      setDropdownPos(null);
    },
    70
  );
  useEscapeLayer(showUnsavedModal, () => setShowUnsavedModal(false), 75);
  useEscapeLayer(showMultiModal, () => setShowMultiModal(false), 75);
  useEscapeLayer(showPrintPreview, () => setShowPrintPreview(false), 75);

  useRegisterShortcuts([
    {
      id: 'invoice-save',
      key: 's',
      ctrlOrMeta: true,
      allowInInputs: true,
      category: 'Invoice',
      description: 'Save / Update current invoice',
      priority: 30,
      handler: () => {
        void handleSave();
      },
    },
    {
      id: 'invoice-ctrl-enter',
      key: 'enter',
      ctrlOrMeta: true,
      allowInInputs: true,
      category: 'Invoice',
      description: 'Save and finalize invoice',
      priority: 30,
      handler: () => {
        void handleSave();
      },
    },
    {
      id: 'invoice-new',
      key: 'n',
      alt: true,
      allowInInputs: true,
      category: 'Invoice',
      description: 'Create new blank invoice',
      priority: 30,
      handler: () => {
        handleNewInvoice();
      },
    },
    {
      id: 'invoice-add-row',
      key: 'r',
      alt: true,
      allowInInputs: true,
      category: 'Invoice',
      description: 'Add new item row',
      priority: 25,
      handler: () => {
        pendingFocusRowRef.current = items.length;
        addRow();
      },
    },
    {
      id: 'invoice-print',
      key: 'p',
      alt: true,
      allowInInputs: true,
      category: 'Invoice',
      description: 'Open invoice print preview',
      priority: 25,
      handler: () => {
        if (validItemCount > 0) handlePrint();
      },
    },
  ]);

  const handleSave = async () => {
    if (saving) return;

    if (!customerName.trim() || validItemCount === 0) {
      showToast('Customer name and at least one item required', 'error');
      return;
    }

    setSaving(true);

    const isUpdate = Boolean(editingInvoiceId);
    const wasEditingExisting = isEditingExisting || isEditMode;
    const trimmedInvNum = invoiceNumber.trim();
    const useAutoNumber =
      !isUpdate && (!trimmedInvNum || trimmedInvNum === suggestedInvoiceNumber);

    const payload = {
      invoice_number: trimmedInvNum || suggestedInvoiceNumber,
      auto_number: useAutoNumber,
      date: formatDateOnly(invoiceDate),
      customer_name: customerName.trim(),
      customer_address: customerAddress.trim(),
      customer_phone: customerPhone.trim(),
      customer_gstin: customerGstin.trim(),
      tax_inclusive: taxBillMode,
      discount: overallDiscPct || 0,
      discount_amount: overallDiscPct > 0 ? 0 : overallDiscount || 0,
      category_id: categoryId || null,
      business_id: businessData?.id || null,
      type: isCreditNote ? 'credit_note' : 'invoice',
      items: processedItems
        .filter((i) => i.item_name.trim().length > 0)
        .map((i) => ({
          ...i,
          free_qty: Number(i.free_qty) || 0,
          free_unit: i.free_unit || 'Pcs',
        })),
    };

    try {
      const url = isUpdate ? `/api/invoices/${editingInvoiceId}` : '/api/invoices';
      const method = isUpdate ? 'PUT' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const responseData = (await res.json().catch(() => ({}))) as Invoice & { error?: string };
      if (!res.ok) {
        throw new Error(responseData.error || 'Failed to save invoice');
      }

      const assignedNumber = responseData.invoice_number || payload.invoice_number;

      // Stay attached to the saved invoice ID so subsequent clicks to Save on a newly
      // created bill perform an update (PUT) instead of a duplicate POST / 409 conflict.
      setInvoiceNumber(assignedNumber);
      setEditingInvoiceId(responseData.id);
      setIsDraftRestored(false);
      clearDraftKeys();

      if (!wasEditingExisting) {
        setSavedSnapshot(
          makeSnapshot({
            invoiceNumber: assignedNumber,
            invoiceDate: formatDateOnly(responseData.date || invoiceDate),
            customerName: customerName.trim(),
            customerPhone: customerPhone.trim(),
            customerAddress: customerAddress.trim(),
            customerGstin: customerGstin.trim(),
            taxBillMode,
            overallDiscount,
            overallDiscPct,
            categoryId,
            isCreditNote,
            items,
          })
        );
      }

      // Auto-save any brand-new products without creating case/whitespace duplicates
      let addedNewProduct = false;
      const seenNewNames = new Set<string>();
      for (const item of processedItems) {
        const cleanName = item.item_name.trim();
        if (!cleanName) continue;
        const lowerName = cleanName.toLowerCase();
        if (seenNewNames.has(lowerName)) continue;
        seenNewNames.add(lowerName);

        const exists = products.some((p) => p.name.trim().toLowerCase() === lowerName);
        if (!exists) {
          try {
            const prodRes = await fetch('/api/products', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: cleanName,
                rate: Number(item.rate) || 0,
                mrp: Number(item.mrp) || 0,
                hsn: item.hsn || '33074100',
                category_id: categoryId || null,
              }),
            });
            if (prodRes.ok) {
              addedNewProduct = true;
            }
          } catch (e) {
            console.error('Failed to auto-save product', e);
          }
        }
      }

      await fetchReferenceData();
      notifyDataChanged(
        addedNewProduct
          ? ['invoices', 'customers', 'stats', 'products']
          : ['invoices', 'customers', 'stats']
      );

      if (wasEditingExisting) {
        router.push(`/invoice?updated=${encodeURIComponent(assignedNumber)}`);
        return;
      }

      showToast(`✅ Saved ${assignedNumber} — review and print when ready`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error saving invoice';
      showToast(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handlePrint = () => {
    const invalidItems = items.filter(
      (i) => i.item_name.trim() && (!i.quantity || Number(i.quantity) <= 0 || !i.rate || Number(i.rate) <= 0)
    );
    if (invalidItems.length > 0) {
      showToast('Please fill quantity AND rate for all items before printing!', 'error');
      return;
    }
    setShowPrintPreview(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };
  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    try {
      const data = e.dataTransfer.getData('application/json');
      if (!data) return;
      const product = JSON.parse(data) as Product;

      const droppedRow: InvoiceItem = {
        ...createDefaultRow(),
        item_name: product.name,
        quantity: 1,
        rate: Number(product.rate) || 0,
        mrp: Number(product.mrp) || 0,
        hsn: product.hsn || '33074100',
      };

      setItems((prev) => {
        const emptyIndex = prev.findIndex((i) => !i.item_name.trim());
        if (emptyIndex >= 0) {
          const next = [...prev];
          next[emptyIndex] = { ...next[emptyIndex], ...droppedRow, id: next[emptyIndex].id };
          return next;
        }
        return [...prev, droppedRow];
      });
      showToast(`Added ${product.name}`, 'success');
    } catch (err) {
      console.error('Drop error', err);
    }
  };

  const applyExtractedOrder = (order: OrderBlock) => {
    setCustomerName(order.customerName || '');
    setCustomerAddress(order.customerAddress || '');
    if (order.date) setInvoiceDate(formatDateOnly(order.date));

    const validOrderItems = order.items.filter((i) => Number(i.qty) > 0);
    const newItems: InvoiceItem[] = validOrderItems.map((i) => {
      const normName = i.name.trim().toLowerCase();
      const prod = products.find((p) => p.name.trim().toLowerCase() === normName);
      return {
        ...createDefaultRow(),
        item_name: prod?.name || i.name.trim(),
        quantity: Number(i.qty) || 1,
        rate: prod ? Number(prod.rate) || 0 : Number(i.rate) || 0,
        mrp: prod ? Number(prod.mrp) || 0 : 0,
        hsn: prod?.hsn || '33074100',
      };
    });
    setItems(newItems.length > 0 ? newItems : [createDefaultRow()]);
  };

  const filteredCustomers = showCustAuto && customerName ? getFilteredCustomers(customerName) : [];
  const activeFilteredProducts =
    activeItemAuto !== null && items[activeItemAuto]
      ? getFilteredProducts(items[activeItemAuto].item_name || '')
      : [];

  return (
    <>
      <div
        className={`bg-white rounded-xl shadow-lg p-6 md:p-8 no-print mb-8 transition-colors ${
          isDragOver
            ? 'border-4 border-dashed border-purple-500 bg-purple-50'
            : isEditMode
              ? 'border-2 border-amber-400 ring-2 ring-amber-100'
              : ''
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {isEditMode && (
          <div className="mb-6 -mx-6 md:-mx-8 -mt-6 md:-mt-8 px-6 py-3 bg-amber-50 border-b border-amber-200 rounded-t-xl flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold uppercase tracking-wide bg-amber-500 text-white whitespace-nowrap">
                ✏️ Editing Mode
              </span>
              <span className="text-sm font-medium text-amber-950">
                Editing existing bill{' '}
                <strong className="font-bold whitespace-nowrap">{invoiceNumber}</strong> — saving
                will update this bill and open a new invoice.
              </span>
            </div>
            <button
              type="button"
              onClick={handleNewInvoice}
              className="text-xs font-bold px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 hover:bg-amber-100 transition whitespace-nowrap"
            >
              ✕ Cancel &amp; New Invoice
            </button>
          </div>
        )}
        {isDragOver && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-white/80 rounded-xl pointer-events-none">
            <h2 className="text-3xl font-bold text-purple-600">Drop Product Here!</h2>
          </div>
        )}
        <div className="relative">
          {/* Header Actions */}
          <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-6 pb-6 border-b border-gray-200 gap-4">
            <div className="flex flex-col shrink-0">
              <div className="flex items-center gap-2.5">
                <h2
                  className="whitespace-nowrap"
                  style={{
                    fontSize: '22px',
                    fontWeight: 700,
                    color: isEditMode ? '#B45309' : 'var(--color-text-primary)',
                  }}
                >
                  {isEditMode
                    ? `Editing ${invoiceNumber}`
                    : isCreditNote
                      ? 'New Credit Note'
                      : 'New Invoice'}
                </h2>
                {!isEditMode && editingInvoiceId && (
                  <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 whitespace-nowrap">
                    {invoiceNumber}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 mt-1 flex-wrap">
                {isDraftRestored && !isEditMode && (
                  <span className="text-xs font-semibold px-2 py-0.5 rounded-full" style={{ background: '#FFF7ED', color: '#C2410C' }}>
                    Draft restored
                  </span>
                )}
                {lastSaved && !isEditMode && (
                  <span className="text-xs font-medium flex items-center gap-1" style={{ color: 'var(--color-success)' }}>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
                    Auto-saved {lastSaved.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
                <p className={`text-xs font-semibold ${isSaved ? 'text-green-600' : 'text-red-500'}`}>
                  {isSaved ? '• Saved' : '• Unsaved'}
                </p>
              </div>
            </div>

            <div className="flex-1 w-full md:w-auto flex justify-start md:justify-center">
              <div className="w-full md:w-auto flex flex-col md:flex-row gap-4 md:gap-3">
                <div className="w-full md:w-[220px]">
                  <div className="text-xs font-semibold text-gray-500 mb-1 text-left md:text-center">Bill Type</div>
                  <select
                    value={taxBillMode ? 'tax' : 'normal'}
                    onChange={(e) => setTaxBillMode(e.target.value === 'tax')}
                    className="bg-indigo-50 border border-indigo-200 text-indigo-700 text-base rounded-lg focus:ring-indigo-500 focus:border-indigo-500 block px-4 py-2 font-bold cursor-pointer transition w-full"
                  >
                    <option value="normal">📄 Normal Bill</option>
                    <option value="tax">🧾 Tax Bill (GST)</option>
                  </select>
                </div>
                <div className="w-full md:w-[220px]">
                  <div className="text-xs font-semibold text-gray-500 mb-1 text-left md:text-center">Category</div>
                  <select
                    value={categoryId}
                    onChange={(e) => setCategoryId(e.target.value)}
                    className="bg-white border border-gray-200 text-gray-800 text-base rounded-lg focus:ring-indigo-500 focus:border-indigo-500 block px-4 py-2 font-semibold cursor-pointer transition w-full"
                  >
                    <option value="">— All Products —</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 w-full md:w-auto mt-4 md:mt-0 justify-start md:justify-end">
              <button
                onClick={handleNewInvoice}
                className="bg-green-500 hover:bg-green-600 text-white px-4 py-2 md:py-2 rounded-lg transition font-semibold flex-1 md:flex-none text-center min-h-[44px]"
              >
                🆕 New
              </button>
              <ImportOrderButton
                onExtractSuccess={(order) => {
                  applyExtractedOrder(order);
                  showToast('✅ Order extracted', 'success');
                }}
                onMultipleOrders={(orders) => {
                  setMultiOrders(orders);
                  setShowMultiModal(true);
                }}
                onError={(msg) => showToast(msg, 'error')}
              />
              <div className="hidden md:flex items-center gap-3">
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className={
                    isEditMode
                      ? 'bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg transition shadow-sm px-5 py-2 min-h-[44px] disabled:opacity-50 whitespace-nowrap'
                      : 'btn-primary px-5 py-2 min-h-[44px] disabled:opacity-50 whitespace-nowrap'
                  }
                >
                  {saving
                    ? 'Saving...'
                    : isEditMode
                      ? '💾 Save Changes'
                      : editingInvoiceId
                        ? '💾 Update'
                        : '💾 Save'}
                </button>
                {validItemCount > 0 && (
                  <button
                    onClick={handlePrint}
                    className="bg-blue-500 hover:bg-blue-600 text-white px-5 py-2 rounded-lg transition font-semibold text-center min-h-[44px]"
                  >
                    🖨 Print
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Customer & Settings */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-6">
            <div className="relative">
              <label className="block text-sm font-semibold text-gray-700 mb-1">Customer Name *</label>
              <input
                ref={customerNameRef}
                type="text"
                value={customerName}
                onChange={(e) => {
                  setCustomerName(e.target.value);
                  setShowCustAuto(true);
                  setCustAutoHighlight(-1);
                }}
                onFocus={() => setShowCustAuto(true)}
                onBlur={() => setTimeout(() => setShowCustAuto(false), 180)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setShowCustAuto(true);
                    setCustAutoHighlight((h) => Math.min(h + 1, filteredCustomers.length - 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setCustAutoHighlight((h) => Math.max(h - 1, 0));
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    if (custAutoHighlight >= 0 && filteredCustomers[custAutoHighlight]) {
                      selectCustomer(filteredCustomers[custAutoHighlight]);
                    } else {
                      setShowCustAuto(false);
                    }
                    inputRefs.current[0]?.focus();
                  } else if (e.key === 'Escape') {
                    setShowCustAuto(false);
                  }
                }}
                className="w-full border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 focus:ring-0 outline-none transition text-gray-900 placeholder-gray-400"
                placeholder="Start typing customer name..."
              />
              {filteredCustomers.length > 0 && (
                <ul className="absolute z-10 w-full bg-white border border-gray-200 rounded-lg shadow-lg mt-1 max-h-48 overflow-y-auto">
                  {filteredCustomers.map((c, i) => (
                    <li
                      key={c.id}
                      className={`p-3 md:p-2.5 hover:bg-indigo-50 cursor-pointer border-b last:border-b-0 min-h-[44px] flex flex-col justify-center ${i === custAutoHighlight ? 'bg-indigo-50' : ''}`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectCustomer(c);
                      }}
                    >
                      <div className="font-medium text-gray-800 leading-tight">{c.name}</div>
                      <div className="text-xs text-gray-500 mt-0.5">
                        {c.address} {c.phone && `• ${c.phone}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-4">
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Invoice Date</label>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  className="w-full md:w-64 border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 outline-none transition text-gray-900"
                />
              </div>
            </div>

            <div className="md:col-span-2 flex flex-col md:grid md:grid-cols-3 gap-4 md:gap-6">
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Phone</label>
                <input
                  type="text"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  className="w-full border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 outline-none transition"
                  placeholder="Optional"
                />
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">Address</label>
                <input
                  type="text"
                  value={customerAddress}
                  onChange={(e) => setCustomerAddress(e.target.value)}
                  className="w-full border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 outline-none transition"
                  placeholder="Optional"
                />
              </div>
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">GSTIN</label>
                <input
                  type="text"
                  value={customerGstin}
                  onChange={(e) => setCustomerGstin(e.target.value)}
                  className="w-full border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 outline-none transition"
                  placeholder="Optional"
                />
              </div>
            </div>
          </div>

          {/* Invoice Number */}
          <div className="mb-6">
            <label className="block text-sm font-semibold text-gray-700 mb-1">Invoice Number</label>
            <input
              type="text"
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value)}
              className="w-full md:w-64 border-2 border-gray-200 rounded-lg p-3 md:p-2.5 min-h-[44px] focus:border-indigo-500 outline-none transition font-mono font-semibold"
            />
          </div>

          {/* Items Table */}
          <div className="border-2 border-gray-200 rounded-xl mb-6 bg-white overflow-hidden">
            <div className="hidden md:grid grid-cols-[minmax(200px,1fr)_80px_100px_80px_80px_80px_100px_100px_100px_50px] gap-2 p-3 bg-gray-50 border-b-2 text-sm font-bold text-gray-700">
              <div>Item Name</div>
              <div>HSN</div>
              <div className="text-right">MRP (₹)</div>
              <div className="text-right">Qty</div>
              <div>Unit</div>
              <div className="text-right">Free</div>
              <div className="text-right">Rate (₹)</div>
              <div className="text-right">Disc % / ₹</div>
              <div className="text-right">Amount</div>
              <div></div>
            </div>

            <div className="divide-y divide-gray-200 p-3 md:p-0 bg-gray-50 md:bg-white">
              {processedItems.map((item, index) => (
                <div
                  key={item.id}
                  className="flex flex-col md:grid md:grid-cols-[minmax(200px,1fr)_80px_100px_80px_80px_80px_100px_100px_100px_50px] gap-3 md:gap-2 p-4 md:p-2 hover:bg-gray-50 transition rounded-xl md:rounded-none border border-gray-200 md:border-0 mb-4 md:mb-0 bg-white shadow-sm md:shadow-none"
                >
                  <div className="flex md:contents justify-between gap-2 relative">
                    <div className="flex-1 relative md:self-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Item Name</label>
                      <input
                        type="text"
                        value={item.item_name}
                        ref={(el) => {
                          inputRefs.current[index] = el;
                        }}
                        onChange={(e) => {
                          handleItemChange(index, 'item_name', e.target.value);
                          openItemDropdown(index, e.currentTarget);
                        }}
                        onClick={(e) => openItemDropdown(index, e.currentTarget)}
                        onFocus={(e) => {
                          e.currentTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
                          openItemDropdown(index, e.currentTarget);
                        }}
                        onBlur={() =>
                          setTimeout(() => {
                            setActiveItemAuto(null);
                            setDropdownPos(null);
                          }, 180)
                        }
                        onKeyDown={(e) => {
                          const filtered = getFilteredProducts(item.item_name || '');
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            openItemDropdown(index, e.currentTarget);
                            setItemAutoHighlight((h) => Math.min(h + 1, filtered.length - 1));
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setItemAutoHighlight((h) => Math.max(h - 1, 0));
                          } else if (e.key === 'Enter') {
                            e.preventDefault();
                            if (
                              activeItemAuto === index &&
                              itemAutoHighlight >= 0 &&
                              filtered[itemAutoHighlight]
                            ) {
                              selectProductForRow(index, filtered[itemAutoHighlight]);
                              qtyRefs.current[index]?.focus();
                            } else if (item.item_name.trim()) {
                              setActiveItemAuto(null);
                              setDropdownPos(null);
                              qtyRefs.current[index]?.focus();
                            }
                          } else if (e.key === 'Escape') {
                            setActiveItemAuto(null);
                            setDropdownPos(null);
                          }
                        }}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] focus:border-indigo-500 outline-none text-gray-900 placeholder-gray-400 font-medium"
                        placeholder="Item name"
                      />
                    </div>
                    <button
                      onClick={() => removeRow(index)}
                      className="md:hidden mt-5 text-red-400 hover:text-red-600 p-2 rounded-lg hover:bg-red-50 min-h-[44px]"
                    >
                      <Trash2 className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 md:contents gap-3 md:gap-2">
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">HSN</label>
                      <input
                        type="text"
                        value={item.hsn || ''}
                        onChange={(e) => handleItemChange(index, 'hsn', e.target.value)}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] focus:border-indigo-500 outline-none text-gray-900"
                        placeholder="HSN"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">MRP (₹)</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={Number(item.mrp) === 0 ? '' : item.mrp}
                        onChange={(e) => handleItemChange(index, 'mrp', e.target.value)}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Qty</label>
                      <input
                        ref={(el) => {
                          qtyRefs.current[index] = el;
                        }}
                        type="number"
                        min="0"
                        step="0.01"
                        value={Number(item.quantity) === 0 ? '' : item.quantity}
                        onChange={(e) => handleItemChange(index, 'quantity', e.target.value)}
                        onFocus={(e) => e.target.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            rateRefs.current[index]?.focus();
                          }
                        }}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none font-bold"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Unit</label>
                      <select
                        value={item.unit || 'Pcs'}
                        onChange={(e) => handleItemChange(index, 'unit', e.target.value)}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] focus:border-indigo-500 outline-none text-gray-900 bg-white"
                      >
                        <option value="Pcs">Pcs</option>
                        <option value="Dozen">Dozen</option>
                        <option value="Kg">Kg</option>
                        <option value="Ltr">Ltr</option>
                        <option value="Box">Box</option>
                        <option value="Pack">Pack</option>
                      </select>
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Free Qty</label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        value={Number(item.free_qty) === 0 ? '' : item.free_qty}
                        onChange={(e) => handleItemChange(index, 'free_qty', e.target.value)}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none bg-green-50"
                        placeholder="0"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Rate (₹)</label>
                      <input
                        ref={(el) => {
                          rateRefs.current[index] = el;
                        }}
                        type="number"
                        min="0"
                        step="0.01"
                        value={Number(item.rate) === 0 ? '' : item.rate}
                        onChange={(e) => handleItemChange(index, 'rate', e.target.value)}
                        onFocus={(e) => e.target.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            discRefs.current[index]?.focus();
                          }
                        }}
                        className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none"
                      />
                    </div>
                    <div className="flex flex-col justify-center">
                      <label className="md:hidden text-xs text-gray-500 font-semibold mb-1 block">Disc % / ₹</label>
                      <div className="flex flex-col gap-2">
                        <input
                          ref={(el) => {
                            discRefs.current[index] = el;
                          }}
                          type="number"
                          min="0"
                          step="0.01"
                          value={Number(item.discount) === 0 ? '' : item.discount}
                          onChange={(e) => handleItemDiscountPctChange(index, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (index < items.length - 1) {
                                inputRefs.current[index + 1]?.focus();
                              } else if (item.item_name.trim()) {
                                pendingFocusRowRef.current = index + 1;
                                addRow();
                              }
                            }
                          }}
                          className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none text-red-600"
                          placeholder="%"
                        />
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={Number(item.discount_amount) === 0 ? '' : item.discount_amount}
                          onChange={(e) => handleItemDiscountAmtChange(index, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (index < items.length - 1) {
                                inputRefs.current[index + 1]?.focus();
                              } else if (item.item_name.trim()) {
                                pendingFocusRowRef.current = index + 1;
                                addRow();
                              }
                            }
                          }}
                          className="w-full border border-gray-300 rounded-lg p-3 md:p-1.5 min-h-[44px] text-right focus:border-indigo-500 outline-none text-red-600"
                          placeholder="₹"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex md:contents justify-between items-center mt-2 md:mt-0 pt-3 md:pt-0 border-t border-dashed border-gray-200 md:border-0">
                    <div className="md:hidden text-sm font-semibold text-gray-600">Total Amount</div>
                    <div className="text-right font-bold text-indigo-700 md:text-gray-900 md:font-medium flex items-center md:justify-end text-lg md:text-sm">
                      ₹{item.total.toFixed(2)}
                    </div>
                    <div className="hidden md:flex justify-center items-center">
                      <button
                        onClick={() => removeRow(index)}
                        className="text-red-400 hover:text-red-600 p-2 rounded-lg hover:bg-red-50 transition min-h-[44px]"
                        title="Remove Item"
                      >
                        <Trash2 className="w-5 h-5" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Portal dropdown — rendered outside table to escape overflow:hidden */}
          {typeof document !== 'undefined' &&
            activeItemAuto !== null &&
            dropdownPos &&
            activeFilteredProducts.length > 0 &&
            createPortal(
              <ul
                style={{
                  position: 'absolute',
                  top: dropdownPos.top,
                  left: dropdownPos.left,
                  width: dropdownPos.width,
                  zIndex: 9999,
                }}
                className="bg-white border border-gray-200 rounded-lg shadow-2xl max-h-56 overflow-y-auto"
              >
                {activeFilteredProducts.map((p, i) => (
                  <li
                    key={p.id}
                    className={`px-3 py-2 border-b last:border-b-0 cursor-pointer flex justify-between items-center ${i === itemAutoHighlight ? 'bg-indigo-100' : 'hover:bg-indigo-50'}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      selectProductForRow(activeItemAuto, p);
                    }}
                  >
                    <span className="font-medium text-gray-900 text-sm">{p.name}</span>
                    <span className="text-gray-500 text-sm">₹{Number(p.rate || 0)}</span>
                  </li>
                ))}
              </ul>,
              document.body
            )}

          <button
            onClick={addRow}
            className="flex items-center justify-center md:justify-start gap-2 text-indigo-700 bg-indigo-50 hover:bg-indigo-100 md:bg-transparent md:hover:bg-transparent md:text-indigo-600 font-semibold md:hover:text-indigo-800 transition mb-8 w-full md:w-auto p-4 md:p-0 rounded-xl md:rounded-none min-h-[56px] md:min-h-0 text-lg md:text-base border-2 border-indigo-100 md:border-0"
          >
            <div className="bg-indigo-200 md:bg-indigo-100 p-1.5 md:p-1 rounded-lg md:rounded">
              <Plus className="w-5 h-5 md:w-4 md:h-4" />
            </div>
            Add Item
          </button>

          {/* Totals Section */}
          <div className="flex flex-col md:flex-row justify-end border-t-2 border-gray-200 pt-6">
            <div className="w-full md:w-1/3 space-y-3">
              <div className="flex justify-between text-gray-600">
                <span>Subtotal:</span>
                <span className="font-semibold">₹{subtotal.toFixed(2)}</span>
              </div>
              <div className="flex justify-between items-center text-gray-600 gap-2">
                <span className="whitespace-nowrap">Discount:</span>
                <div className="flex items-center gap-1">
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={overallDiscPct === 0 ? '' : overallDiscPct}
                    onChange={(e) => {
                      setOverallDiscPct(
                        e.target.value === '' ? 0 : Math.max(0, Math.min(100, Number(e.target.value) || 0))
                      );
                      setOverallDiscount(0);
                    }}
                    className="w-16 border border-gray-300 rounded p-1 text-right focus:border-indigo-500 outline-none"
                    placeholder="%"
                  />
                  <span className="text-gray-400">%</span>
                  <span className="text-gray-400 mx-1">or</span>
                  <span className="text-gray-400">₹</span>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={overallDiscount === 0 ? '' : overallDiscount}
                    onChange={(e) => {
                      setOverallDiscount(
                        e.target.value === '' ? 0 : Math.max(0, Number(e.target.value) || 0)
                      );
                      setOverallDiscPct(0);
                    }}
                    className="w-20 border border-gray-300 rounded p-1 text-right focus:border-indigo-500 outline-none"
                    placeholder="0"
                  />
                </div>
              </div>
              {taxBillMode && (
                <>
                  <div className="flex justify-between text-gray-600">
                    <span>CGST (2.5%):</span>
                    <span className="font-semibold">₹{cgstTotal.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-gray-600">
                    <span>SGST (2.5%):</span>
                    <span className="font-semibold">₹{sgstTotal.toFixed(2)}</span>
                  </div>
                </>
              )}
              <div className="flex justify-between text-xl font-bold text-gray-800 pt-3 border-t">
                <span>Grand Total:</span>
                <span className="text-indigo-600">₹{grandTotal.toFixed(2)}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {toast && <Toast {...toast} />}

      {/* Unsaved Changes Form Warning Modal */}
      {showUnsavedModal && (
        <div className="fixed inset-0 z-[250] bg-gray-900/60 flex items-center justify-center p-4 backdrop-blur-sm">
          <div className="bg-white rounded-xl shadow-2xl p-6 max-w-sm w-full animate-in fade-in zoom-in duration-200">
            <h3 className="text-xl font-bold text-gray-900 mb-2">Unsaved Changes</h3>
            <p className="text-gray-600 mb-6">
              You have unsaved changes in this invoice. Are you sure you want to discard them and create a new invoice?
            </p>
            <div className="flex justify-end gap-3 flex-wrap">
              <button
                onClick={() => setShowUnsavedModal(false)}
                className="px-4 py-2 text-gray-700 font-semibold hover:bg-gray-100 rounded-lg transition"
              >
                Keep Editing
              </button>
              <button
                onClick={() => {
                  setShowUnsavedModal(false);
                  void proceedWithNewInvoice();
                }}
                className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 transition"
              >
                Discard & New
              </button>
            </div>
          </div>
        </div>
      )}

      <MultiOrderModal
        isOpen={showMultiModal}
        onClose={() => setShowMultiModal(false)}
        orders={multiOrders}
        onSelectOrder={(order) => {
          applyExtractedOrder(order);
          setShowMultiModal(false);
          showToast('✅ Order loaded', 'success');
        }}
      />

      {/* Print Preview Modal */}
      {showPrintPreview && (
        <div className="fixed inset-0 z-[200] bg-gray-900/95 flex flex-col no-print backdrop-blur-md">
          <div className="bg-white px-4 py-4 flex justify-between items-center shadow-lg pb-[calc(1rem+env(safe-area-inset-top))]">
            <button
              onClick={() => setShowPrintPreview(false)}
              className="text-gray-600 font-bold px-4 py-2 bg-gray-100 rounded-lg active:bg-gray-200"
            >
              Cancel
            </button>
            <h2 className="font-bold text-xl text-gray-800">Print Preview</h2>
            <button
              onClick={() => {
                const originalTitle = document.title;
                const sanitizedCustomer =
                  customerName.trim().replace(/[^a-zA-Z0-9]/g, '_') || 'Customer';
                document.title = `${invoiceNumber}_${sanitizedCustomer}_${invoiceDate}`;
                window.print();
                setTimeout(() => {
                  document.title = originalTitle;
                }, 500);
              }}
              className="btn-primary px-5 py-2 flex items-center gap-2"
            >
              🖨 Print / PDF
            </button>
          </div>
          <div className="flex-1 overflow-auto p-4 md:p-8 flex justify-center items-start touch-pan-x touch-pan-y">
            <InvoicePrint
              invoice={{
                id: editingInvoiceId || '',
                user_id: '',
                invoice_number: invoiceNumber,
                date: invoiceDate,
                customer_name: customerName,
                customer_address: customerAddress,
                customer_phone: customerPhone,
                customer_gstin: customerGstin,
                tax_inclusive: taxBillMode,
                discount: overallDiscPct,
                subtotal,
                discount_amount: discAmt,
                after_discount: afterDisc,
                cgst: cgstTotal,
                sgst: sgstTotal,
                grand_total: grandTotal,
                total_quantity: totalQty,
                total_items: validItemCount,
                amount_words: numberToWords(Math.round(grandTotal)),
              }}
              items={processedItems}
              business={businessData || { id: '', user_id: '', name: 'My Business' }}
              gstEnabled={taxBillMode}
              previewMode={true}
            />
          </div>
        </div>
      )}

      {/* Hidden print container for normal Ctrl+P and modal Print */}
      <InvoicePrint
        invoice={{
          id: editingInvoiceId || '',
          user_id: '',
          invoice_number: invoiceNumber,
          date: invoiceDate,
          customer_name: customerName,
          customer_address: customerAddress,
          customer_phone: customerPhone,
          customer_gstin: customerGstin,
          tax_inclusive: taxBillMode,
          discount: overallDiscPct,
          subtotal,
          discount_amount: discAmt,
          after_discount: afterDisc,
          cgst: cgstTotal,
          sgst: sgstTotal,
          grand_total: grandTotal,
          total_quantity: totalQty,
          total_items: validItemCount,
          amount_words: numberToWords(Math.round(grandTotal)),
        }}
        items={processedItems}
        business={businessData || { id: '', user_id: '', name: 'My Business' }}
        gstEnabled={taxBillMode}
        previewMode={false}
      />

      {/* Mobile Sticky Action Bar */}
      <div className="md:hidden fixed bottom-[60px] left-0 right-0 bg-white border-t border-gray-200 p-3 flex gap-3 shadow-[0_-10px_15px_-3px_rgba(0,0,0,0.1)] z-40 no-print">
        <button
          onClick={handleSave}
          disabled={saving}
          className={
            isEditMode
              ? 'bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg transition shadow-sm flex-1 min-h-[48px] disabled:opacity-50'
              : 'btn-primary flex-1 min-h-[48px] disabled:opacity-50'
          }
        >
          {saving
            ? 'Saving...'
            : isEditMode
              ? '💾 Save Changes'
              : editingInvoiceId
                ? '💾 Update'
                : '💾 Save'}
        </button>
        {validItemCount > 0 && (
          <button
            onClick={handlePrint}
            className="bg-blue-500 hover:bg-blue-600 text-white p-3 rounded-lg font-bold flex-1 min-h-[48px] shadow-md"
          >
            🖨 Print / PDF
          </button>
        )}
      </div>
    </>
  );
}
