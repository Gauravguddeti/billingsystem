'use client';

import React from 'react';
import { Keyboard, X } from 'lucide-react';
import { formatShortcutLabel, useKeyboardContext } from './KeyboardProvider';

const GLOBAL_ROWS = [
  { keys: 'Ctrl + K', desc: 'Open Global Command Palette (search pages, customers, products)' },
  { keys: 'Ctrl + /', desc: 'Open or close this Keyboard Shortcuts guide' },
  { keys: 'Alt + A', desc: 'Toggle AI Billing Assistant drawer' },
  { keys: 'Alt + N', desc: 'Create New Invoice (or New record on Products / Customers)' },
  { keys: 'Alt + 1 .. 6', desc: 'Switch tabs (Dashboard, Invoice, Products, Customers, History, Settings)' },
  { keys: 'Ctrl + S / Ctrl + Enter', desc: 'Save current invoice, form, or modal' },
  { keys: 'Escape', desc: 'Close active dropdown, modal, or drawer safely without losing work' },
];

const INVOICE_TIPS = [
  { keys: '↑ / ↓ + Enter', desc: 'Select highlighted customer or product from autocomplete' },
  { keys: 'Enter in Item / Qty / Rate', desc: 'Advance cleanly to the next field in the row' },
  { keys: 'Enter in Rate / Disc (last row)', desc: 'Automatically append a new row and focus Item Name' },
  { keys: 'Ctrl + Enter', desc: 'Save / Update invoice when Customer & items are ready' },
];

export function ShortcutsHelpModal() {
  const { isShortcutsHelpOpen, closeShortcutsHelp, activeShortcuts } = useKeyboardContext();

  if (!isShortcutsHelpOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[265] flex items-center justify-center p-4 no-print"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
    >
      <div
        className="absolute inset-0 bg-gray-900/55 backdrop-blur-xs"
        onClick={closeShortcutsHelp}
      />
      <div className="relative bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden animate-fade-in">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <div className="flex items-center gap-2.5">
            <Keyboard className="w-5 h-5 text-indigo-600" />
            <h2 className="text-lg font-bold text-gray-900">Keyboard Shortcuts</h2>
          </div>
          <button
            onClick={closeShortcutsHelp}
            className="p-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition"
            aria-label="Close shortcuts guide"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 mb-3">
              Global Shortcuts
            </h3>
            <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden">
              {GLOBAL_ROWS.map((row) => (
                <div
                  key={row.keys}
                  className="flex items-center justify-between gap-4 px-4 py-2.5 bg-white text-sm"
                >
                  <span className="text-gray-700">{row.desc}</span>
                  <kbd className="shrink-0 px-2.5 py-1 text-xs font-semibold text-gray-700 bg-gray-100 border border-gray-200 rounded">
                    {row.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>

          {activeShortcuts.length > 0 && (
            <div>
              <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 mb-3">
                Current Screen Shortcuts
              </h3>
              <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden">
                {activeShortcuts.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-4 px-4 py-2.5 bg-white text-sm"
                  >
                    <span className="text-gray-700">{s.description}</span>
                    <kbd className="shrink-0 px-2.5 py-1 text-xs font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 rounded">
                      {formatShortcutLabel(s)}
                    </kbd>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-400 mb-3">
              Fast Invoice Entry
            </h3>
            <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden">
              {INVOICE_TIPS.map((row) => (
                <div
                  key={row.keys}
                  className="flex items-center justify-between gap-4 px-4 py-2.5 bg-white text-sm"
                >
                  <span className="text-gray-700">{row.desc}</span>
                  <kbd className="shrink-0 px-2.5 py-1 text-xs font-semibold text-gray-700 bg-gray-100 border border-gray-200 rounded">
                    {row.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
