import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardApi, BoardRequestError, type BoardTask, type LaunchRequest } from '../board';

const host = window as Window & { electron?: unknown };
const dispatch = vi.fn();
const invoke = vi.fn();
const web = vi.fn<[string, RequestInit], Promise<Response>>();
const runs = '/api/agent-collaborations/runs';
const ref = { definitionId: 'drawing', runId: 'run-1' };
const request = (): LaunchRequest => ({ definitionId: ref.definitionId, version: 2, message: '建模', requestId: crypto.randomUUID() });
const accepted = { status: 'accepted', ...ref, definitionVersion: 2 };
const report: BoardTask = {
  id: 'run-1:report', source: 'standalone', title: '汇总', description: '', projectName: '建模',
  status: 'revision', sessionId: 'PRIVATE', runId: ref.runId, createdAt: '2026-12-25', artifacts: [], dataChanges: [],
  standalone: { definitionId: ref.definitionId, requestId: 'request', workItemRevision: 3, runRevision: 10,
    artifactName: '汇总', criteria: [], upstream: ['模型'], downstream: [] },
};
const retry = { action: 'retrySummary', ...ref, workItemId: report.id, operationId: expect.any(String),
  expectedRunRevision: 10, expectedWorkItemRevision: 3 };
const data = {
  runId: ref.runId, scope: { kind: 'agent-collaboration', definitionId: ref.definitionId }, definitionVersion: 2,
  operations: [], workItems: [{ execution: { mode: 'forEach', maxConcurrency: 4 } }],
};
const response = (body: unknown = data, status = 200): Response => new Response(JSON.stringify({ data: body }), { status });
const extra = { private: 'PRIVATE', supportsForEach: true, action: 'execute' };

beforeEach(() => {
  host.electron = { collaboration: { dispatchStandaloneBatch: dispatch }, ipcRenderer: { invoke } };
  vi.stubGlobal('fetch', web);
});

