'use client';

/**
 * @billing-version 2.0
 * Central keyboard-first shortcut context, command palette state,
 * AI assistant drawer state, and layered Escape stack.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';

export interface ShortcutDefinition {
  id: string;
  key: string; // normalized key e.g. 'k', '/', 's', 'enter', 'n', 'a', 'escape', '1'..'6'
  ctrlOrMeta?: boolean;
  alt?: boolean;
  shift?: boolean;
  description: string;
  category?: 'Global' | 'Invoice' | 'Navigation' | 'Page' | 'Modal';
  allowInInputs?: boolean;
  priority?: number;
  handler: (event: KeyboardEvent) => void;
}

export interface EscapeLayer {
  id: string;
  priority?: number;
  handler: () => void;
}

interface AiSeedRequest {
  prompt: string;
  nonce: number;
}

interface KeyboardContextValue {
  registerShortcuts: (ownerId: string, shortcuts: ShortcutDefinition[]) => () => void;
  pushEscapeLayer: (layer: EscapeLayer) => () => void;
  activeShortcuts: ShortcutDefinition[];
  isCommandPaletteOpen: boolean;
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;
  isShortcutsHelpOpen: boolean;
  openShortcutsHelp: () => void;
  closeShortcutsHelp: () => void;
  toggleShortcutsHelp: () => void;
  isAiDrawerOpen: boolean;
  openAiDrawer: (initialPrompt?: string) => void;
  closeAiDrawer: () => void;
  toggleAiDrawer: () => void;
  pendingAiSeed: AiSeedRequest | null;
  consumePendingAiSeed: () => void;
}

const KeyboardContext = createContext<KeyboardContextValue | null>(null);

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function matchesShortcut(e: KeyboardEvent, s: ShortcutDefinition): boolean {
  const key = e.key.toLowerCase();
  if (key !== s.key.toLowerCase()) return false;

  const hasCtrlOrMeta = e.ctrlKey || e.metaKey;
  if (Boolean(s.ctrlOrMeta) !== hasCtrlOrMeta) return false;
  if (Boolean(s.alt) !== e.altKey) return false;
  if (Boolean(s.shift) !== e.shiftKey) return false;
  return true;
}

export function formatShortcutLabel(s: Pick<ShortcutDefinition, 'key' | 'ctrlOrMeta' | 'alt' | 'shift'>): string {
  const parts: string[] = [];
  if (s.ctrlOrMeta) parts.push('Ctrl');
  if (s.alt) parts.push('Alt');
  if (s.shift) parts.push('Shift');
  const displayKey =
    s.key === '/'
      ? '/'
      : s.key === 'enter'
        ? 'Enter'
        : s.key === 'escape'
          ? 'Esc'
          : s.key.length === 1
            ? s.key.toUpperCase()
            : s.key;
  parts.push(displayKey);
  return parts.join(' + ');
}

export function KeyboardProvider({
  children,
  enabled = true,
}: {
  children: React.ReactNode;
  enabled?: boolean;
}) {
  const router = useRouter();
  const registryRef = useRef<Map<string, ShortcutDefinition[]>>(new Map());
  const escapeStackRef = useRef<EscapeLayer[]>([]);

  const [activeShortcuts, setActiveShortcuts] = useState<ShortcutDefinition[]>([]);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [isShortcutsHelpOpen, setIsShortcutsHelpOpen] = useState(false);
  const [isAiDrawerOpen, setIsAiDrawerOpen] = useState(false);
  const [pendingAiSeed, setPendingAiSeed] = useState<AiSeedRequest | null>(null);

  const syncShortcutSnapshot = useCallback(() => {
    const merged: ShortcutDefinition[] = [];
    registryRef.current.forEach((list) => {
      merged.push(...list);
    });
    setActiveShortcuts(merged);
  }, []);

  const registerShortcuts = useCallback(
    (ownerId: string, shortcuts: ShortcutDefinition[]) => {
      registryRef.current.set(ownerId, shortcuts);
      syncShortcutSnapshot();
      return () => {
        registryRef.current.delete(ownerId);
        syncShortcutSnapshot();
      };
    },
    [syncShortcutSnapshot]
  );

  const pushEscapeLayer = useCallback((layer: EscapeLayer) => {
    escapeStackRef.current = [
      ...escapeStackRef.current.filter((l) => l.id !== layer.id),
      layer,
    ];
    return () => {
      escapeStackRef.current = escapeStackRef.current.filter((l) => l.id !== layer.id);
    };
  }, []);

  const openCommandPalette = useCallback(() => {
    setIsShortcutsHelpOpen(false);
    setIsCommandPaletteOpen(true);
  }, []);
  const closeCommandPalette = useCallback(() => setIsCommandPaletteOpen(false), []);
  const toggleCommandPalette = useCallback(() => {
    setIsShortcutsHelpOpen(false);
    setIsCommandPaletteOpen((v) => !v);
  }, []);

  const openShortcutsHelp = useCallback(() => {
    setIsCommandPaletteOpen(false);
    setIsShortcutsHelpOpen(true);
  }, []);
  const closeShortcutsHelp = useCallback(() => setIsShortcutsHelpOpen(false), []);
  const toggleShortcutsHelp = useCallback(() => {
    setIsCommandPaletteOpen(false);
    setIsShortcutsHelpOpen((v) => !v);
  }, []);

  const openAiDrawer = useCallback((initialPrompt?: string) => {
    setIsCommandPaletteOpen(false);
    setIsShortcutsHelpOpen(false);
    setIsAiDrawerOpen(true);
    if (initialPrompt && initialPrompt.trim()) {
      setPendingAiSeed({ prompt: initialPrompt.trim(), nonce: Date.now() });
    }
  }, []);
  const closeAiDrawer = useCallback(() => setIsAiDrawerOpen(false), []);
  const toggleAiDrawer = useCallback(() => {
    setIsCommandPaletteOpen(false);
    setIsShortcutsHelpOpen(false);
    setIsAiDrawerOpen((v) => !v);
  }, []);

  const consumePendingAiSeed = useCallback(() => setPendingAiSeed(null), []);

  // Register global Escape layers cleanly (highest priority overlays win)
  useEffect(() => {
    if (!isShortcutsHelpOpen) return;
    return pushEscapeLayer({
      id: 'global-shortcuts-help',
      priority: 95,
      handler: () => setIsShortcutsHelpOpen(false),
    });
  }, [isShortcutsHelpOpen, pushEscapeLayer]);

  useEffect(() => {
    if (!isCommandPaletteOpen) return;
    return pushEscapeLayer({
      id: 'global-command-palette',
      priority: 100,
      handler: () => setIsCommandPaletteOpen(false),
    });
  }, [isCommandPaletteOpen, pushEscapeLayer]);

  useEffect(() => {
    if (!isAiDrawerOpen) return;
    return pushEscapeLayer({
      id: 'global-ai-drawer',
      priority: 80,
      handler: () => setIsAiDrawerOpen(false),
    });
  }, [isAiDrawerOpen, pushEscapeLayer]);

  // Global keyboard listener with context guards and conflict prevention
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;

      const editable = isEditableTarget(e.target);

      // 1. Escape pops only the highest-priority open overlay/modal/dropdown
      if (e.key === 'Escape') {
        const layers = [...escapeStackRef.current].sort(
          (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
        );
        if (layers.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          layers[0].handler();
          return;
        }
      }

      // 2. Built-in global shortcuts (avoid conflicting with browser Ctrl+N/T/W/R)
      const ctrlOrMeta = e.ctrlKey || e.metaKey;
      const lowerKey = e.key.toLowerCase();

      if (ctrlOrMeta && !e.altKey && !e.shiftKey && lowerKey === 'k') {
        e.preventDefault();
        toggleCommandPalette();
        return;
      }

      if ((ctrlOrMeta && !e.altKey && lowerKey === '/') || (!editable && !ctrlOrMeta && !e.altKey && e.key === '?')) {
        e.preventDefault();
        toggleShortcutsHelp();
        return;
      }

      if (e.altKey && !ctrlOrMeta && !e.shiftKey && lowerKey === 'a') {
        e.preventDefault();
        toggleAiDrawer();
        return;
      }

      // Quick navigation Alt+1..6 (only when command palette isn't trapping numbers)
      if (e.altKey && !ctrlOrMeta && !e.shiftKey) {
        const navMap: Record<string, string> = {
          '1': '/dashboard',
          '2': '/invoice',
          '3': '/products',
          '4': '/customers',
          '5': '/history',
          '6': '/settings',
        };
        if (navMap[e.key]) {
          e.preventDefault();
          setIsCommandPaletteOpen(false);
          setIsShortcutsHelpOpen(false);
          router.push(navMap[e.key]);
          return;
        }
      }

      // 3. Dispatch registered page/modal shortcuts by descending priority
      const candidates: ShortcutDefinition[] = [];
      registryRef.current.forEach((list) => {
        for (const item of list) {
          if (matchesShortcut(e, item)) {
            if (editable && !item.allowInInputs) continue;
            candidates.push(item);
          }
        }
      });

      if (candidates.length > 0) {
        candidates.sort((a, b) => (b.priority ?? 10) - (a.priority ?? 10));
        e.preventDefault();
        candidates[0].handler(e);
        return;
      }

      // 4. Default Alt+N fallback when page didn't override Alt+N
      if (e.altKey && !ctrlOrMeta && !e.shiftKey && lowerKey === 'n') {
        e.preventDefault();
        router.push('/invoice');
      }
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [enabled, router, toggleAiDrawer, toggleCommandPalette, toggleShortcutsHelp]);

  const value = useMemo<KeyboardContextValue>(
    () => ({
      registerShortcuts,
      pushEscapeLayer,
      activeShortcuts,
      isCommandPaletteOpen,
      openCommandPalette,
      closeCommandPalette,
      toggleCommandPalette,
      isShortcutsHelpOpen,
      openShortcutsHelp,
      closeShortcutsHelp,
      toggleShortcutsHelp,
      isAiDrawerOpen,
      openAiDrawer,
      closeAiDrawer,
      toggleAiDrawer,
      pendingAiSeed,
      consumePendingAiSeed,
    }),
    [
      registerShortcuts,
      pushEscapeLayer,
      activeShortcuts,
      isCommandPaletteOpen,
      openCommandPalette,
      closeCommandPalette,
      toggleCommandPalette,
      isShortcutsHelpOpen,
      openShortcutsHelp,
      closeShortcutsHelp,
      toggleShortcutsHelp,
      isAiDrawerOpen,
      openAiDrawer,
      closeAiDrawer,
      toggleAiDrawer,
      pendingAiSeed,
      consumePendingAiSeed,
    ]
  );

  return <KeyboardContext.Provider value={value}>{children}</KeyboardContext.Provider>;
}

export function useKeyboardContext(): KeyboardContextValue {
  const ctx = useContext(KeyboardContext);
  if (!ctx) {
    throw new Error('useKeyboardContext must be used inside KeyboardProvider');
  }
  return ctx;
}
