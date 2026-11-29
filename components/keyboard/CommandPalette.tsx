'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  LayoutDashboard,
  FileText,
  Package,
  Users,
  History,
  Settings,
  Sparkles,
  Keyboard,
  Plus,
  CornerDownLeft,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Customer, Product } from '@/types';
import { formatShortcutLabel, useKeyboardContext } from './KeyboardProvider';

interface PaletteItem {
  id: string;
  section: 'Quick Actions' | 'Navigation' | 'Customers' | 'Products' | 'Current Page';
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

export function CommandPalette() {
  const router = useRouter();
  const {
    isCommandPaletteOpen,
    closeCommandPalette,
    openAiDrawer,
    openShortcutsHelp,
    activeShortcuts,
  } = useKeyboardContext();

  const [query, setQuery] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(0);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loadingEntities, setLoadingEntities] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!isCommandPaletteOpen) return;
    const focusTimer = setTimeout(() => {
      setQuery('');
      setHighlightIndex(0);
      inputRef.current?.focus();
    }, 0);

    let active = true;
    const fetchTimer = setTimeout(() => {
      setLoadingEntities(true);
      Promise.all([
        fetch('/api/customers', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])),
        fetch('/api/products', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : [])),
      ])
        .then(([custData, prodData]) => {
          if (!active) return;
          if (Array.isArray(custData)) setCustomers(custData as Customer[]);
          if (Array.isArray(prodData)) setProducts(prodData as Product[]);
        })
        .catch(() => {})
        .finally(() => {
          if (active) setLoadingEntities(false);
        });
    }, 0);

    return () => {
      active = false;
      clearTimeout(focusTimer);
      clearTimeout(fetchTimer);
    };
  }, [isCommandPaletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();

    const actions: PaletteItem[] = [
      {
        id: 'action-new-invoice',
        section: 'Quick Actions',
        title: 'Create New Invoice',
        subtitle: 'Open a blank GST or normal bill',
        shortcut: 'Alt + N',
        icon: <Plus className="w-4 h-4 text-emerald-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/invoice');
        },
      },
      {
        id: 'action-ai-assistant',
        section: 'Quick Actions',
        title: 'Open AI Billing Assistant',
        subtitle: 'Chat to create invoices, check balances, or update rates',
        shortcut: 'Alt + A',
        icon: <Sparkles className="w-4 h-4 text-purple-600" />,
        onSelect: () => {
          closeCommandPalette();
          openAiDrawer(q.length > 2 ? query.trim() : undefined);
        },
      },
      {
        id: 'action-ai-sales',
        section: 'Quick Actions',
        title: "Ask AI: Show today's sales summary",
        subtitle: 'Live revenue & pending receivables check',
        icon: <Sparkles className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          openAiDrawer("Show today's sales summary and top pending payments.");
        },
      },
      {
        id: 'action-shortcuts',
        section: 'Quick Actions',
        title: 'View Keyboard Shortcuts',
        subtitle: 'Show all available hotkeys for this screen',
        shortcut: 'Ctrl + /',
        icon: <Keyboard className="w-4 h-4 text-gray-600" />,
        onSelect: () => {
          closeCommandPalette();
          openShortcutsHelp();
        },
      },
    ];

    const pageActions: PaletteItem[] = activeShortcuts
      .filter((s) => s.category !== 'Modal')
      .map((s) => ({
        id: `page-${s.id}`,
        section: 'Current Page' as const,
        title: s.description,
        shortcut: formatShortcutLabel(s),
        icon: <CornerDownLeft className="w-4 h-4 text-amber-600" />,
        onSelect: () => {
          closeCommandPalette();
          s.handler(new KeyboardEvent('keydown', { key: s.key }));
        },
      }));

    const nav: PaletteItem[] = [
      {
        id: 'nav-dashboard',
        section: 'Navigation',
        title: 'Dashboard',
        subtitle: 'Revenue overview, recent bills & top customers',
        shortcut: 'Alt + 1',
        icon: <LayoutDashboard className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/dashboard');
        },
      },
      {
        id: 'nav-invoice',
        section: 'Navigation',
        title: 'New Invoice',
        subtitle: 'Create GST or Normal invoices',
        shortcut: 'Alt + 2',
        icon: <FileText className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/invoice');
        },
      },
      {
        id: 'nav-products',
        section: 'Navigation',
        title: 'Products & Rates',
        subtitle: 'Manage rates, MRP, HSN, units & stock',
        shortcut: 'Alt + 3',
        icon: <Package className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/products');
        },
      },
      {
        id: 'nav-customers',
        section: 'Navigation',
        title: 'Customers',
        subtitle: 'View customer balances & ledgers',
        shortcut: 'Alt + 4',
        icon: <Users className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/customers');
        },
      },
      {
        id: 'nav-history',
        section: 'Navigation',
        title: 'Invoice History & Reports',
        subtitle: 'Search past bills, record payments & export GSTR-1',
        shortcut: 'Alt + 5',
        icon: <History className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/history');
        },
      },
      {
        id: 'nav-settings',
        section: 'Navigation',
        title: 'Business & Category Settings',
        subtitle: 'Businesses, GSTIN, UPI & categories',
        shortcut: 'Alt + 6',
        icon: <Settings className="w-4 h-4 text-indigo-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push('/settings');
        },
      },
    ];

    const matchingCustomers: PaletteItem[] = customers
      .filter(
        (c) =>
          !q ||
          c.name.toLowerCase().includes(q) ||
          (c.phone && c.phone.toLowerCase().includes(q)) ||
          (c.gstin && c.gstin.toLowerCase().includes(q))
      )
      .slice(0, q ? 8 : 4)
      .map((c) => {
        const custStats = c as Customer & { total_outstanding?: number };
        const outstanding = Number(custStats.total_outstanding || 0);
        return {
          id: `cust-${c.id}`,
          section: 'Customers',
          title: c.name,
          subtitle: [
            c.phone || null,
            outstanding > 0 ? `Due ₹${outstanding.toFixed(0)}` : 'Settled',
          ]
            .filter(Boolean)
            .join(' • '),
          icon: <Users className="w-4 h-4 text-blue-600" />,
          onSelect: () => {
            closeCommandPalette();
            router.push(`/customers/${c.id}`);
          },
        };
      });

    const matchingProducts: PaletteItem[] = products
      .filter(
        (p) =>
          !q ||
          p.name.toLowerCase().includes(q) ||
          (p.hsn && p.hsn.toLowerCase().includes(q))
      )
      .slice(0, q ? 8 : 4)
      .map((p) => ({
        id: `prod-${p.id}`,
        section: 'Products',
        title: p.name,
        subtitle: `₹${Number(p.rate || 0).toFixed(2)}${p.unit ? ` / ${p.unit}` : ''}${
          p.stock_qty != null ? ` • Stock: ${p.stock_qty}` : ''
        }`,
        icon: <Package className="w-4 h-4 text-amber-600" />,
        onSelect: () => {
          closeCommandPalette();
          router.push(`/products?q=${encodeURIComponent(p.name)}`);
        },
      }));

    const basePool = [...actions, ...pageActions, ...nav];
    const filteredBase = q
      ? basePool.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            (item.subtitle && item.subtitle.toLowerCase().includes(q))
        )
      : basePool;

    const combined = [...filteredBase, ...matchingCustomers, ...matchingProducts];

    // If user typed a natural-language query, keep an explicit AI fallback at top/bottom
    if (q.length >= 2) {
      combined.push({
        id: 'ai-ask-query',
        section: 'Quick Actions',
        title: `Ask AI Assistant: "${query.trim()}"`,
        subtitle: 'Execute or look up directly via AI Billing Assistant',
        shortcut: 'Alt + A',
        icon: <Sparkles className="w-4 h-4 text-purple-600" />,
        onSelect: () => {
          closeCommandPalette();
          openAiDrawer(query.trim());
        },
      });
    }

    return combined;
  }, [
    activeShortcuts,
    closeCommandPalette,
    customers,
    openAiDrawer,
    openShortcutsHelp,
    products,
    query,
    router,
  ]);

  const safeIndex = items.length === 0 ? 0 : Math.min(highlightIndex, items.length - 1);

  useEffect(() => {
    itemRefs.current[safeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [safeIndex]);

  if (!isCommandPaletteOpen) return null;

  const groupedSections = ['Quick Actions', 'Current Page', 'Navigation', 'Customers', 'Products'] as const;
  let globalIdx = -1;

  return (
    <div
      className="fixed inset-0 z-[260] flex items-start justify-center pt-[10vh] px-4 no-print"
      role="dialog"
      aria-modal="true"
      aria-label="Global Command Palette"
    >
      <div
        className="absolute inset-0 bg-gray-900/55 backdrop-blur-xs"
        onClick={closeCommandPalette}
      />
      <div className="relative bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-2xl overflow-hidden animate-fade-in">
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-gray-200">
          <Search className="w-5 h-5 text-gray-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlightIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightIndex((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightIndex((i) =>
                  items.length ? (i - 1 + items.length) % items.length : 0
                );
              } else if (e.key === 'Home') {
                e.preventDefault();
                setHighlightIndex(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                setHighlightIndex(Math.max(0, items.length - 1));
              } else if (e.key === 'Enter' && items[safeIndex]) {
                e.preventDefault();
                items[safeIndex].onSelect();
              }
            }}
            placeholder="Search commands, pages, customers, products, or ask AI..."
            className="flex-1 text-base text-gray-900 outline-none border-none bg-transparent placeholder-gray-400"
          />
          <kbd className="hidden sm:inline-block px-2 py-0.5 text-xs font-semibold text-gray-500 bg-gray-100 border border-gray-200 rounded">
            ESC
          </kbd>
        </div>

        <div className="max-h-[60vh] overflow-y-auto py-2">
          {items.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-gray-500">
              {loadingEntities ? 'Searching workspace...' : 'No matching commands found'}
            </div>
          ) : (
            groupedSections.map((sectionName) => {
              const sectionItems = items.filter((i) => i.section === sectionName);
              if (sectionItems.length === 0) return null;
              return (
                <div key={sectionName} className="mb-2">
                  <div className="px-4 py-1.5 text-[11px] font-bold uppercase tracking-wider text-gray-400">
                    {sectionName}
                  </div>
                  {sectionItems.map((item) => {
                    globalIdx += 1;
                    const idx = globalIdx;
                    const isActive = idx === safeIndex;
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          itemRefs.current[idx] = el;
                        }}
                        onClick={() => item.onSelect()}
                        onMouseEnter={() => setHighlightIndex(idx)}
                        className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left transition ${
                          isActive ? 'bg-indigo-50 text-indigo-950' : 'hover:bg-gray-50 text-gray-800'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="shrink-0">{item.icon}</span>
                          <div className="min-w-0">
                            <div className="text-sm font-semibold truncate">{item.title}</div>
                            {item.subtitle && (
                              <div className="text-xs text-gray-500 truncate">{item.subtitle}</div>
                            )}
                          </div>
                        </div>
                        {item.shortcut && (
                          <kbd className="shrink-0 px-2 py-0.5 text-[11px] font-semibold text-gray-500 bg-white border border-gray-200 rounded shadow-2xs">
                            {item.shortcut}
                          </kbd>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-200 flex items-center justify-between text-xs text-gray-500">
          <div className="flex items-center gap-3">
            <span>↑↓ Navigate</span>
            <span>↵ Select</span>
            <span>Esc Close</span>
          </div>
          <span>Ctrl + / for all shortcuts</span>
        </div>
      </div>
    </div>
  );
}
