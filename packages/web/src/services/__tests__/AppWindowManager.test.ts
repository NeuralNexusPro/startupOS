import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockApp } from '@originos/core/types';

const electron = vi.hoisted(() => ({
  closeNativeWindow: vi.fn().mockResolvedValue(undefined),
  createNativeWindow: vi.fn().mockResolvedValue('skill-research'),
  focusNativeWindow: vi.fn().mockResolvedValue(undefined),
  send: vi.fn(),
}));

vi.mock('@originos/core/lib/integrations/electron/window', () => ({
  closeNativeWindow: electron.closeNativeWindow,
  createNativeWindow: electron.createNativeWindow,
  focusNativeWindow: electron.focusNativeWindow,
}));

vi.mock('@originos/core/lib/integrations/electron', () => ({
  isElectron: () => true,
  getIpcRenderer: () => ({ send: electron.send }),
  IPC_CHANNELS: { DOCK_SYNC_APPS: 'dock:sync-apps' },
}));

vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  destroyAgentSession: vi.fn().mockResolvedValue(undefined),
  consolidateMemory: vi.fn().mockResolvedValue(undefined),
}));

import { AppWindowManager } from '@/services/AppWindowManager';
import { useAppWindowStore } from '@/store/appWindowStore';
import useDockStore from '@/store/dockStore';

const component = () => null;

function pinnedSkill(): DockApp {
  return {
    id: 'home-research',
    name: '调研技能',
    icon: 'R',
    iconType: 'emoji',
    isRunning: false,
    isPinned: true,
    index: 0,
    appType: 'skill',
    skillName: 'research',
  };
}

describe('AppWindowManager native lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerWidth: 1440, innerHeight: 900 },
    });
    useAppWindowStore.setState({ windows: {}, windowOrder: [], focusedWindowId: null, maxZIndex: 100 });
    useDockStore.setState({ apps: [pinnedSkill()] });
  });

  it('reuses and focuses a window instead of creating a duplicate', () => {
    const manager = AppWindowManager.getInstance();
    const open = () => manager.openComponentWindow(
      'skill-research',
      '调研技能',
      component,
      { skillName: 'research' },
      { metadata: { entryType: 'skill', entryId: 'research', sessionId: 'skill-research' } }
    );

    expect(open()).toBe('skill-research');
    expect(open()).toBe('skill-research');

    expect(electron.createNativeWindow).toHaveBeenCalledOnce();
    expect(electron.focusNativeWindow).toHaveBeenCalledOnce();
    expect(Object.keys(useAppWindowStore.getState().windows)).toEqual(['skill-research']);
    expect(useDockStore.getState().apps).toEqual([
      expect.objectContaining({ id: 'home-research', windowId: 'skill-research', isRunning: true }),
    ]);
  });

  it('closes the native window and clears the linked pinned shortcut exactly once', () => {
    const onClose = vi.fn();
    const manager = AppWindowManager.getInstance();
    manager.openComponentWindow(
      'skill-research',
      '调研技能',
      component,
      {},
      { metadata: { entryType: 'skill', entryId: 'research' }, onClose }
    );
    useDockStore.getState().selectApp('home-research');

    manager.closeWindow('skill-research');
    manager.handleNativeWindowClosed('skill-research');

    expect(electron.closeNativeWindow).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(useAppWindowStore.getState().windows).toEqual({});
    expect(useDockStore.getState().apps).toEqual([
      expect.objectContaining({ id: 'home-research', isRunning: false, isMinimized: false }),
    ]);
    expect(useDockStore.getState().apps[0]?.windowId).toBeUndefined();
    expect(useDockStore.getState().selectedAppId).toBeNull();
  });

  it('forwards focus to Electron even after renderer state was lost', () => {
    AppWindowManager.getInstance().focusWindow('workspace-project-1');

    expect(electron.focusNativeWindow).toHaveBeenCalledWith('workspace-project-1');
  });
});
