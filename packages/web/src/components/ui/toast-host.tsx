'use client';

import { useEffect } from 'react';

import { useToastStore } from '@/store/toastStore';

export function ToastHost(): JSX.Element {
  const { message, revision, duration, dismiss } = useToastStore();

  useEffect(() => {
    if (message === null) return;
    const timeout = window.setTimeout(dismiss, duration);
    return () => window.clearTimeout(timeout);
  }, [message, revision, duration, dismiss]);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="pointer-events-none fixed inset-x-0 top-6 z-[10002] flex justify-center px-4"
    >
      {message !== null && (
        <div className="max-w-sm rounded-lg border border-border bg-popover px-4 py-2 text-center text-sm text-popover-foreground shadow-lg">
          {message}
        </div>
      )}
    </div>
  );
}
