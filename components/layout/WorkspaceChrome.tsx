'use client';

import React from 'react';
import { usePathname } from 'next/navigation';
import { KeyboardProvider } from '@/components/keyboard/KeyboardProvider';
import { CommandPalette } from '@/components/keyboard/CommandPalette';
import { ShortcutsHelpModal } from '@/components/keyboard/ShortcutsHelpModal';
import { AiAssistantDrawer } from '@/components/ai/AiAssistantDrawer';

const AUTH_PATHS = ['/sign-in', '/sign-up', '/forgot-password', '/reset-password'];

export function WorkspaceChrome({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || '/';
  const isAuthPage = AUTH_PATHS.some((p) => pathname.startsWith(p));
  const isPrintRoute = pathname.endsWith('/print');
  const enabled = !isAuthPage && !isPrintRoute;

  return (
    <KeyboardProvider enabled={enabled}>
      {children}
      {enabled && (
        <>
          <CommandPalette />
          <ShortcutsHelpModal />
          <AiAssistantDrawer />
        </>
      )}
    </KeyboardProvider>
  );
}
