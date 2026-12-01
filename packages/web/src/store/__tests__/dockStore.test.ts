import { describe, expect, it } from 'vitest';
import type { DockApp } from '@originos/core/types';
import { dedupeDockApps, selectPersistedDockState } from '@/store/dockStore';
import type { DockState } from '@originos/core/types';

function dockApp(app: Partial<DockApp> & Pick<DockApp, 'id' | 'name'>): DockApp {
  return {
    icon: '•',
    iconType: 'emoji',
    isRunning: false,
    isPinned: true,
    index: 0,
    appType: 'action',
    ...app,
  };
}

describe('dedupeDockApps', () => {
  it('deduplicates apps by id and skillName while preserving first occurrence order', () => {
    const result = dedupeDockApps([
      dockApp({ id: 'skill-old-role', name: '创建角色旧入口', appType: 'skill', skillName: 'role-agent-creator' }),
      dockApp({ id: 'app-workspace', name: '工作区' }),
      dockApp({ id: 'app-workspace', name: '工作区重复' }),
      dockApp({ id: 'skill-role-agent-creator', name: '创建角色新入口', appType: 'skill', skillName: 'role-agent-creator' }),
      dockApp({ id: 'app-project-create', name: '创建项目' }),
    ]);

    expect(result.map((app) => app.id)).toEqual([
      'skill-old-role',
      'app-workspace',
      'app-project-create',
    ]);
    expect(result.map((app) => app.index)).toEqual([0, 1, 2]);
  });

  it('persists pinned shortcuts without volatile window state', () => {
    const pinned = dockApp({
      id: 'skill-shortcut',
      name: '技能',
      appType: 'skill',
      skillName: 'research',
      isRunning: true,
      isMinimized: true,
      windowId: 'skill-research',
    });
    const transient = dockApp({
      id: 'workspace-project-1',
      name: '项目',
      isPinned: false,
      isRunning: true,
      windowId: 'workspace-project-1',
    });

    const persisted = selectPersistedDockState({
      dockSide: 'left',
      apps: [pinned, transient],
    } as DockState);

    expect(persisted.apps).toEqual([
      expect.objectContaining({
        id: 'skill-shortcut',
        isRunning: false,
        isMinimized: false,
      }),
    ]);
    expect(persisted.apps[0]).not.toHaveProperty('windowId');
  });
});
