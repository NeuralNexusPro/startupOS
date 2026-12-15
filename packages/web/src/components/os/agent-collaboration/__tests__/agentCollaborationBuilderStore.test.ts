import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBuilderStore } from '@/store/agentCollaborationBuilderStore';

function reply(data: unknown): Response {
  return new Response(JSON.stringify({ data }), { status: 200 });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('协作草稿', () => {
  it('一次撤销还原连续输入，重做后仍能回到已保存内容', async () => {
    const store = createBuilderStore();
    const { change, history, write } = store.getState();
    change({ name: '起' }, 'name');
    change({ name: '起草' }, 'name');
    history('undo');
    expect(store.getState().definition).toBe(store.getState().baseline);
    history('redo');
    expect(store.getState().definition.name).toBe('起草');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(store.getState().definition)));
    expect(await write('save')).toBe(true);
    change({ name: '更新' }, 'name');
    history('undo');
    expect(store.getState().definition).toBe(store.getState().baseline);
  });

  it('保存未完成前不允许发布、切稿或重复提交，发布成功后冻结', async () => {
    const store = createBuilderStore();
    const { write, select, history, change } = store.getState();
    change({ name: '正在编辑' });
    const draft = store.getState().definition;
    let accept!: (response: Response) => void;
    const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { accept = resolve; }))
      .mockResolvedValueOnce(reply({ ...draft, status: 'published' }));
    vi.stubGlobal('fetch', fetch);
    const publishing = write('publish');
    expect(await write('publish')).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    select();
    expect(store.getState().definition).toBe(draft);
    accept(reply(draft));
    expect(await publishing).toBe(true);
    expect(fetch.mock.calls.map(call => call[1].method)).toEqual(['POST', 'PATCH']);
    history('undo');
    change({ name: '不允许改写' });
    expect(store.getState().definition).toMatchObject({ status: 'published', name: '正在编辑' });
  });

  it('保存失败保留编辑，不继续发布', async () => {
    const store = createBuilderStore();
    const { change, write } = store.getState();
    change({ goal: '未保存' });
    const fetch = vi.fn().mockRejectedValue(new Error('磁盘写入失败'));
    vi.stubGlobal('fetch', fetch);
    expect(await write('publish')).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ pending: null, error: '磁盘写入失败', definition: { goal: '未保存' } });
    expect(store.getState().baseline.goal).toBe('');
  });

  it.each(['published', 'draft'])('首次读取打开最近的 %s 协作，并保留列表顺序', async status => {
    const store = createBuilderStore();
    const recent = { ...store.getState().definition, id: 'recent', name: '最近更新', status, updatedAt: '2026-12-14T10:00:00Z' };
    const older = { ...recent, id: 'older', name: '较早更新', updatedAt: '2026-12-13T10:00:00Z' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply([recent, older])));
    await store.getState().load(new AbortController().signal);
    expect(store.getState().items.map(item => item.id)).toEqual(['recent', 'older']);
    expect(store.getState().definition).toMatchObject({ id: 'recent', name: '最近更新', status });
    expect(store.getState().baseline).toBe(store.getState().definition);
  });

  it('慢列表响应不覆盖新建的协作或编辑中的内容', async () => {
    const store = createBuilderStore();
    let accept!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { accept = resolve; })));
    const loading = store.getState().load(new AbortController().signal);
    store.getState().select();
    store.getState().change({ name: '新建的协作' });
    const current = store.getState().definition;
    const stale = { ...current, id: 'stale', name: '服务端旧协作' };
    accept(reply([stale]));
    await loading;
    expect(store.getState().definition).toBe(current);
    expect(store.getState().definition.name).toBe('新建的协作');
    expect(store.getState().items).toEqual([stale]);
  });

  it('读取失败后重试可恢复已发布协作，空列表才显示空白', async () => {
    const store = createBuilderStore();
    const { load, definition } = store.getState();
    const published = { ...definition, id: 'live', status: 'published' };
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('读取失败'))
      .mockResolvedValueOnce(reply([published])).mockResolvedValueOnce(reply([])));
    const { signal } = new AbortController();
    await expect(load(signal)).rejects.toThrow('读取失败');
    expect(store.getState().initialized).toBe(false);
    await load(signal);
    expect(store.getState().definition).toEqual(published);
    const empty = createBuilderStore();
    await empty.getState().load(signal);
    expect(empty.getState()).toMatchObject({ initialized: true, definition: { name: '', deliveries: [] }, items: [] });
  });

  it('保存赶在慢列表之前完成时保留已保存的版本和其余列表项', async () => {
    const store = createBuilderStore();
    const { select, load, write } = store.getState();
    let accept!: (response: Response) => void;
    const saved = { ...store.getState().definition, id: 'saved', name: '已更新' };
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { accept = resolve; }))
      .mockResolvedValueOnce(reply(saved)));
    const loading = load(new AbortController().signal);
    select(saved);
    await write('save');
    const another = { ...saved, id: 'another' };
    accept(reply([another, { ...saved, name: '旧版本' }]));
    await loading;
    expect(store.getState().definition).toEqual(saved);
    expect(store.getState().items).toEqual([saved, another]);
  });

  it('已取消的旧列表请求不能覆盖新列表', async () => {
    const store = createBuilderStore();
    const { load, definition } = store.getState();
    let accept!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { accept = resolve; }))
      .mockResolvedValueOnce(reply([definition])));
    const controller = new AbortController();
    const old = load(controller.signal);
    controller.abort();
    await load(new AbortController().signal);
    accept(reply([]));
    await old;
    expect(store.getState().items).toEqual([definition]);
  });
});
