'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Sparkles,
  X,
  Send,
  Plus,
  History,
  Trash2,
  Loader2,
  Bot,
  Brain,
} from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useKeyboardContext } from '@/components/keyboard/KeyboardProvider';
import { notifyDataChanged, SyncTopic } from '@/lib/realtime-sync';
import { createEmptyAiDraft, applyMemoriesToDraft } from '@/lib/ai/draft-utils';
import {
  AiConversationSummary,
  AiInvoiceDraft,
  AiMessageRecord,
  AiUiBlock,
  AiUserMemory,
} from '@/lib/ai/types';
import { AiDraftInvoiceCard } from './AiDraftInvoiceCard';
import { AiMessageBlocks } from './AiMessageBlocks';

const ROUTE_PROMPTS: Record<string, string[]> = {
  '/invoice': [
    'Make an invoice for ',
    'Which customers have pending payments?',
    'Check rate and stock of a product',
  ],
  '/products': [
    'Change product rate for ',
    'Which products have low stock?',
    'Show top selling products this month',
  ],
  '/customers': [
    'How much does a customer owe us?',
    'List customers with highest pending balances',
    'Create an invoice for a customer',
  ],
  '/history': [
    'Show today sales summary',
    'Find unpaid invoices',
    'Mark an invoice as paid',
  ],
};

const DEFAULT_PROMPTS = [
  'Create a new invoice for a customer',
  'What is the current rate of a product?',
  'Which customers have the highest outstanding payments?',
  "Show today's sales summary",
];

function renderFormattedText(text: string): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, lIdx) => {
    const parts = line.split(/(\*\*[^*]+\*\*)/g);
    return (
      <div key={lIdx} className={line.trim() === '' ? 'h-2' : 'leading-relaxed'}>
        {parts.map((part, pIdx) =>
          part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
            <strong key={pIdx} className="font-semibold">
              {part.slice(2, -2)}
            </strong>
          ) : (
            <React.Fragment key={pIdx}>{part}</React.Fragment>
          )
        )}
      </div>
    );
  });
}

