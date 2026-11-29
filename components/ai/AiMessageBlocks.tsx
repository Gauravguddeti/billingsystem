'use client';

import React, { useState } from 'react';
import { CheckCircle2, ExternalLink, Printer, XCircle, Edit3, ShieldAlert } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { AiUiBlock } from '@/lib/ai/types';

interface AiMessageBlocksProps {
  blocks: AiUiBlock[];
  actionStatuses: Record<string, string>;
  onSendQuickReply: (text: string) => void;
  onConfirmAction: (params: {
    actionId: string;
    decision: 'confirm' | 'cancel';
    overrideRate?: number;
  }) => Promise<void>;
  busy?: boolean;
}

export function AiMessageBlocks({
  blocks,
  actionStatuses,
  onSendQuickReply,
  onConfirmAction,
  busy = false,
}: AiMessageBlocksProps) {
  const router = useRouter();
  const [rateOverrides, setRateOverrides] = useState<Record<string, string>>({});
  const [runningActionId, setRunningActionId] = useState<string | null>(null);

  if (!blocks || blocks.length === 0) return null;

  const triggerAction = async (
    actionId: string,
    decision: 'confirm' | 'cancel',
    overrideRate?: number
  ) => {
    if (runningActionId) return;
    setRunningActionId(actionId);
    try {
      await onConfirmAction({ actionId, decision, overrideRate });
    } finally {
      setRunningActionId(null);
    }
  };

  return (
    <div className="mt-2 space-y-2">
      {blocks.map((block, idx) => {
        if (block.type === 'quick_replies') {
          return (
            <div key={idx} className="flex flex-wrap gap-1.5">
              {block.options.map((opt, optIdx) => (
                <button
                  key={optIdx}
                  type="button"
                  disabled={busy}
                  onClick={() => onSendQuickReply(opt.value)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold transition border disabled:opacity-50 ${
                    opt.style === 'primary'
                      ? 'bg-indigo-600 hover:bg-indigo-700 text-white border-indigo-600'
                      : opt.style === 'warning'
                        ? 'bg-amber-50 hover:bg-amber-100 text-amber-800 border-amber-300'
                        : 'bg-white hover:bg-gray-50 text-gray-700 border-gray-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          );
        }

        if (block.type === 'candidate_picker') {
          return (
            <div
              key={idx}
              className="rounded-xl border border-indigo-200 bg-white p-2.5 space-y-1.5 shadow-2xs"
            >
              <div className="text-xs font-semibold text-gray-700">{block.prompt}</div>
              <div className="flex flex-col gap-1">
                {block.candidates.map((cand) => (
                  <button
                    key={cand.id}
                    type="button"
                    disabled={busy}
                    onClick={() => onSendQuickReply(cand.selectValue)}
                    className="w-full text-left px-2.5 py-2 rounded-lg border border-gray-200 hover:border-indigo-400 hover:bg-indigo-50/70 transition flex items-center justify-between gap-2 disabled:opacity-50"
                  >
                    <span className="text-xs font-bold text-gray-900 truncate">{cand.label}</span>
                    <span className="text-[11px] text-gray-500 shrink-0">{cand.detail}</span>
                  </button>
                ))}
              </div>
            </div>
          );
        }

        if (block.type === 'rate_editor') {
          const status = actionStatuses[block.action_id] || 'pending';
          const resolved = status !== 'pending';
          const rawInput =
            rateOverrides[block.action_id] ?? String(block.suggested_rate ?? block.current_rate);
          const isRunning = runningActionId === block.action_id;

          return (
            <div
              key={block.action_id}
              className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 space-y-2.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-bold text-gray-900">
                  <Edit3 className="w-3.5 h-3.5 text-amber-600" />
                  <span>{block.product_name}</span>
                </div>
                <span className="text-gray-500">Current: ₹{block.current_rate.toFixed(2)}</span>
              </div>

              {!resolved ? (
                <>
                  <div className="flex items-center gap-2">
                    <label className="font-semibold text-gray-700 shrink-0">New Rate (₹):</label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={rawInput}
                      onChange={(e) =>
                        setRateOverrides((prev) => ({
                          ...prev,
                          [block.action_id]: e.target.value,
                        }))
                      }
                      className="flex-1 border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm font-bold text-right bg-white"
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={isRunning || busy}
                      onClick={() =>
                        void triggerAction(
                          block.action_id,
                          'confirm',
                          Math.max(0, Number(rawInput) || 0)
                        )
                      }
                      className="flex-1 btn-primary py-1.5 px-3 text-xs disabled:opacity-50"
                    >
                      {isRunning ? 'Updating...' : 'Update Rate'}
                    </button>
                    <button
                      type="button"
                      disabled={isRunning || busy}
                      onClick={() => void triggerAction(block.action_id, 'cancel')}
                      className="btn-secondary py-1.5 px-3 text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <div
                  className={`flex items-center gap-1.5 font-semibold ${
                    status === 'completed' ? 'text-emerald-700' : 'text-gray-500'
                  }`}
                >
                  {status === 'completed' ? (
                    <CheckCircle2 className="w-4 h-4" />
                  ) : (
                    <XCircle className="w-4 h-4" />
                  )}
                  <span>
                    {status === 'completed' ? 'Product updated in database' : 'Update cancelled'}
                  </span>
                </div>
              )}
            </div>
          );
        }

        if (block.type === 'confirm_action') {
          const status = actionStatuses[block.action_id] || 'pending';
          const resolved = status !== 'pending';
          const isRunning = runningActionId === block.action_id;
          const isDanger = block.variant === 'danger' || block.action_type === 'delete_record';

          return (
            <div
              key={block.action_id}
              className={`rounded-xl border bg-white p-3 space-y-2.5 shadow-2xs text-xs ${
                isDanger ? 'border-red-300 bg-red-50/30' : 'border-indigo-200'
              }`}
            >
              <div
                className={`flex items-center gap-1.5 font-bold ${
                  isDanger ? 'text-red-800' : 'text-gray-900'
                }`}
              >
                <ShieldAlert
                  className={`w-4 h-4 shrink-0 ${isDanger ? 'text-red-600' : 'text-indigo-600'}`}
                />
                <span>{block.title}</span>
              </div>
              <p className="text-gray-600">{block.summary}</p>
              <div className="rounded-lg bg-gray-50 border border-gray-100 divide-y divide-gray-100">
                {block.details.map((row, rIdx) => (
                  <div key={rIdx} className="flex justify-between px-2.5 py-1.5 gap-2">
                    <span className="text-gray-500">{row.label}</span>
                    <span className="font-semibold text-gray-900 text-right">{row.value}</span>
                  </div>
                ))}
              </div>
              {!resolved ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={isRunning || busy}
                    onClick={() => void triggerAction(block.action_id, 'confirm')}
                    className={
                      isDanger
                        ? 'flex-1 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg py-1.5 px-3 text-xs disabled:opacity-50 transition'
                        : 'flex-1 btn-primary py-1.5 px-3 text-xs disabled:opacity-50'
                    }
                  >
                    {isRunning ? 'Processing...' : block.confirm_label}
                  </button>
                  <button
                    type="button"
                    disabled={isRunning || busy}
                    onClick={() => void triggerAction(block.action_id, 'cancel')}
                    className="btn-secondary py-1.5 px-3 text-xs"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div
                  className={`flex items-center gap-1.5 font-semibold ${
                    status === 'completed'
                      ? isDanger
                        ? 'text-red-700'
                        : 'text-emerald-700'
                      : 'text-gray-500'
                  }`}
                >
                  {status === 'completed' ? (
                    <CheckCircle2 className="w-4 h-4" />
                  ) : (
                    <XCircle className="w-4 h-4" />
                  )}
                  <span>
                    {status === 'completed'
                      ? block.action_type === 'delete_record'
                        ? 'Deleted cleanly'
                        : 'Confirmed & saved'
                      : 'Cancelled'}
                  </span>
                </div>
              )}
            </div>
          );
        }

        if (block.type === 'action_receipt') {
          const isDeleteReceipt = block.action_type === 'delete_record';
          return (
            <div
              key={idx}
              className={`rounded-xl border p-3 space-y-2 text-xs ${
                isDeleteReceipt
                  ? 'border-red-200 bg-red-50/70'
                  : 'border-emerald-200 bg-emerald-50/70'
              }`}
            >
              <div className="flex items-start gap-2">
                <CheckCircle2
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    isDeleteReceipt ? 'text-red-600' : 'text-emerald-600'
                  }`}
                />
                <div>
                  <div
                    className={`font-bold ${
                      isDeleteReceipt ? 'text-red-950' : 'text-emerald-950'
                    }`}
                  >
                    {block.title}
                  </div>
                  <div className={isDeleteReceipt ? 'text-red-800' : 'text-emerald-800'}>
                    {block.subtitle}
                  </div>
                </div>
              </div>
              {block.invoice_id && !isDeleteReceipt && (
                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => router.push(`/invoice/${block.invoice_id}`)}
                    className="flex-1 btn-secondary py-1.5 px-2.5 text-xs flex items-center justify-center gap-1"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Edit Bill
                  </button>
                  <button
                    type="button"
                    onClick={() => router.push(`/invoice/${block.invoice_id}/print`)}
                    className="flex-1 btn-primary py-1.5 px-2.5 text-xs flex items-center justify-center gap-1"
                  >
                    <Printer className="w-3.5 h-3.5" /> Print Invoice
                  </button>
                </div>
              )}
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}
