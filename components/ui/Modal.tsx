'use client';

import React, { useEffect } from 'react';
import { useEscapeLayer, useRegisterShortcuts } from '@/hooks/useShortcuts';

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm?: () => void;
  title: string;
  children: React.ReactNode;
}

export function Modal({ isOpen, onClose, onConfirm, title, children }: ModalProps) {
  useEscapeLayer(isOpen, onClose, 60);

  useRegisterShortcuts(
    onConfirm
      ? [
          {
            id: 'modal-ctrl-enter-confirm',
            key: 'enter',
            ctrlOrMeta: true,
            allowInInputs: true,
            category: 'Modal',
            description: `Confirm ${title}`,
            priority: 60,
            handler: () => onConfirm(),
          },
        ]
      : [],
    isOpen && Boolean(onConfirm)
  );

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 no-print"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      {/* Modal Content */}
      <div className="relative bg-white rounded-xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col transform transition-all scale-100 opacity-100">
        <div className="flex items-center justify-between p-6 border-b">
          <h2 className="text-2xl font-bold text-gray-800">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-500 hover:text-gray-700 transition px-2 py-1 rounded-lg"
            title="Close (Esc)"
          >
            ✕
          </button>
        </div>

        <div className="p-6 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}
