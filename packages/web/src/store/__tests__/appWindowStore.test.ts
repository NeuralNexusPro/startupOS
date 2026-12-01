import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppWindowStore } from '@/store/appWindowStore';

const component = () => null;

describe('appWindowStore window lifecycle', () => {
  beforeEach(() => {
    useAppWindowStore.setState({
      windows: {},
      windowOrder: [],
      focusedWindowId: null,
      maxZIndex: 100,
    });
  });

  it('reuses an existing id and moves focus order without duplicating it', () => {
    const store = useAppWindowStore.getState();
    store.openWindow({ id: 'project-1', type: 'app', title: '项目 1', content: { type: 'component', component } });
    store.openWindow({ id: 'project-2', type: 'app', title: '项目 2', content: { type: 'component', component } });
    store.openWindow({ id: 'project-1', type: 'app', title: '项目 1', content: { type: 'component', component } });

    const state = useAppWindowStore.getState();
    expect(Object.keys(state.windows)).toEqual(['project-1', 'project-2']);
    expect(state.windowOrder).toEqual(['project-2', 'project-1']);
    expect(state.focusedWindowId).toBe('project-1');
    expect(state.windows['project-1']?.isFocused).toBe(true);
    expect(state.windows['project-2']?.isFocused).toBe(false);
  });

  it('focuses the most recently active remaining window after close', () => {
    const store = useAppWindowStore.getState();
    store.openWindow({ id: 'project-1', type: 'app', title: '项目 1', content: { type: 'component', component } });
    store.openWindow({ id: 'project-2', type: 'app', title: '项目 2', content: { type: 'component', component } });
    store.openWindow({ id: 'project-3', type: 'app', title: '项目 3', content: { type: 'component', component } });
    store.focusWindow('project-1');
    store.closeWindow('project-1');

    const state = useAppWindowStore.getState();
    expect(state.focusedWindowId).toBe('project-3');
    expect(state.windows['project-3']?.isFocused).toBe(true);
    expect(state.windows['project-2']?.isFocused).toBe(false);
  });

  it('cleans state even when an onClose callback throws', () => {
    const onClose = vi.fn(() => {
      throw new Error('cleanup failed');
    });
    const store = useAppWindowStore.getState();
    store.openWindow({ id: 'project-1', type: 'app', title: '项目 1', content: { type: 'component', component }, onClose });

    expect(() => store.closeWindow('project-1')).not.toThrow();
    expect(onClose).toHaveBeenCalledOnce();
    expect(useAppWindowStore.getState().windows).toEqual({});
  });
});
