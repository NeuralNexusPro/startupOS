/**
 * OS.9: 窗口管理 Hook
 */

'use client';

import { useMemo, useCallback, useEffect } from 'react';

import { isElectron } from '@originos/core/lib/integrations/electron';
import { AppWindowConfig, AppWindowData, ComponentContent } from '@originos/core/types';

import { useElectronWindow } from '@/hooks/useElectronWindow';
import { AppWindowManager } from '@/services/AppWindowManager';
import { useAppWindowStore } from '@/store/appWindowStore';

export interface UseAppWindowManagerReturn {
  // 状态
  windows: Record<string, AppWindowData>;
  windowOrder: string[];
  focusedWindowId: string | null;
  openWindowCount: number;

  // 窗口操作
  openWindow: (config: AppWindowConfig) => string;
  closeWindow: (windowId: string) => void;
  closeAllWindows: () => void;
  minimizeWindow: (windowId: string) => void;
  maximizeWindow: (windowId: string) => void;
  restoreWindow: (windowId: string) => void;
  focusWindow: (windowId: string) => void;

  // 查询
  getWindow: (windowId: string) => AppWindowData | undefined;
  getOpenWindows: () => AppWindowData[];
  isWindowOpen: (windowId: string) => boolean;

  // 快捷方法
  openComponentWindow: (
    id: string,
    title: string,
    component: ComponentContent['component'],
    props?: Record<string, unknown>,
    options?: Partial<AppWindowConfig>
  ) => string;

  openIframeWindow: (
    id: string,
    title: string,
    url: string,
    options?: Partial<AppWindowConfig>
  ) => string;
}

export function useAppWindowManager(): UseAppWindowManagerReturn {
  const store = useAppWindowStore();
  const electronWindow = useElectronWindow();

  const windows = useMemo(() => store.windows, [store.windows]);
  const windowOrder = useMemo(() => store.windowOrder, [store.windowOrder]);
  const focusedWindowId = useMemo(() => store.focusedWindowId, [store.focusedWindowId]);
  const openWindowCount = useMemo(
    () => Object.values(store.windows).filter((w) => w.state !== 'minimized').length,
    [store.windows]
  );

  const openWindow = useCallback(
    (config: AppWindowConfig) => AppWindowManager.getInstance().openWindow(config),
    []
  );

  const closeWindow = useCallback((windowId: string) => AppWindowManager.getInstance().closeWindow(windowId), []);

  const closeAllWindows = useCallback(
    () => AppWindowManager.getInstance().closeAllWindows(),
    []
  );

  const minimizeWindow = useCallback(
    (windowId: string) => {
      const windowData = store.windows[windowId];
      if (windowData?.metadata?.['renderMode'] === 'native' && isElectron()) {
        void electronWindow.minimizeWindow(windowId).catch((error: unknown) => {
          console.error('[useAppWindowManager] native window minimize failed:', error);
        });
      }
      store.minimizeWindow(windowId);
    },
    [electronWindow, store]
  );

  const maximizeWindow = useCallback(
    (windowId: string) => {
      const windowData = store.windows[windowId];
      if (windowData?.metadata?.['renderMode'] === 'native' && isElectron()) {
        void electronWindow.maximizeWindow(windowId).catch((error: unknown) => {
          console.error('[useAppWindowManager] native window maximize failed:', error);
        });
      }
      store.maximizeWindow(windowId);
    },
    [electronWindow, store]
  );

  const restoreWindow = useCallback(
    (windowId: string) => store.restoreWindow(windowId),
    [store]
  );

  const focusWindow = useCallback(
    (windowId: string) => {
      const windowData = store.windows[windowId];
      if (windowData?.metadata?.['renderMode'] === 'native' && isElectron()) {
        void electronWindow.focusWindow(windowId).catch((error: unknown) => {
          console.error('[useAppWindowManager] native window focus failed:', error);
        });
      }
      store.focusWindow(windowId);
    },
    [electronWindow, store]
  );

  useEffect(() => {
    return electronWindow.subscribeToClosed((windowId) => {
      const current = useAppWindowStore.getState().windows[windowId];
      if (current) {
        AppWindowManager.getInstance().handleNativeWindowClosed(windowId);
      }
    });
  }, [electronWindow]);

  const getWindow = useCallback(
    (windowId: string) => store.getWindow(windowId),
    [store]
  );

  const getOpenWindows = useCallback(
    () => store.getOpenWindows(),
    [store]
  );

  const isWindowOpen = useCallback(
    (windowId: string) => store.isWindowOpen(windowId),
    [store]
  );

  // 快捷方法：打开 React 组件窗口
  const openComponentWindow = useCallback(
    (
      id: string,
      title: string,
      component: ComponentContent['component'],
      props?: Record<string, unknown>,
      options?: Partial<AppWindowConfig>
    ) => {
      return openWindow({
        id,
        type: 'app',
        title,
        content: { type: 'component', component, props },
        ...options,
      });
    },
    [openWindow]
  );

  // 快捷方法：打开 iframe 窗口
  const openIframeWindow = useCallback(
    (
      id: string,
      title: string,
      url: string,
      options?: Partial<AppWindowConfig>
    ) => {
      return openWindow({
        id,
        type: 'view',
        title,
        content: { type: 'iframe', url },
        ...options,
      });
    },
    [openWindow]
  );

  return {
    windows,
    windowOrder,
    focusedWindowId,
    openWindowCount,

    openWindow,
    closeWindow,
    closeAllWindows,
    minimizeWindow,
    maximizeWindow,
    restoreWindow,
    focusWindow,

    getWindow,
    getOpenWindows,
    isWindowOpen,

    openComponentWindow,
    openIframeWindow,
  };
}

export default useAppWindowManager;
