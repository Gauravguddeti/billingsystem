'use client';

import { useEffect, useRef } from 'react';

export type SyncTopic =
  | 'invoices'
  | 'products'
  | 'customers'
  | 'categories'
  | 'businesses'
  | 'settings'
  | 'stats'
  | 'ai_memories';

const CHANNEL_NAME = 'gst-billing-realtime-sync';
const EVENT_NAME = 'gst-billing-sync';
const STORAGE_KEY = 'gst-billing-sync-ping';

interface SyncPayload {
  topics: SyncTopic[];
  ts: number;
  nonce?: number;
}

let sharedChannel: BroadcastChannel | null = null;

function getBroadcastChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') {
    return null;
  }
  if (!sharedChannel) {
    sharedChannel = new BroadcastChannel(CHANNEL_NAME);
  }
  return sharedChannel;
}

/**
 * Broadcasts a data-change signal across all components in the current tab
 * AND across all other open browser tabs in real time.
 */
export function notifyDataChanged(topics: SyncTopic[]): void {
  if (typeof window === 'undefined' || topics.length === 0) return;

  const payload: SyncPayload = {
    topics,
    ts: Date.now(),
    nonce: Math.random(),
  };

  // 1. Same-tab listeners
  window.dispatchEvent(new CustomEvent<SyncPayload>(EVENT_NAME, { detail: payload }));

  // 2. Cross-tab BroadcastChannel
  try {
    getBroadcastChannel()?.postMessage(payload);
  } catch {
    // Ignore channel errors (e.g., restricted environments)
  }

  // 3. Cross-tab storage fallback
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota/storage errors
  }
}

/**
 * Subscribes a component to realtime sync updates for the given topics,
 * plus refreshes whenever the browser tab regains focus or visibility.
 */
export function useRealtimeSync(topics: SyncTopic[], onSync: () => void): void {
  const onSyncRef = useRef(onSync);
  const topicsKey = topics.join(',');

  useEffect(() => {
    onSyncRef.current = onSync;
  }, [onSync]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const watched = new Set(topicsKey.split(',') as SyncTopic[]);
    const matches = (incoming?: SyncTopic[]) =>
      !incoming || incoming.some((t) => watched.has(t));

    const handleCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<SyncPayload>).detail;
      if (matches(detail?.topics)) {
        onSyncRef.current();
      }
    };

    const channel = getBroadcastChannel();
    const handleBroadcast = (event: MessageEvent<SyncPayload>) => {
      if (matches(event.data?.topics)) {
        onSyncRef.current();
      }
    };
    channel?.addEventListener('message', handleBroadcast);

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as SyncPayload;
        if (matches(parsed.topics)) {
          onSyncRef.current();
        }
      } catch {
        // Ignore malformed storage values
      }
    };

    const handleFocus = () => onSyncRef.current();
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        onSyncRef.current();
      }
    };

    window.addEventListener(EVENT_NAME, handleCustomEvent);
    window.addEventListener('storage', handleStorage);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener(EVENT_NAME, handleCustomEvent);
      channel?.removeEventListener('message', handleBroadcast);
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [topicsKey]);
}
