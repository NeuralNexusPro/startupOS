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

const sessionService = vi.hoisted(() => ({
  destroyAgentSession: vi.fn().mockResolvedValue(undefined),
  consolidateMemory: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  destroyAgentSession: sessionService.destroyAgentSession,
  consolidateMemory: sessionService.consolidateMemory,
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
    expect(sessionService.destroyAgentSession).toHaveBeenCalledOnce();
    expect(sessionService.consolidateMemory).toHaveBeenCalledWith('skill', 'research');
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

  it('routes the data-owned assistant to the agent conversation window', () => {
    AppWindowManager.getInstance().openComponentWindow(
      'agent-dialog-sample-agent',
      '工业图纸三维建模 Agent',
      component,
      { agentId: 'sample-agent', agentName: '工业图纸三维建模 Agent', agentType: 'assistant' },
      { metadata: { entryType: 'agent', entryId: 'sample-agent', sessionId: 'sample-agent', projectId: 'sample-agent' } },
    );

    expect(electron.createNativeWindow).toHaveBeenCalledWith(expect.objectContaining({
      route: '/window',
      query: expect.objectContaining({ windowType: 'agent', agentType: 'assistant', entryType: 'agent' }),
    }));

  });

  it('keeps the assistant and Dock until WINDOW_CLOSED and leaves session teardown to the host', () => {
    const manager = AppWindowManager.getInstance();

    manager.openComponentWindow(
      'agent-dialog-3d-modeler',
      '3D建模师',
      component,
      { agentId: '3d-modeler', agentName: '3D建模师', agentType: 'assistant' },
      {
        metadata: {
          entryType: 'agent',
          entryId: '3d-modeler',
          sessionId: '3d-modeler',
          projectId: '3d-modeler',
        },
      }
    );

    expect(electron.createNativeWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'agent-dialog-3d-modeler',
        route: '/window',
        query: expect.objectContaining({
          windowType: 'agent',
          agentId: '3d-modeler',
          agentType: 'assistant',
        }),
      })
    );

    const id = 'agent-dialog-3d-modeler';
    manager.closeWindow(id);
    manager.closeWindow(id);
    expect(electron.closeNativeWindow).toHaveBeenCalledOnce();
    expect(manager.isWindowOpen(id)).toBe(true);
    expect(useDockStore.getState().apps.some(app => app.windowId === id)).toBe(true);
    manager.handleNativeWindowClosed(id);
    expect(manager.isWindowOpen(id)).toBe(false);
    expect(useDockStore.getState().apps.some(app => app.windowId === id)).toBe(false);
    expect(sessionService.destroyAgentSession).not.toHaveBeenCalled();
    expect(sessionService.consolidateMemory).not.toHaveBeenCalled();
  });
});
