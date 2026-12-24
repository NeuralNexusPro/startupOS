import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentArtifact, observeBatch, readBatchFile, type BatchSnapshot, type BatchState } from '@/services/batch-progress';

const query = { definitionId: 'flow', runId: 'r1', workItemId: 'batch', observerWorkItemId: 'summary' };
const selection = { agentId: 'observer', query };
const batchKey = 'b'.repeat(64);
const items = Array.from({ length: 20 }, (_, index) => ({
  itemId: `item-${  String(index + 1).padStart(64, '0')}`, ordinal: index + 1, displayName: '输入',
  revision: 0, status: 'pending', reviewState: 'not_ready', artifactRefs: [], artifacts: [],
} as const));
const initial: BatchSnapshot = {
  status: 'available', ...query, agentId: selection.agentId, batchKey, pageId: 'viewer', mode: 'full', revision: 4, items,
  counts: { total: 20, pending: 20, submitted: 0, running: 0, failed: 0, needs_input: 0, unknown: 0, canceled: 0 },
};
const candidate = (revision: number): BatchSnapshot => {
  const artifacts = ['a', 'b'].map(id => ({ ref: `file-${  id.repeat(64)}`, displayName: `${id  }.bin`, digest: id.repeat(64), bytes: 3 }));
  const submitted = { ...items[1]!, revision, attemptId: `try-${  revision}`, status: 'submitted', reviewState: 'candidate',
    artifacts, artifactRefs: artifacts.map(item => item.ref) } as const;
  return { ...initial, revision, counts: { ...initial.counts, pending: 19, submitted: 1 },
    items: items.map(item => item.ordinal === 2 ? submitted : item) };
};
const delta = (revision: number): object => ({
  ...candidate(revision), mode: 'delta', baseRevision: revision - 1, items: [candidate(revision).items[1]],
});
const file = { itemId: items[1]!.itemId, itemRevision: 5, attemptId: 'try-5', ref: `file-${  'a'.repeat(64)}` };
const canceled: BatchSnapshot = {
  ...initial, revision: 6, counts: { ...initial.counts, pending: 19, canceled: 1 },
  items: items.map(item => item.itemId === file.itemId
    ? { ...item, revision: file.itemRevision, attemptId: file.attemptId, status: 'canceled' } : item),
};
const read = vi.fn<[unknown], Promise<unknown>>();
const http = vi.fn<[string, RequestInit], Promise<Response>>();
const tick = async (ms = 3000): Promise<void> => vi.advanceTimersByTimeAsync(ms).then(() => undefined);
let states: BatchState[];
let stop: () => void;
const start = async (): Promise<void> => {
  stop = observeBatch(selection, value => states.push(value));
  await tick(0);
};