afterEach(() => {
  expect(invoke).not.toHaveBeenCalled();
  delete host.electron;
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('看板后台命令的专用桌面桥', () => {
  it('只发送约定字段，按请求和运行分别只读核对，不转发原始账本', async () => {
    dispatch.mockResolvedValue(accepted);
    web.mockImplementation(async () => response());
    const input = request();
    await expect(boardApi.launch({ ...input, ...extra })).resolves.toEqual(data);
    await expect(boardApi.advance({ ...ref, ...extra })).resolves.toEqual(data);
    await expect(boardApi.lookup(input.requestId)).resolves.toEqual(data);
    expect(dispatch.mock.calls).toEqual([[{ action: 'launch', ...input }], [{ action: 'advance', ...ref }]]);
    expect(web.mock.calls).toEqual([
      [`${runs}?requestId=${input.requestId}`, { cache: 'no-store' }],
      [`${runs}?definitionId=drawing&runId=run-1`, { cache: 'no-store' }],
      [`${runs}?requestId=${input.requestId}`, { cache: 'no-store' }],
    ]);
  });

  it.each([400, 403, 409, 503])('保留明确的拒绝分类 %i，不自动走 HTTP', async code => {
    dispatch.mockResolvedValue({ status: 'rejected', code });
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: code });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: code });
    await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: code });
    expect(web).not.toHaveBeenCalled();
  });

  it.each([
    undefined, null, { status: 'uncertain' }, { status: 'ordinary', ledger: 'PRIVATE' },
    { status: 'rejected', code: 404 }, { ...accepted, ledger: 'PRIVATE' }, { ...accepted, definitionId: 'another' },
  ])('未决或异常返回 %j 不重发', async reply => {
    dispatch.mockResolvedValue(reply);
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: 503 });
    expect(web).not.toHaveBeenCalled();
  });

  it('汇总重试只有明确的普通运行答复可回退，保留同一个操作号', async () => {
    dispatch.mockResolvedValue({ status: 'ordinary' });
    const ordinary = { ...data, workItems: [] };
    web.mockResolvedValueOnce(response(ordinary));
    await expect(boardApi.deliver(report)).resolves.toEqual(ordinary);
    expect(dispatch.mock.calls).toEqual([[retry]]);
    expect(web).toHaveBeenCalledOnce();
    const [url, init] = web.mock.calls[0]!;
    expect([url, init.method, JSON.parse(String(init.body))]).toEqual([runs, 'PATCH', {
      ...ref, action: 'execute', workItemId: report.id, operationId: dispatch.mock.calls[0]![0].operationId,
    }]);
  });

  it('桌面桥缺失、重试应答丢失和核对失败都不跨通道派发', async () => {
    dispatch.mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValueOnce({ ...accepted, runId: 'other' })
      .mockResolvedValueOnce(accepted);
    web.mockResolvedValueOnce(response(null, 404));
    for (let i = 0; i < 3; i++) {
      await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('PRIVATE') });
    }
    host.electron = { collaboration: {}, ipcRenderer: { invoke } };
    await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: 503 });
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(web.mock.calls).toEqual([[`${runs}?definitionId=drawing&runId=run-1`, { cache: 'no-store' }]]);
  });

  it('Web 重试未确认或拒绝时不会再发普通命令', async () => {
    delete host.electron;
    web.mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValueOnce(response({ status: 'ordinary' }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'ordinary' }), { status: 409 }));
    for (const status of [503, 503, 409]) {
      await expect(boardApi.deliver(report)).rejects.toMatchObject({ status, message: expect.not.stringContaining('PRIVATE') });
    }
    expect(web).toHaveBeenCalledTimes(3);
    for (const [url, init] of web.mock.calls) {
      expect([url, init.method, JSON.parse(String(init.body))]).toEqual([runs, 'POST', retry]);
    }
  });

  it('受理后只读核对原汇总节点，缺失目标或仍是原版本都不能当作重试成功', async () => {
    dispatch.mockResolvedValue(accepted);
    for (const snapshot of [
      data, { ...data, revision: 13, workItems: [...data.workItems, { id: report.id, revision: 3 }] },
    ]) {
      web.mockResolvedValueOnce(response(snapshot));
      await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: 503 });
    }
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(web.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it('IPC 失败或定位冲突不会把错误内容提供给界面，也不切换执行端', async () => {
    dispatch.mockRejectedValueOnce(new BoardRequestError('PRIVATE', 404))
      .mockResolvedValueOnce({ ...accepted, definitionVersion: 1 })
      .mockResolvedValueOnce({ ...accepted, runId: 'other' });
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: 503, message: expect.not.stringContaining('PRIVATE') });
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: 503 });
    expect(web).not.toHaveBeenCalled();
  });

  it.each([
    { ...data, runId: 'other' }, { ...data, definitionVersion: 1 },
    { ...data, scope: { ...data.scope, definitionId: 'other' } }, { ...data, workItems: [] },
    { ...data, scope: { ...data.scope, kind: 'project' } },
  ])('只读结果必须绑定原始受理回执，核对失败不降级 %j', async wrong => {
    const input = request();
    dispatch.mockResolvedValue(accepted);
    web.mockImplementation(async () => response(wrong));
    await expect(boardApi.launch(input)).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.lookup(input.requestId)).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: 503 });
    web.mockResolvedValueOnce(response());
    await expect(boardApi.lookup(input.requestId)).resolves.toEqual(data);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(web.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it('发送未完成和已受理后的 404 均不能解锁重发', async () => {
    const input = request();
    const gate = Promise.withResolvers<typeof accepted>();
    dispatch.mockReturnValue(gate.promise);
    web.mockImplementation(async () => response(null, 404));
    const sending = boardApi.launch(input);
    await expect(boardApi.lookup(input.requestId)).rejects.toMatchObject({ status: 503 });
    gate.resolve(accepted);
    await expect(sending).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.lookup(input.requestId)).rejects.toMatchObject({ status: 503 });
    web.mockResolvedValueOnce(response());
    await expect(boardApi.lookup(input.requestId)).resolves.toEqual(data);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(web.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it('刷新后仍按原回执核对，成功后移除暂存定位', async () => {
    const input = request();
    const key = `originos:board:accepted:${input.requestId}`;
    sessionStorage.setItem(key, JSON.stringify(accepted));
    web.mockResolvedValueOnce(response(null, 404)).mockResolvedValueOnce(response());
    await expect(boardApi.lookup(input.requestId)).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.launch(input)).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.lookup(input.requestId)).resolves.toEqual(data);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(web.mock.calls.every(([, init]) => !init.method)).toBe(true);
  });

  it.each(['absent', 'ordinary'])('普通单次命令保留 HTTP 发起和推进，环境 %s', async mode => {
    if (mode === 'absent') { host.electron = { collaboration: {}, ipcRenderer: { invoke } }; }
    dispatch.mockResolvedValue({ status: 'ordinary' });
    const ordinary = { ...data, workItems: [] };
    web.mockImplementation(async () => response(ordinary));
    const input = request();
    await expect(boardApi.launch(input)).resolves.toEqual(ordinary);
    await expect(boardApi.advance(ref)).resolves.toEqual(ordinary);
    expect(web.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(String(init.body))])).toEqual([
      [runs, 'POST', { action: 'launch', ...input }], [runs, 'PATCH', { action: 'advance', ...ref }],
    ]);
    expect(dispatch).toHaveBeenCalledTimes(mode === 'absent' ? 0 : 2);
  });
});
