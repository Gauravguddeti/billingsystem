'use client';

import React, { useState } from 'react';
import {
  FileText,
  Trash2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Printer,
  RotateCcw,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { AiDraftItem, AiInvoiceDraft } from '@/lib/ai/types';

interface AiDraftInvoiceCardProps {
  conversationId: string;
  draft: AiInvoiceDraft;
  onDraftUpdated: (nextDraft: AiInvoiceDraft) => void;
  onDirectSave: () => Promise<void> | void;
  savingDraft?: boolean;
  disabled?: boolean;
}

export function AiDraftInvoiceCard({
  conversationId,
  draft,
  onDraftUpdated,
  onDirectSave,
  savingDraft = false,
  disabled = false,
}: AiDraftInvoiceCardProps) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(true);
  const [savingInline, setSavingInline] = useState(false);

  const hasContent = Boolean(draft.customer_name.trim()) || draft.items.length > 0;
  if (!hasContent) return null;

  const isSaved = Boolean(draft.saved_invoice_id && draft.saved_invoice_number);

  const persistPatch = async (patch: Partial<AiInvoiceDraft> | { reset: true }) => {
    if (!conversationId || savingInline || isSaved) return;
    setSavingInline(true);
    try {
      const body = 'reset' in patch ? { reset: true } : { draft: { ...draft, ...patch } };
      const res = await fetch(`/api/ai/conversations/${conversationId}/draft`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { draft?: AiInvoiceDraft };
      if (res.ok && data.draft) {
        onDraftUpdated(data.draft);
      }
    } finally {
      setSavingInline(false);
    }
  };

  const updateItem = (itemId: string, changes: Partial<AiDraftItem>) => {
    const nextItems = draft.items.map((it) => (it.id === itemId ? { ...it, ...changes } : it));
    void persistPatch({ items: nextItems });
  };

  const removeItem = (itemId: string) => {
    const nextItems = draft.items.filter((it) => it.id !== itemId);
    void persistPatch({ items: nextItems });
  };

  const openInFullEditor = () => {
    try {
      sessionStorage.setItem(
        'duplicateInvoice',
        JSON.stringify({
          customer_name: draft.customer_name,
          customer_address: draft.customer_address || '',
          customer_phone: draft.customer_phone || '',
          customer_gstin: draft.customer_gstin || '',
          tax_inclusive: draft.tax_inclusive,
          discount: draft.discount,
          discount_amount: draft.discount_amount,
          category_id: draft.category_id || '',
          type: draft.type,
          items: draft.items,
        })
      );
      router.push('/invoice?duplicate=1');
    } catch {
      router.push('/invoice');
    }
  };

  return (
    <div className="mx-3 mb-2 rounded-xl border border-indigo-200 bg-indigo-50/50 overflow-hidden shadow-xs">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded((v) => !v);
          }
        }}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 bg-indigo-100/70 hover:bg-indigo-100 transition cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          {isSaved ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <FileText className="w-4 h-4 text-indigo-700 shrink-0" />
          )}
          <div className="min-w-0 text-left">
            <div className="text-xs font-bold text-indigo-950 truncate">
              {isSaved
                ? `Saved ${draft.saved_invoice_number} — ${draft.customer_name}`
                : `Live Draft${draft.customer_name ? ` — ${draft.customer_name}` : ''}`}
            </div>
            <div className="text-[11px] text-indigo-700">
              {draft.items.length} item{draft.items.length === 1 ? '' : 's'} ({draft.total_qty} qty) •{' '}
              <span className="font-bold">₹{draft.grand_total.toFixed(2)}</span>
              {draft.tax_inclusive ? ' (GST)' : ''}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {savingInline && <span className="text-[10px] text-indigo-600">Updating...</span>}
          {expanded ? (
            <ChevronUp className="w-4 h-4 text-indigo-700" />
          ) : (
            <ChevronDown className="w-4 h-4 text-indigo-700" />
          )}
        </div>
      </div>

      {expanded && (
        <div className="p-3 space-y-2.5 bg-white border-t border-indigo-100 text-xs">
          {/* Customer & Mode Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-gray-100">
            <div className="min-w-0">
              <span className="font-semibold text-gray-800">
                {draft.customer_name || 'No customer selected yet'}
              </span>
              {Number(draft.customer_outstanding || 0) > 0 && (
                <span className="ml-2 px-1.5 py-0.5 rounded bg-red-50 text-red-700 font-semibold text-[10px]">
                  Due ₹{Number(draft.customer_outstanding).toFixed(0)}
                </span>
              )}
              {draft.ignore_stock && (
                <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-semibold text-[10px]">
                  Stock Bypassed
                </span>
              )}
            </div>
            {!isSaved && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={disabled || savingInline}
                  onClick={() => void persistPatch({ tax_inclusive: !draft.tax_inclusive })}
                  className={`px-2 py-1 rounded text-[11px] font-semibold border transition ${
                    draft.tax_inclusive
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                      : 'bg-gray-50 border-gray-200 text-gray-600'
                  }`}
                >
                  {draft.tax_inclusive ? 'GST Tax Bill' : 'Normal Bill'}
                </button>
              </div>
            )}
          </div>

          {/* Line Items */}
          {draft.items.length === 0 ? (
            <p className="text-gray-400 py-2 text-center">No items added to draft yet</p>
          ) : (
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {draft.items.map((it) => (
                <div
                  key={it.id}
                  className="p-2 rounded-lg border border-gray-200 bg-gray-50/70 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-gray-800 truncate">{it.item_name}</span>
                    {!isSaved && (
                      <button
                        type="button"
                        onClick={() => removeItem(it.id)}
                        disabled={disabled || savingInline}
                        className="text-gray-400 hover:text-red-600 p-0.5"
                        title="Remove item"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-4 gap-1.5 items-center">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      disabled={isSaved || disabled || savingInline}
                      value={it.quantity}
                      onChange={(e) =>
                        updateItem(it.id, { quantity: Math.max(0, Number(e.target.value) || 0) })
                      }
                      className="border border-gray-300 rounded px-1.5 py-1 text-right font-semibold"
                      title="Quantity"
                    />
                    <select
                      disabled={isSaved || disabled || savingInline}
                      value={it.unit}
                      onChange={(e) => updateItem(it.id, { unit: e.target.value })}
                      className="border border-gray-300 rounded px-1 py-1 bg-white"
                      title="Unit"
                    >
                      <option value="Pcs">Pcs</option>
                      <option value="Dozen">Dozen</option>
                      <option value="Kg">Kg</option>
                      <option value="Ltr">Ltr</option>
                      <option value="Box">Box</option>
                      <option value="Pack">Pack</option>
                    </select>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      disabled={isSaved || disabled || savingInline}
                      value={it.rate}
                      onChange={(e) =>
                        updateItem(it.id, { rate: Math.max(0, Number(e.target.value) || 0) })
                      }
                      className="border border-gray-300 rounded px-1.5 py-1 text-right"
                      title="Rate (₹)"
                    />
                    <div className="text-right font-bold text-gray-900">
                      ₹{(it.quantity * Math.max(0, it.rate * (1 - (it.discount || 0) / 100) - (it.discount_amount || 0))).toFixed(2)}
                    </div>
                  </div>
                  {(it.stock_warning || it.rate_warning) && (
                    <div className="flex items-center gap-1 text-[10px] text-amber-700 font-medium">
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span>{it.stock_warning || it.rate_warning}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Discount & Totals */}
          <div className="pt-2 border-t border-gray-100 space-y-1">
            {!isSaved && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-gray-600">Overall Discount (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  disabled={disabled || savingInline}
                  value={draft.discount || ''}
                  onChange={(e) =>
                    void persistPatch({
                      discount: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                      discount_amount: 0,
                    })
                  }
                  placeholder="0%"
                  className="w-16 border border-gray-300 rounded px-1.5 py-0.5 text-right"
                />
              </div>
            )}
            <div className="flex justify-between text-gray-600">
              <span>Subtotal</span>
              <span>₹{draft.subtotal.toFixed(2)}</span>
            </div>
            {draft.effective_discount_amount > 0 && (
              <div className="flex justify-between text-red-600">
                <span>Discount</span>
                <span>-₹{draft.effective_discount_amount.toFixed(2)}</span>
              </div>
            )}
            {draft.tax_inclusive && (
              <div className="flex justify-between text-gray-600">
                <span>GST (CGST 2.5% + SGST 2.5%)</span>
                <span>₹{(draft.cgst_total + draft.sgst_total).toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-sm text-gray-900 pt-1 border-t border-gray-100">
              <span>Grand Total</span>
              <span className="text-indigo-700">₹{draft.grand_total.toFixed(2)}</span>
            </div>
          </div>

          {/* Actions */}
          <div className="flex flex-wrap gap-2 pt-1">
            {isSaved ? (
              <>
                <button
                  type="button"
                  onClick={() => router.push(`/invoice/${draft.saved_invoice_id}`)}
                  className="flex-1 btn-secondary py-1.5 px-2.5 text-xs flex items-center justify-center gap-1"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Open Bill
                </button>
                <button
                  type="button"
                  onClick={() => router.push(`/invoice/${draft.saved_invoice_id}/print`)}
                  className="flex-1 btn-primary py-1.5 px-2.5 text-xs flex items-center justify-center gap-1"
                >
                  <Printer className="w-3.5 h-3.5" /> Print
                </button>
                <button
                  type="button"
                  onClick={() => void persistPatch({ reset: true })}
                  className="px-2.5 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-100 text-gray-600 text-xs flex items-center gap-1"
                  title="Clear saved draft"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> New
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={
                    disabled ||
                    savingDraft ||
                    savingInline ||
                    !draft.customer_name.trim() ||
                    draft.items.length === 0
                  }
                  onClick={() => void onDirectSave()}
                  className="flex-1 btn-primary py-1.5 px-2.5 text-xs disabled:opacity-50"
                >
                  {savingDraft ? 'Saving...' : 'Save Invoice'}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={openInFullEditor}
                  className="btn-secondary py-1.5 px-2.5 text-xs flex items-center gap-1"
                  title="Load this draft into the full invoice page"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Form
                </button>
                <button
                  type="button"
                  disabled={disabled || savingInline}
                  onClick={() => void persistPatch({ reset: true })}
                  className="px-2 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-100 text-gray-500 text-xs"
                  title="Discard draft"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
