'use client';

import { useEffect, useId, useRef } from 'react';
import {
  EscapeLayer,
  ShortcutDefinition,
  useKeyboardContext,
} from '@/components/keyboard/KeyboardProvider';

/**
 * Registers page- or modal-scoped keyboard shortcuts safely using fresh handler refs.
 */
export function useRegisterShortcuts(
  shortcuts: ShortcutDefinition[],
  enabled = true
): void {
  const ownerId = useId();
  const { registerShortcuts } = useKeyboardContext();
  const latestShortcutsRef = useRef<ShortcutDefinition[]>(shortcuts);

  useEffect(() => {
    latestShortcutsRef.current = shortcuts;
  });

  const signature = shortcuts
    .map((s) => `${s.id}:${s.key}:${s.ctrlOrMeta}:${s.alt}:${s.shift}:${s.priority ?? 10}`)
    .join('|');

  useEffect(() => {
    if (!enabled || latestShortcutsRef.current.length === 0) return;

    const proxies: ShortcutDefinition[] = latestShortcutsRef.current.map((s, idx) => ({
      ...s,
      handler: (event: KeyboardEvent) => {
        const current = latestShortcutsRef.current[idx];
        if (current) {
          current.handler(event);
        }
      },
    }));

    return registerShortcuts(ownerId, proxies);
  }, [enabled, ownerId, registerShortcuts, signature]);
}

/**
 * Pushes a layered Escape handler while a dropdown, modal, or drawer is open.
 */
export function useEscapeLayer(
  active: boolean,
  handler: () => void,
  priority = 50
): void {
  const id = useId();
  const { pushEscapeLayer } = useKeyboardContext();
  const handlerRef = useRef(handler);

  useEffect(() => {
    handlerRef.current = handler;
  });

  useEffect(() => {
    if (!active) return;
    const layer: EscapeLayer = {
      id,
      priority,
      handler: () => handlerRef.current(),
    };
    return pushEscapeLayer(layer);
  }, [active, id, priority, pushEscapeLayer]);
}
