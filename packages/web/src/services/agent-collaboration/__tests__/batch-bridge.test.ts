import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardApi, BoardRequestError, type LaunchRequest } from '../board';

const host = window as Window & { electron?: unknown };
const dispatch = vi.fn();
const invoke = vi.fn();
const web = vi.fn<[string, RequestInit], Promise<Response>>();
const runs = '/api/agent-collaborations/runs';
const ref = { definitionId: 'drawing', runId: 'run-1' };
const request = (): LaunchRequest => ({ definitionId: ref.definitionId, version: 2, message: '建模', requestId: crypto.randomUUID() });
const accepted = { status: 'accepted', ...ref, definitionVersion: 2 };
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
    expect(web).not.toHaveBeenCalled();
  });

  it.each([
    undefined, null, { status: 'uncertain' }, { status: 'ordinary', ledger: 'PRIVATE' },
    { status: 'rejected', code: 404 }, { ...accepted, ledger: 'PRIVATE' }, { ...accepted, definitionId: 'another' },
  ])('未决或异常返回 %j 不重发', async reply => {
    dispatch.mockResolvedValue(reply);
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: 503 });
    expect(web).not.toHaveBeenCalled();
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
