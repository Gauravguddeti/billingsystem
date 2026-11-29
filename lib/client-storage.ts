export const LEGACY_DRAFT_KEY = 'invoiceDraft';
export const DRAFT_KEY_PREFIX = 'invoiceDraft:';
export const ACTIVE_USER_KEY = 'gst-billing-active-uid';
export const SYNC_PING_KEY = 'gst-billing-sync-ping';

/**
 * Returns the browser localStorage draft key scoped strictly to the active user ID.
 */
export function getDraftStorageKey(userId?: string | null): string | null {
  return userId ? `${DRAFT_KEY_PREFIX}${userId}` : null;
}

/**
 * Clears all billing drafts, duplicated invoice buffers, and sync markers
 * so sensitive customer/invoice data never leaks to a subsequent user on a shared device.
 */
export function clearAllClientBillingStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(LEGACY_DRAFT_KEY);
    localStorage.removeItem(ACTIVE_USER_KEY);
    localStorage.removeItem(SYNC_PING_KEY);
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(DRAFT_KEY_PREFIX)) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore storage access errors
  }
  try {
    sessionStorage.removeItem('duplicateInvoice');
    sessionStorage.removeItem('creditNoteSource');
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Ensures browser storage matches the currently authenticated user.
 * If another user was previously active on this browser without signing out,
 * clears all prior user drafts/buffers before updating the active user marker.
 */
export function syncActiveBrowserUser(userId: string): void {
  if (typeof window === 'undefined' || !userId) return;
  try {
    const prevUserId = localStorage.getItem(ACTIVE_USER_KEY);
    if (prevUserId && prevUserId !== userId) {
      clearAllClientBillingStorage();
    } else {
      // Remove legacy un-scoped key to prevent shared-device leakage
      localStorage.removeItem(LEGACY_DRAFT_KEY);
    }
    localStorage.setItem(ACTIVE_USER_KEY, userId);
  } catch {
    // Ignore storage access errors
  }
}