export function AiAssistantDrawer() {
  const pathname = usePathname() || '/';
  const {
    isAiDrawerOpen,
    openAiDrawer,
    closeAiDrawer,
    pendingAiSeed,
    consumePendingAiSeed,
  } = useKeyboardContext();

  const [conversations, setConversations] = useState<AiConversationSummary[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>('');
  const [messages, setMessages] = useState<AiMessageRecord[]>([]);
  const [draft, setDraft] = useState<AiInvoiceDraft>(() => createEmptyAiDraft());
  const [actionStatuses, setActionStatuses] = useState<Record<string, string>>({});
  const [showHistoryMenu, setShowHistoryMenu] = useState(false);
  const [memories, setMemories] = useState<AiUserMemory[]>([]);
  const [showMemoryMenu, setShowMemoryMenu] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [deletingMemoryId, setDeletingMemoryId] = useState<string | null>(null);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [toolStatus, setToolStatus] = useState('');
  const [loadingConv, setLoadingConv] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const loadConversationsList = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/conversations', { cache: 'no-store' });
      if (!res.ok) return [];
      const data = (await res.json()) as AiConversationSummary[];
      if (Array.isArray(data)) {
        setConversations(data);
        return data;
      }
    } catch {
      // Ignore transient error
    }
    return [];
  }, []);

  const loadMemories = useCallback(async () => {
    try {
      const res = await fetch('/api/ai/memories', { cache: 'no-store' });
      if (!res.ok) return [];
      const data = (await res.json()) as AiUserMemory[];
      if (Array.isArray(data)) {
        setMemories(data);
        return data;
      }
    } catch {
      // Ignore transient error
    }
    return [];
  }, []);

  const openConversation = useCallback(async (convId: string) => {
    setLoadingConv(true);
    setShowHistoryMenu(false);
    setShowMemoryMenu(false);
    try {
      const res = await fetch(`/api/ai/conversations/${convId}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as {
        conversation: AiConversationSummary;
        messages: AiMessageRecord[];
        actionStatuses: Record<string, string>;
      };
      setActiveConvId(data.conversation.id);
      setDraft(data.conversation.draft_json || createEmptyAiDraft());
      setMessages(Array.isArray(data.messages) ? data.messages : []);
      setActionStatuses(data.actionStatuses || {});
    } finally {
      setLoadingConv(false);
    }
  }, []);

  const startNewChat = useCallback(() => {
    abortRef.current?.abort();
    setActiveConvId('');
    setMessages([]);
    setDraft(applyMemoriesToDraft(createEmptyAiDraft(), memories));
    setActionStatuses({});
    setStreamText('');
    setToolStatus('');
    setShowHistoryMenu(false);
    setShowMemoryMenu(false);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [memories]);

  const sendMessage = useCallback(
    async (textToSend: string, explicitConvId?: string) => {
      const trimmed = textToSend.trim();
      if (!trimmed || streaming) return;

      const convIdToUse = explicitConvId ?? activeConvId;
      const tempUserMsg: AiMessageRecord = {
        id: `temp-user-${Date.now()}`,
        conversation_id: convIdToUse || 'pending',
        role: 'user',
        content: trimmed,
        created_at: new Date().toISOString(),
      };

      setMessages((prev) => [...prev, tempUserMsg]);
      setInput('');
      setStreaming(true);
      setStreamText('');
      setToolStatus('Thinking...');

      const controller = new AbortController();
      abortRef.current = controller;

      let resolvedConvId = convIdToUse;
      let accumulatedText = '';
      let receivedBlocks: AiUiBlock[] = [];

      try {
        const res = await fetch('/api/ai/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            conversation_id: convIdToUse || null,
            message: trimmed,
            active_route: pathname,
          }),
        });

        if (!res.ok || !res.body) {
          const errData = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errData.error || 'Assistant request failed');
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.trim()) continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (ev.type === 'meta' && typeof ev.conversation_id === 'string') {
              resolvedConvId = ev.conversation_id;
              setActiveConvId(ev.conversation_id);
            } else if (ev.type === 'tool_status' && typeof ev.label === 'string') {
              setToolStatus(ev.label);
            } else if (ev.type === 'draft' && ev.draft) {
              setDraft(ev.draft as AiInvoiceDraft);
            } else if (ev.type === 'delta' && typeof ev.text === 'string') {
              setToolStatus('');
              accumulatedText += ev.text;
              setStreamText(accumulatedText);
            } else if (ev.type === 'ui_blocks' && Array.isArray(ev.blocks)) {
              receivedBlocks = ev.blocks as AiUiBlock[];
            } else if (ev.type === 'done') {
              const doneMsgId =
                typeof ev.message_id === 'string' ? ev.message_id : `ai-${Date.now()}`;
              const finalContent =
                typeof ev.content === 'string' ? ev.content : accumulatedText;
              const finalBlocks = Array.isArray(ev.ui_blocks)
                ? (ev.ui_blocks as AiUiBlock[])
                : receivedBlocks;

              if (ev.draft) setDraft(ev.draft as AiInvoiceDraft);
              if (typeof ev.conversation_id === 'string') {
                resolvedConvId = ev.conversation_id;
                setActiveConvId(ev.conversation_id);
              }

              setMessages((prev) => [
                ...prev,
                {
                  id: doneMsgId,
                  conversation_id: resolvedConvId,
                  role: 'assistant',
                  content: finalContent,
                  ui_payload: finalBlocks,
                  created_at: new Date().toISOString(),
                },
              ]);
              setStreamText('');
              setToolStatus('');

              const syncList = Array.isArray(ev.sync_topics)
                ? (ev.sync_topics as SyncTopic[])
                : [];
              if (syncList.length > 0) {
                if (syncList.includes('ai_memories')) {
                  void loadMemories();
                }
                notifyDataChanged(syncList);
              }
            } else if (ev.type === 'error') {
              throw new Error(typeof ev.error === 'string' ? ev.error : 'AI request error');
            }
          }
        }

        void loadConversationsList();
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        const errMsg = err instanceof Error ? err.message : 'Something went wrong';
        setMessages((prev) => [
          ...prev,
          {
            id: `err-${Date.now()}`,
            conversation_id: resolvedConvId || 'err',
            role: 'assistant',
            content: `Error: ${errMsg}`,
            created_at: new Date().toISOString(),
          },
        ]);
      } finally {
        setStreaming(false);
        setStreamText('');
        setToolStatus('');
        abortRef.current = null;
      }
    },
    [activeConvId, loadConversationsList, loadMemories, pathname, streaming]
  );

  // Load conversations and auto-focus composer when drawer opens
  useEffect(() => {
    if (!isAiDrawerOpen) return;
    const focusTimer = setTimeout(() => {
      inputRef.current?.focus();
    }, 50);

    let active = true;
    const loadTimer = setTimeout(async () => {
      const [list] = await Promise.all([loadConversationsList(), loadMemories()]);
      if (!active) return;
      if (!activeConvId && !pendingAiSeed && list.length > 0 && messages.length === 0) {
        void openConversation(list[0].id);
      }
    }, 0);

    return () => {
      active = false;
      clearTimeout(focusTimer);
      clearTimeout(loadTimer);
    };
  }, [
    activeConvId,
    isAiDrawerOpen,
    loadConversationsList,
    loadMemories,
    messages.length,
    openConversation,
    pendingAiSeed,
  ]);

  // Handle seeded prompt coming from Command Palette (Ctrl+K)
  useEffect(() => {
    if (!isAiDrawerOpen || !pendingAiSeed) return;
    const prompt = pendingAiSeed.prompt;
    consumePendingAiSeed();
    const t = setTimeout(() => {
      setActiveConvId('');
      setMessages([]);
      setDraft(applyMemoriesToDraft(createEmptyAiDraft(), memories));
      void sendMessage(prompt, '');
    }, 0);
    return () => clearTimeout(t);
  }, [consumePendingAiSeed, isAiDrawerOpen, memories, pendingAiSeed, sendMessage]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamText, toolStatus]);

  const handleConfirmAction = async ({
    actionId,
    decision,
    overrideRate,
  }: {
    actionId: string;
    decision: 'confirm' | 'cancel';
    overrideRate?: number;
  }) => {
    const res = await fetch('/api/ai/actions/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action_id: actionId,
        decision,
        override_rate: overrideRate,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      status?: string;
      receipt?: Extract<AiUiBlock, { type: 'action_receipt' }>;
      updatedDraft?: AiInvoiceDraft;
    };

    if (!res.ok) {
      setMessages((prev) => [
        ...prev,
        {
          id: `confirm-err-${Date.now()}`,
          conversation_id: activeConvId,
          role: 'assistant',
          content: data.error || 'Failed to complete action',
          created_at: new Date().toISOString(),
        },
      ]);
      return;
    }

    setActionStatuses((prev) => ({
      ...prev,
      [actionId]: data.status || (decision === 'cancel' ? 'cancelled' : 'completed'),
    }));

    if (data.updatedDraft) {
      setDraft(data.updatedDraft);
    }

    if (data.receipt) {
      const receipt = data.receipt;
      setMessages((prev) => [
        ...prev,
        {
          id: `receipt-${Date.now()}`,
          conversation_id: activeConvId,
          role: 'assistant',
          content: `Confirmed: ${receipt.title}`,
          ui_payload: [receipt],
          created_at: new Date().toISOString(),
        },
      ]);
      if (receipt.sync_topics.length > 0) {
        notifyDataChanged(receipt.sync_topics as SyncTopic[]);
      }
    } else if (decision === 'cancel') {
      setMessages((prev) => [
        ...prev,
        {
          id: `cancel-${Date.now()}`,
          conversation_id: activeConvId,
          role: 'assistant',
          content: 'Action cancelled — no changes were saved.',
          created_at: new Date().toISOString(),
        },
      ]);
    }
  };

  const handleDirectSaveDraft = async () => {
    if (!activeConvId || savingDraft || streaming) return;
    setSavingDraft(true);
    try {
      const res = await fetch(`/api/ai/conversations/${activeConvId}/save-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ draft }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        alreadyExecuted?: boolean;
        error?: string;
        receipt?: Extract<AiUiBlock, { type: 'action_receipt' }>;
        updatedDraft?: AiInvoiceDraft;
        resolvedActionIds?: string[];
      };

      if (!res.ok) {
        setMessages((prev) => [
          ...prev,
          {
            id: `save-err-${Date.now()}`,
            conversation_id: activeConvId,
            role: 'assistant',
            content: data.error || 'Could not save invoice draft',
            created_at: new Date().toISOString(),
          },
        ]);
        return;
      }

      if (data.updatedDraft) {
        setDraft(data.updatedDraft);
      }

      if (Array.isArray(data.resolvedActionIds) && data.resolvedActionIds.length > 0) {
        setActionStatuses((prev) => {
          const next = { ...prev };
          for (const aid of data.resolvedActionIds || []) {
            next[aid] = 'completed';
          }
          return next;
        });
      }

      if (data.receipt) {
        const receipt = data.receipt;
        if (!data.alreadyExecuted) {
          setMessages((prev) => [
            ...prev,
            {
              id: `direct-save-${Date.now()}`,
              conversation_id: activeConvId,
              role: 'assistant',
              content: `Saved invoice cleanly: ${receipt.title}`,
              ui_payload: [receipt],
              created_at: new Date().toISOString(),
            },
          ]);
        }
        if (receipt.sync_topics.length > 0) {
          notifyDataChanged(receipt.sync_topics as SyncTopic[]);
        }
      }
      void loadConversationsList();
    } finally {
      setSavingDraft(false);
    }
  };

  const handleForgetMemory = async (mem: AiUserMemory) => {
    if (deletingMemoryId) return;
    setDeletingMemoryId(mem.id);
    try {
      const res = await fetch(`/api/ai/memories/${mem.id}`, { method: 'DELETE' });
      if (res.ok) {
        const nextMemories = memories.filter((m) => m.id !== mem.id);
        setMemories(nextMemories);
        if (mem.scope === 'long_term' && mem.structured_json?.ignore_stock !== undefined && !draft.saved_invoice_id) {
          const stillIgnoreStock = nextMemories.some(
            (m) => m.scope === 'long_term' && m.structured_json?.ignore_stock === true
          );
          if (!stillIgnoreStock && draft.ignore_stock) {
            setDraft((prev) => ({ ...prev, ignore_stock: false }));
          }
        }
      }
    } finally {
      setDeletingMemoryId(null);
    }
  };

  const handleDeleteConversation = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const res = await fetch(`/api/ai/conversations/${id}`, { method: 'DELETE' });
    if (res.ok) {
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConvId === id) {
        startNewChat();
      }
    }
  };

  const suggestedPrompts = useMemo(() => {
    const baseKey = Object.keys(ROUTE_PROMPTS).find((k) => pathname.startsWith(k));
    return baseKey ? ROUTE_PROMPTS[baseKey] : DEFAULT_PROMPTS;
  }, [pathname]);

  if (!isAiDrawerOpen) {
    return (
      <button
        type="button"
        onClick={() => openAiDrawer()}
        className="no-print fixed bottom-20 md:bottom-6 right-5 z-[180] flex items-center gap-2 px-4 py-3 rounded-full text-white font-semibold text-sm shadow-xl bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 transition"
        title="Open AI Billing Assistant (Alt + A)"
      >
        <Sparkles className="w-4 h-4" />
        <span className="hidden sm:inline">AI Assistant</span>
      </button>
    );
  }

  return (
    <div
      className="no-print fixed inset-y-0 right-0 z-[240] w-full sm:w-[460px] lg:w-[500px] bg-white border-l border-gray-200 shadow-2xl flex flex-col"
      role="dialog"
      aria-label="AI Billing Assistant"
    >
      {/* Header */}
      <div className="px-4 py-3 bg-gray-900 text-white flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-purple-600 flex items-center justify-center shrink-0">
            <Bot className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold leading-tight truncate">AI Billing Assistant</div>
            <div className="text-[11px] text-gray-400">Live data &amp; actions • Alt + A</div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={startNewChat}
            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold flex items-center gap-1 transition"
            title="Start new conversation"
          >
            <Plus className="w-3.5 h-3.5" /> New
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setShowHistoryMenu(false);
                setShowMemoryMenu((v) => !v);
                void loadMemories();
              }}
              className="relative p-1.5 rounded-lg bg-white/10 hover:bg-white/20 transition"
              title="Assistant Memory (Long-term & Short-term)"
              aria-label="Assistant Memory"
            >
              <Brain className="w-4 h-4" />
              {memories.length > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[15px] h-[15px] px-0.5 rounded-full bg-indigo-500 text-white text-[9px] font-bold flex items-center justify-center">
                  {memories.length}
                </span>
              )}
            </button>
            {showMemoryMenu && (
              <div className="absolute right-0 top-full mt-1.5 w-80 bg-white text-gray-900 rounded-xl shadow-2xl border border-gray-200 py-2 max-h-96 overflow-y-auto z-50">
                <div className="px-3 pb-2 border-b border-gray-100">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-gray-500">
                    Remembered Preferences
                  </div>
                  <div className="text-[10px] text-gray-400">
                    Long-term rules persist • Short-term notes auto-expire
                  </div>
                </div>
                {memories.length === 0 ? (
                  <div className="px-3 py-5 text-xs text-gray-400 text-center">
                    No saved memories yet. Tell the assistant any rule (e.g., &ldquo;ignore stock when billing&rdquo;).
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100">
                    {memories.map((mem) => (
                      <div key={mem.id} className="px-3 py-2 flex items-start justify-between gap-2 hover:bg-gray-50">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                mem.scope === 'long_term'
                                  ? 'bg-indigo-100 text-indigo-700'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {mem.scope === 'long_term' ? 'Long-Term' : 'Short-Term'}
                            </span>
                            {mem.expires_at && (
                              <span className="text-[10px] text-gray-400">
                                Until {mem.expires_at.slice(0, 10)}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-gray-800 leading-snug">{mem.memory_value}</div>
                        </div>
                        <button
                          type="button"
                          disabled={deletingMemoryId === mem.id}
                          onClick={() => void handleForgetMemory(mem)}
                          className="p-1 text-gray-400 hover:text-red-600 rounded shrink-0"
                          title="Forget this memory"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setShowMemoryMenu(false);
                setShowHistoryMenu((v) => !v);
              }}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 transition"
              title="Conversation history"
              aria-label="Conversation history"
            >
              <History className="w-4 h-4" />
            </button>
            {showHistoryMenu && (
              <div className="absolute right-0 top-full mt-1.5 w-72 bg-white text-gray-900 rounded-xl shadow-2xl border border-gray-200 py-1.5 max-h-80 overflow-y-auto z-50">
                <div className="px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-gray-400 border-b border-gray-100">
                  Recent Conversations
                </div>
                {conversations.length === 0 ? (
                  <div className="px-3 py-4 text-xs text-gray-400 text-center">
                    No previous chats yet
                  </div>
                ) : (
                  conversations.map((conv) => (
                    <div
                      key={conv.id}
                      onClick={() => void openConversation(conv.id)}
                      className={`px-3 py-2 flex items-center justify-between gap-2 cursor-pointer hover:bg-indigo-50 transition ${
                        conv.id === activeConvId ? 'bg-indigo-50/80' : ''
                      }`}
                    >
                      <span className="text-xs font-medium truncate">{conv.title}</span>
                      <button
                        type="button"
                        onClick={(e) => void handleDeleteConversation(conv.id, e)}
                        className="p-1 text-gray-400 hover:text-red-600 rounded"
                        title="Delete conversation"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={closeAiDrawer}
            className="p-1.5 rounded-lg hover:bg-white/15 text-gray-300 hover:text-white transition"
            title="Close (Esc)"
            aria-label="Close AI assistant"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Messages Feed */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-gray-50">
        {loadingConv ? (
          <div className="flex items-center justify-center py-12 text-sm text-gray-500 gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Loading conversation...
          </div>
        ) : messages.length === 0 ? (
          <div className="space-y-4 py-4">
            <div className="rounded-xl bg-white border border-gray-200 p-4 shadow-2xs space-y-2">
              <div className="text-sm font-bold text-gray-900">
                Ask anything or create invoices conversationally
              </div>
              <p className="text-xs text-gray-600 leading-relaxed">
                I can look up live product prices, stock, customer balances, historical invoice
                rates, update prices, record payments, and prepare GST bills step by step.
              </p>
            </div>
            <div className="space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 px-1">
                Suggested Prompts
              </div>
              {suggestedPrompts.map((prompt, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    if (prompt.endsWith(' ')) {
                      setInput(prompt);
                      inputRef.current?.focus();
                    } else {
                      void sendMessage(prompt);
                    }
                  }}
                  className="w-full text-left px-3 py-2.5 rounded-xl bg-white border border-gray-200 hover:border-indigo-400 hover:bg-indigo-50/40 text-xs font-medium text-gray-800 transition flex items-center justify-between gap-2"
                >
                  <span>{prompt}</span>
                  <Sparkles className="w-3.5 h-3.5 text-purple-500 shrink-0" />
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
            >
              <div
                className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm shadow-2xs ${
                  msg.role === 'user'
                    ? 'bg-indigo-600 text-white rounded-br-sm'
                    : 'bg-white border border-gray-200 text-gray-800 rounded-bl-sm'
                }`}
              >
                {renderFormattedText(msg.content)}
              </div>
              {msg.role === 'assistant' && msg.ui_payload && msg.ui_payload.length > 0 && (
                <div className="w-full max-w-[94%]">
                  <AiMessageBlocks
                    blocks={msg.ui_payload}
                    actionStatuses={actionStatuses}
                    onSendQuickReply={(val) => void sendMessage(val)}
                    onConfirmAction={handleConfirmAction}
                    busy={streaming}
                  />
                </div>
              )}
            </div>
          ))
        )}

        {/* Live streaming state */}
        {streaming && (
          <div className="flex flex-col items-start space-y-2">
            {toolStatus && (
              <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-medium">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{toolStatus}</span>
              </div>
            )}
            {streamText && (
              <div className="max-w-[92%] rounded-2xl rounded-bl-sm px-3.5 py-2.5 text-sm bg-white border border-gray-200 text-gray-800 shadow-2xs">
                {renderFormattedText(streamText)}
              </div>
            )}
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Interactive Live Draft Invoice Card */}
      {activeConvId && (
        <AiDraftInvoiceCard
          conversationId={activeConvId}
          draft={draft}
          onDraftUpdated={(next) => setDraft(next)}
          onDirectSave={handleDirectSaveDraft}
          savingDraft={savingDraft}
          disabled={streaming}
        />
      )}

      {/* Composer */}
      <div className="p-3 bg-white border-t border-gray-200 shrink-0 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage(input);
              }
            }}
            placeholder="Type an instruction... (Enter to send, Shift+Enter newline)"
            disabled={streaming}
            className="flex-1 resize-none border border-gray-300 rounded-xl px-3 py-2 text-sm outline-none focus:border-indigo-500 disabled:opacity-60"
          />
          <button
            type="button"
            disabled={streaming || !input.trim()}
            onClick={() => void sendMessage(input)}
            className="btn-primary p-3 rounded-xl flex items-center justify-center disabled:opacity-40 shrink-0"
            title="Send (Enter)"
            aria-label="Send message"
          >
            {streaming ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Send className="w-4 h-4" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
