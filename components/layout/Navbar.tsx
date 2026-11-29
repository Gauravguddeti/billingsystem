'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { Receipt, LogOut, Search, Sparkles, Keyboard } from 'lucide-react';
import { authClient } from '@/lib/auth/client';
import { clearAllClientBillingStorage, syncActiveBrowserUser } from '@/lib/client-storage';
import { useRealtimeSync } from '@/lib/realtime-sync';
import { useKeyboardContext } from '@/components/keyboard/KeyboardProvider';
import { Business } from '@/types';

interface NavUser {
  id?: string;
  name?: string | null;
  email?: string | null;
}

export function Navbar() {
  const { openCommandPalette, openAiDrawer, openShortcutsHelp } = useKeyboardContext();
  const [user, setUser] = useState<NavUser | null>(null);
  const [business, setBusiness] = useState<Business | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);

  const loadBusiness = useCallback(() => {
    fetch('/api/settings', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: Business & { error?: string }) => {
        if (d && !d.error) setBusiness(d);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    authClient.getSession().then(({ data }) => {
      if (data?.user?.id) {
        syncActiveBrowserUser(data.user.id);
      }
      setUser(data?.user ?? null);
      setIsLoaded(true);
    });
    loadBusiness();
  }, [loadBusiness]);

  useRealtimeSync(['businesses', 'settings'], loadBusiness);

  const handleSignOut = async () => {
    clearAllClientBillingStorage();
    await authClient.signOut();
    window.location.href = '/sign-in';
  };

  const displayName = business?.name || user?.name || 'My Business';
  const displayEmail = user?.email || '';

  return (
    <nav
      className="no-print"
      style={{
        background: 'var(--color-header-bg)',
        borderBottom: '1px solid rgba(255,255,255,0.08)',
        position: 'sticky',
        top: 0,
        zIndex: 100,
      }}
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="flex justify-between h-14 items-center">
          <div className="flex items-center gap-2.5">
            <div
              style={{
                background: 'var(--color-primary)',
                borderRadius: '8px',
                padding: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Receipt className="w-4 h-4 text-white" />
            </div>
            <span className="text-white font-semibold text-base tracking-tight">GST Billing</span>
          </div>

          {isLoaded && user && (
            <div className="flex items-center gap-2 sm:gap-3">
              <button
                type="button"
                onClick={openCommandPalette}
                className="hidden md:inline-flex items-center gap-2 text-xs text-gray-300 hover:text-white bg-white/5 hover:bg-white/10 border border-white/15 rounded-lg px-2.5 py-1.5 transition"
                title="Open Command Palette (Ctrl + K)"
              >
                <Search className="w-3.5 h-3.5" />
                <span>Search</span>
                <kbd className="px-1.5 py-0.2 bg-white/10 rounded text-[10px] text-gray-300">
                  Ctrl K
                </kbd>
              </button>
              <button
                type="button"
                onClick={() => openAiDrawer()}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-white bg-purple-600 hover:bg-purple-500 rounded-lg px-2.5 sm:px-3 py-1.5 transition shadow-xs"
                title="AI Billing Assistant (Alt + A)"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>AI Assistant</span>
              </button>
              <button
                type="button"
                onClick={openShortcutsHelp}
                className="hidden lg:inline-flex items-center justify-center p-1.5 text-gray-300 hover:text-white border border-white/15 rounded-lg transition"
                title="Keyboard Shortcuts (Ctrl + /)"
                aria-label="Keyboard Shortcuts"
              >
                <Keyboard className="w-3.5 h-3.5" />
              </button>
              <div className="hidden sm:flex flex-col items-end">
                <span className="text-white text-sm font-medium leading-tight">
                  {displayName}
                </span>
                <span className="text-xs leading-tight" style={{ color: 'var(--color-text-muted)' }}>
                  {displayEmail}
                </span>
              </div>
              <button
                onClick={handleSignOut}
                className="flex items-center gap-1.5 text-sm font-medium transition"
                style={{
                  color: '#9CA3AF',
                  background: 'transparent',
                  border: '1px solid rgba(255,255,255,0.15)',
                  borderRadius: '7px',
                  padding: '5px 12px',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = '#fff';
                  e.currentTarget.style.borderColor = 'rgba(255,255,255,0.35)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = '#9CA3AF';
                  e.currentTarget.style.borderColor = 'rgba(255,255,255,0.15)';
                }}
                title="Sign Out"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}
