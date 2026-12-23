import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';

const HISTORY_PREFERENCE = 'originos.agent-dialog.history-expanded';
// Reserve the workbench's split threshold even before a result arrives.
const MIN_PINNED_WIDTH = 224 + 900;

function readHistoryPreference(): boolean {
  try {
    return window.localStorage.getItem(HISTORY_PREFERENCE) !== 'false';
  } catch {
    return true;
  }
}

interface AgentDialogPanels {
  hostRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  historyTriggerRef: RefObject<HTMLButtonElement>;
  historyPanelRef: RefObject<HTMLDivElement>;
  narrow: boolean;
  historyOpen: boolean;
  toggleHistory: () => void;
  dismissDrawer: () => void;
}

export function useAgentDialogPanels(workbenchOpen: boolean): AgentDialogPanels {
  const hostRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const historyTriggerRef = useRef<HTMLButtonElement>(null);
  const historyPanelRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(readHistoryPreference);
  const [narrow, setNarrow] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    const measure = (): void => {
      setNarrow((host.clientWidth || host.getBoundingClientRect().width || window.innerWidth) < MIN_PINNED_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return (): void => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) {
        setNarrow(entry.contentRect.width < MIN_PINNED_WIDTH);
      }
    });
    observer.observe(host);
    return (): void => observer.disconnect();
  }, []);

  const dismissDrawer = useCallback((): void => {
    if (drawerOpen) {
      setDrawerOpen(false);
      historyTriggerRef.current?.focus();
    }
  }, [drawerOpen]);

  useLayoutEffect(() => {
    if (!drawerOpen) {
      return;
    }
    if (!narrow || workbenchOpen) {
      dismissDrawer();
      return;
    }
    const content = contentRef.current;
    if (content) {
      content.inert = true;
    }
    historyPanelRef.current?.focus();
    const escape = (event: KeyboardEvent): void => {
      const inWindow = event.target === document || (event.target instanceof Node && hostRef.current?.contains(event.target));
      if (inWindow && event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        dismissDrawer();
      }
    };
    document.addEventListener('keydown', escape);
    return (): void => {
      document.removeEventListener('keydown', escape);
      if (content) {
        content.inert = false;
      }
    };
  }, [dismissDrawer, drawerOpen, narrow, workbenchOpen]);

  const toggleHistory = (): void => {
    if (narrow) {
      if (drawerOpen) {
        dismissDrawer();
      } else {
        setDrawerOpen(true);
      }
      return;
    }
    setPinned(!pinned);
    try {
      window.localStorage.setItem(HISTORY_PREFERENCE, String(!pinned));
    } catch {
      // Keep the in-memory preference in storage-restricted renderers.
    }
  };

  return {
    hostRef,
    contentRef,
    historyTriggerRef,
    historyPanelRef,
    narrow,
    historyOpen: narrow ? drawerOpen : pinned,
    toggleHistory,
    dismissDrawer,
  };
}
