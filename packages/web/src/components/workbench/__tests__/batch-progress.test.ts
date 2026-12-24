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
const missing = { itemId: items[18]!.itemId, ordinal: 19, status: 'needs_input' } as const;
const failed = { itemId: items[19]!.itemId, ordinal: 20, status: 'failed' } as const;
const stage = { roundId: 'd'.repeat(64), stopped: false, issues: [missing, failed] };
const settled: BatchSnapshot = {
  ...initial, revision: 64, stage,
  counts: { ...initial.counts, pending: 0, submitted: 18, needs_input: 1, failed: 1 },
  items: items.map(item => {
    const issue = stage.issues.find(entry => entry.itemId === item.itemId);
    if (issue) { return { ...item, revision: 5, status: issue.status }; }
    const digest = item.itemId.slice(5);
    const artifact = { ref: `file-${digest}`, digest, displayName: `${item.ordinal}.bin`, bytes: 3 };
    return { ...item, revision: 5, attemptId: `try-${item.ordinal}`, status: 'submitted', reviewState: 'candidate',
      artifactRefs: [artifact.ref], artifacts: [artifact] };
  }),
};
const running = { ...items[19]!, status: 'running', revision: 4, attemptId: 'try-20' } as const;
const beforeLast: BatchSnapshot = {
  ...initial, revision: 63, items: [...settled.items.slice(0, -1), running],
  counts: { ...settled.counts, failed: 0, running: 1 },
};
const lastDelta = { ...settled, mode: 'delta', baseRevision: 63, items: [settled.items[19]] };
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
  it('C3/C4 最后一行增量携带整批 18/1/1 统计，空增量和断线重连保留同一轮', async () => {
    const empty = { ...lastDelta, revision: 65, baseRevision: 64, items: [] };
    read.mockResolvedValueOnce(beforeLast).mockResolvedValueOnce(lastDelta).mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, baseRevision: 65 }).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...settled, revision: 65 });
    await start();
    await tick();
    expect(states[1]).toMatchObject({ status: 'available', snapshot: settled, change: lastDelta });
    await tick();
    const latest = { ...settled, revision: 65 };
    expect(states[2]).toMatchObject({ status: 'available', snapshot: latest, change: empty });
    await tick(9000);
    expect(states.map(state => state.status)).toEqual(['available', 'available', 'available', 'disconnected', 'available']);
    expect(states.at(-1)).toMatchObject({ status: 'available', snapshot: latest, change: latest });
    expect(read.mock.calls.at(-1)).toEqual([{ action: 'progress', query }]);
    for (const [command] of read.mock.calls) { expect(command).toMatchObject({ action: 'progress' }); }
  });

  it('C3/C4 重试清除旧轮次，迟到的旧统计不会覆盖新尝试，结束后接收新轮次', async () => {
    const retry = { ...running, revision: 6, attemptId: 'retry' };
    const next = { ...stage, roundId: 'e'.repeat(64) };
    read.mockResolvedValueOnce(settled)
      .mockResolvedValueOnce({ ...beforeLast, mode: 'delta', revision: 65, baseRevision: 64, items: [retry] })
      .mockResolvedValueOnce(lastDelta)
      .mockResolvedValueOnce({ ...lastDelta, revision: 66, baseRevision: 65, stage: next,
        items: [{ ...retry, revision: 7, status: 'failed' }] });
    await start();
    expect(states[0]?.snapshot?.stage).toEqual(stage);
    await tick(6000);
    expect(states).toHaveLength(2);
    expect(states[1]?.snapshot).not.toHaveProperty('stage');
    expect(states[1]).not.toHaveProperty('change.stage');
    expect(states[1]?.snapshot?.items[19]).toEqual(retry);
    await tick();
    expect(states[2]?.snapshot?.stage).toEqual(next);
  });

  it('C3/C4 兼容缺省统计的旧宿主，同版空增量可补齐统计，重连和后续空增量不得继承旧值', async () => {
    const legacy = { ...initial, revision: 64, items: settled.items, counts: settled.counts };
    const heartbeat = { ...lastDelta, baseRevision: 64, items: [] };
    read.mockResolvedValueOnce(legacy).mockResolvedValueOnce(heartbeat)
      .mockResolvedValueOnce(legacy).mockResolvedValueOnce({ ...heartbeat, revision: 65 })
      .mockResolvedValueOnce({ ...legacy, mode: 'delta', baseRevision: 65, revision: 66, items: [] });
    await start();
    expect(states[0]?.snapshot).toEqual(legacy);
    await tick();
    expect(states.at(-1)?.snapshot?.stage).toEqual(stage);
    window.dispatchEvent(new Event('online'));
    await tick(0);
    expect(states.at(-1)?.snapshot).toStrictEqual(legacy);
    await tick();
    expect(states.at(-1)?.snapshot?.stage).toEqual(stage);
    await tick();
    expect(states.at(-1)?.snapshot).toStrictEqual({ ...legacy, revision: 66 });
  });

  it.each([
    null, { ...stage, roundId: 'z'.repeat(64) }, { ...stage, roundId: 'a'.repeat(63) }, { ...stage, stopped: 1 },
    { ...stage, issues: null }, { ...stage, issues: [missing] }, { ...stage, issues: [missing, missing, failed] },
    { ...stage, issues: [failed, missing] }, { ...stage, issues: [missing, missing] },
    { ...stage, issues: [{ ...missing, status: 'unknown' }, failed] },
    { ...stage, issues: [{ ...missing, itemId: failed.itemId }, failed] },
    { ...stage, issues: [{ ...missing, ordinal: 18 }, failed] },
    { ...stage, issues: [{ ...missing, status: 'failed' }, failed] },
    { ...stage, source: 'private-source' }, { ...stage, issues: [missing, { ...failed, reason: 'private-reason' }] },
  ])('C4 拒绝非法、越界或与全量行矛盾的阶段统计 %#', async invalid => {
    read.mockResolvedValueOnce({ ...settled, stage: invalid });
    await start();
    expect(states).toEqual([{ status: 'unavailable' }]);
  });

  it.each(['pending', 'running', 'unknown'])('C4 仍有 %s 项时即使停止也不接受阶段统计', async status => {
    read.mockResolvedValueOnce({ ...beforeLast, counts: { ...beforeLast.counts, running: 0, [status]: 1 },
      items: [...beforeLast.items.slice(0, -1), { ...running, status }],
      stage: { ...stage, stopped: true, issues: [missing] } });
    await start();
    expect(states).toEqual([{ status: 'unavailable' }]);
  });

  it('C3/C4 同一增量重复替换末行时不向页面转发中间尝试', async () => {
    read.mockResolvedValueOnce(beforeLast)
      .mockResolvedValueOnce({ ...lastDelta, items: [{ ...running, revision: 5 }, { ...settled.items[19], revision: 6 }] })
      .mockResolvedValueOnce(settled);
    await start();
    await tick();
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available']);
    expect(states[2]).toMatchObject({ snapshot: settled, change: settled });
  });

  it.each([{ roundId: 'f'.repeat(64) }, { stopped: true }])('C3/C4 全部提交后同版空增量不能篡改本轮统计 %o', async patch => {
    const complete = { ...settled, items: settled.items.slice(0, 18), stage: { ...stage, issues: [] },
      counts: { ...settled.counts, total: 18, needs_input: 0, failed: 0 } };
    read.mockResolvedValueOnce(complete)
      .mockResolvedValueOnce({ ...complete, mode: 'delta', baseRevision: 64, items: [], stage: { ...complete.stage, ...patch } })
      .mockResolvedValueOnce(complete);
    await start();
    await tick();
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available']);
    expect(states[2]?.snapshot).toEqual(complete);
  });

  it('C4 增量漏报未变化的问题行时重取全量，空增量矛盾且重建失败则安全退出', async () => {
    const incomplete = { ...stage, issues: [failed] };
    read.mockResolvedValueOnce(beforeLast).mockResolvedValueOnce({ ...lastDelta, stage: incomplete })
      .mockResolvedValueOnce(settled).mockResolvedValueOnce({ ...lastDelta, baseRevision: 64, items: [], stage: incomplete })
      .mockResolvedValueOnce({ ...settled, stage: incomplete });
    await start();
    await tick(6000);
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'available', 'disconnected', 'unavailable']);
    expect(states[2]?.snapshot?.stage).toEqual(stage);
    expect(read.mock.calls[2]).toEqual([{ action: 'progress', query }]);
    expect(read.mock.calls[4]).toEqual([{ action: 'progress', query }]);
  });

  it('C4 取消必须标为已停止，停止标记也可在没有取消项时出现', async () => {
    const issue = { ...failed, status: 'canceled' };
    read.mockResolvedValueOnce({ ...settled, stage: { ...stage, stopped: true } })
      .mockResolvedValueOnce({ ...settled, revision: 65, counts: { ...settled.counts, failed: 0, canceled: 1 },
        items: [...settled.items.slice(0, -1), { ...items[19], revision: 6, status: 'canceled' }],
        stage: { ...stage, issues: [missing, issue] } })
      .mockResolvedValueOnce({ status: 'unavailable' });
    await start();
    expect(states[0]?.snapshot?.stage?.stopped).toBe(true);
    await tick();
    expect(states.map(state => state.status)).toEqual(['available', 'disconnected', 'unavailable']);
  });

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