beforeEach(() => {
  states = [];
  vi.useFakeTimers();
  vi.stubGlobal('electron', { collaboration: { readStandaloneBatchProgress: read } });
  vi.stubGlobal('fetch', http);
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('ACB.10 批次只读适配', () => {
  it('C1/C2 只调用单参数专用 IPC，排序 20 项，增量只替换第 2 行，读取时逐次换票', async () => {
    read.mockResolvedValueOnce({ ...initial, items: [...items].reverse(), privateData: 'hidden' }).mockResolvedValueOnce(delta(5));
    await start();
    const first = states[0]!.snapshot!;
    expect(first).toEqual(initial);
    await tick();
    const second = states[1]!.snapshot!;
    expect(second).toEqual(candidate(5));
    expect(second.items[0]).toBe(first.items[0]);
    expect(second.items[1]).not.toBe(first.items[1]);
    expect(read.mock.calls).toEqual([[{ action: 'progress', query }], [{ action: 'progress', query: { ...query, cursor: { batchKey, revision: 4 } } }]]);
    const bytes = new Uint8Array([3, 2, 1]);
    for (const ticket of ['first', 'second']) {
      read.mockResolvedValueOnce({ status: 'available', ticket, expiresAt: Date.now() + 30 })
        .mockResolvedValueOnce({ status: 'available', bytes });
      expect(await readBatchFile(() => second, file, new AbortController().signal)).toEqual(bytes);
      expect(read.mock.calls.slice(-2)).toEqual([
        [{ action: 'grant', query: { ...query, batchKey, ...file } }], [{ action: 'file', ticket }],
      ]);
    }
    expect(http).not.toHaveBeenCalled();
  });

  it('C3/C6 全量保留已取消项与计数，迟到的提交不能恢复候选或申请票据', async () => {
    read.mockResolvedValueOnce(canceled).mockResolvedValueOnce(delta(5));
    await start();
    await tick();
    expect(states).toHaveLength(1);
    expect(states[0]?.snapshot).toEqual(canceled);
    expect(currentArtifact(states[0]?.snapshot, file)).toBeUndefined();
    expect(await readBatchFile(() => states[0]?.snapshot, file, new AbortController().signal)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, -1, 0.5, '0', 1])('C3 全量拒绝缺失、非法或与行不符的取消计数 %s', async count => {
    read.mockResolvedValueOnce({ ...initial, counts: { ...initial.counts, canceled: count } });
    await start();
    expect(states).toEqual([{ status: 'unavailable' }]);
  });

  it('C3 取消增量与整批计数不符时丢弃变更，重新读取全量', async () => {
    const before = { ...initial, revision: 5 };
    read.mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...canceled, mode: 'delta', baseRevision: 5, items: canceled.items.slice(1, 2), counts: before.counts })
      .mockResolvedValueOnce(canceled);
    await start();
    await tick();
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available']);
    expect(states[1]?.snapshot).toBe(states[0]?.snapshot);
    expect(read.mock.calls[2]).toEqual([{ action: 'progress', query }]);
    expect(states[2]?.snapshot).toEqual(canceled);
  });

  it.each([
    { reviewState: 'candidate' }, { artifactRefs: [file.ref] }, { artifacts: candidate(5).items.flatMap(item => item.artifacts) },
  ])('C6 拒绝已取消行残留的候选信息 %o', async patch => {
    const stale = canceled.items.map(item => item.status === 'canceled' ? { ...item, ...patch } : item);
    read.mockResolvedValueOnce({ ...canceled, items: stale });
    await start();
    expect(states).toEqual([{ status: 'unavailable' }]);
  });

  it('C3 4 → 6 缺口重建全量，忽略 5、6 和旧行尝试，失效候选不可再读', async () => {
    read.mockResolvedValueOnce(initial).mockResolvedValueOnce(delta(6)).mockResolvedValueOnce(candidate(6))
      .mockResolvedValueOnce(delta(5)).mockResolvedValueOnce(delta(6))
      .mockResolvedValueOnce({ ...delta(7), items: [candidate(5).items[1]] });
    await start();
    await tick(12000);
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available']);
    expect(states.at(-1)?.snapshot).toEqual(candidate(6));
    expect(read.mock.calls[2]).toEqual([{ action: 'progress', query }]);
    expect(currentArtifact(states.at(-1)?.snapshot, file)).toBeUndefined();
    expect(new Set(states.at(-1)?.snapshot?.items.map(item => item.itemId)).size).toBe(20);
  });

  it('C3/C7 离线保留快照，重连从全量恢复，撤销授权立即清空并停止', async () => {
    read.mockResolvedValueOnce(candidate(5)).mockRejectedValueOnce(new Error('IPC disconnected'))
      .mockResolvedValueOnce(candidate(5)).mockResolvedValueOnce({ status: 'unavailable' });
    await start();
    await tick();
    expect(states.at(-1)).toMatchObject({ status: 'disconnected', snapshot: candidate(5), updatedAt: expect.any(Number) });
    window.dispatchEvent(new Event('online'));
    await tick(0);
    expect(read.mock.calls[2]).toEqual([{ action: 'progress', query }]);
    expect(states.at(-1)).toMatchObject({ status: 'available', snapshot: candidate(5) });
    await tick(30000);
    expect(states.at(-1)).toEqual({ status: 'unavailable' });
    expect(read).toHaveBeenCalledTimes(4);
    expect(http).not.toHaveBeenCalled();
  });

  it('C3/C7 IPC 超时重建，关闭后忽略迟到响应，不回退 Web', async () => {
    const late = Promise.withResolvers<unknown>();
    read.mockReturnValueOnce(late.promise).mockResolvedValueOnce(initial);
    await start();
    await tick(18000);
    expect(states.map(state => state.status)).toEqual(['disconnected', 'available']);
    stop();
    late.resolve(candidate(5));
    await tick(30000);
    expect(states).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2);
    vi.stubGlobal('electron', { ipcRenderer: { invoke: vi.fn() } });
    await start();
    expect(states.at(-1)?.status).toBe('unavailable');
    expect(http).not.toHaveBeenCalled();
  });

  it('C3 断网中止增量请求，重连取同一批次全量，迟到响应不能使新版本倒退', async () => {
    const late = Promise.withResolvers<unknown>();
    read.mockResolvedValueOnce(initial).mockReturnValueOnce(late.promise).mockResolvedValueOnce(candidate(6));
    await start();
    await tick();
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await tick(0);
    late.resolve(delta(5));
    await tick(0);
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available']);
    expect(read.mock.calls[2]).toEqual([{ action: 'progress', query }]);
    expect(states.at(-1)?.snapshot).toEqual(candidate(6));
  });

  it('C6 IPC 只返回候选视图内的字节，不能从共享缓冲区取得相邻内容', async () => {
    const bytes = new Uint8Array([42, 3, 2, 1, 99]).subarray(1, 4);
    read.mockResolvedValueOnce({ status: 'available', ticket: 'private', expiresAt: Date.now() + 1000 })
      .mockResolvedValueOnce({ status: 'available', bytes });
    const result = await readBatchFile(() => candidate(5), file, new AbortController().signal);
    expect(result).toEqual(new Uint8Array([3, 2, 1]));
    expect(result?.buffer.byteLength).toBe(3);
  });

  it.each([{ runId: 'r2' }, { agentId: 'other' }, { observerWorkItemId: 'other' }, { definitionId: 'other' },
    { workItemId: 'other' }, { pageId: '../untrusted' }, { items: [...items.slice(1), items[1]] }])(
    'C6 拒绝错误绑定或损坏页面 %o', async patch => {
      read.mockResolvedValueOnce({ ...initial, ...patch });
      await start();
      expect(states).toEqual([{ status: 'unavailable' }]);
    });

  it('C6 前后两次校验文件定位，拒绝过期票据、替换中的尝试及错误字节', async () => {
    const signal = new AbortController().signal;
    const grant = { status: 'available', expiresAt: Date.now() + 1000, ticket: 'private' };
    let current = candidate(5);
    const get = (): BatchSnapshot => current;
    expect(await readBatchFile(get, { ...file, attemptId: 'other' }, signal)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    read.mockResolvedValueOnce({ ...grant, expiresAt: Date.now() });
    expect(await readBatchFile(get, file, signal)).toBeUndefined();
    read.mockImplementationOnce(async () => { current = candidate(6); return grant; });
    expect(await readBatchFile(get, file, signal)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    current = candidate(5);
    read.mockResolvedValueOnce(grant).mockResolvedValueOnce({ status: 'available', bytes: new Uint8Array([1]) });
    expect(await readBatchFile(get, file, signal)).toBeUndefined();
    read.mockResolvedValueOnce(grant).mockImplementationOnce(async () => {
      current = candidate(6);
      return { status: 'available', bytes: new Uint8Array(3) };
    });
    expect(await readBatchFile(get, file, signal)).toBeUndefined();
  });

  it('C6/C7 Web 仅发送同源只读 POST，拒绝非二进制响应，区分网关故障与权限失效', async () => {
    vi.stubGlobal('electron', undefined);
    const grant = { status: 'available', ticket: 'once', expiresAt: Date.now() + 1000 };
    http.mockResolvedValueOnce(Response.json(candidate(5))).mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(new Response('abc')).mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 'unavailable' }, { status: 403 }));
    await start();
    expect(await readBatchFile(() => states[0]?.snapshot, file, new AbortController().signal)).toBeUndefined();
    await tick(6000);
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'unavailable']);
    for (const [url, init] of http.mock.calls) {
      expect(url).toBe('/api/collaboration/task-board/batch-progress');
      expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'manual' });
    }
    expect(http.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
      { action: 'progress', query }, { action: 'grant', query: { ...query, batchKey, ...file } }, { action: 'file', ticket: 'once' },
      { action: 'progress', query: { ...query, cursor: { batchKey, revision: 5 } } }, { action: 'progress', query },
    ]);
  });
});
