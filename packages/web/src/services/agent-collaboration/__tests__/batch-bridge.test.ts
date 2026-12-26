import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardApi, BoardRequestError, type BoardTask, type LaunchRequest } from '../board';
import { definitions } from '../definitions';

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
const retry = { action: 'retryTask', ...ref, workItemId: report.id, operationId: expect.any(String),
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
  it('C7 编辑器查询、发布和看板发起使用同一专用桥，Next 只读回查原运行', async () => {
    const signal = new AbortController().signal;
    const input = request();
    const target = { id: input.definitionId, version: input.version, name: '建模', deliveryCount: 3, publishedAt: '2026-12-25' };
    const published = { ...target, status: 'published', deliveries: data.workItems };
    dispatch.mockResolvedValueOnce({ status: 'capabilities', supportsForEach: true })
      .mockResolvedValueOnce({ status: 'published', data: published })
      .mockResolvedValueOnce({ status: 'launchable', data: [target] })
      .mockResolvedValueOnce(accepted);
    web.mockResolvedValueOnce(response());
    expect(await definitions.capabilities(signal)).toEqual({ supportsForEach: true });
    expect(await definitions.version(target.id, 'publish')).toEqual(published);
    expect(await boardApi.targets()).toEqual([target]);
    expect(await boardApi.launch(input)).toEqual(data);
    expect(dispatch.mock.calls).toEqual([
      [{ action: 'capabilities' }], [{ action: 'publish', id: target.id }], [{ action: 'launchable' }],
      [{ action: 'launch', ...input }],
    ]);
    expect(web.mock.calls).toEqual([[`${runs}?requestId=${input.requestId}`, { cache: 'no-store' }]]);
  });

  it('C6 桌面不采信缺失或异常能力，不跨通道发布，不丢失字段错误', async () => {
    const signal = new AbortController().signal;
    const issues = [{ path: 'deliveries[1].execution.mode', message: '当前运行端暂不支持按需并发' }];
    dispatch.mockResolvedValueOnce({ status: 'invalid', issues });
    await expect(definitions.version('drawing', 'publish')).rejects.toMatchObject({ issues });
    for (const reply of [
      undefined, { status: 'uncertain' }, { status: 'ordinary' }, { supportsForEach: true },
      { status: 'capabilities', supportsForEach: 'true' }, { status: 'rejected', code: 403 },
    ]) {
      dispatch.mockResolvedValue(reply);
      await expect(definitions.capabilities(signal)).resolves.toEqual({ supportsForEach: false });
      await expect(definitions.version('drawing', 'publish')).rejects.toThrow('未确认');
      await expect(boardApi.targets()).rejects.toThrow();
    }
    dispatch.mockRejectedValueOnce(new Error('PRIVATE'));
    await expect(definitions.version('drawing', 'publish')).rejects.toThrow('未确认');
    expect(web).not.toHaveBeenCalled();
  });

  it('已有人工验收交给桌面核对，只有明确的普通流程才走原 PATCH', async () => {
    const approvalReceipt = { operationId: '', decision: 'approve' };
    const reviewed = { ...data, revision: 11, workItems: [...data.workItems, { id: report.id, revision: 4, approvalReceipt }] };
    dispatch.mockResolvedValueOnce(accepted).mockResolvedValueOnce({ status: 'ordinary' });
    web.mockImplementationOnce(async () => {
      approvalReceipt.operationId = dispatch.mock.calls[0]![0].operationId;
      return response(reviewed);
    }).mockResolvedValueOnce(response({ ...data, workItems: [] }));
    expect(await boardApi.deliver(report, 'approve')).toEqual(reviewed);
    await boardApi.deliver(report, 'approve');
    const decision = { ...retry, action: 'decide', decision: 'approve' };
    expect(dispatch.mock.calls).toEqual([[decision], [decision]]);
    expect(web.mock.calls[0]).toEqual([`${runs}?definitionId=drawing&runId=run-1`, { cache: 'no-store' }]);
    expect(JSON.parse(String(web.mock.calls[1]![1].body))).toEqual(decision);
    dispatch.mockResolvedValueOnce(accepted);
    web.mockResolvedValueOnce(response(reviewed));
    await expect(boardApi.deliver(report, 'approve')).rejects.toMatchObject({ status: 503 });
    expect(web).toHaveBeenCalledTimes(3);
  });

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
    await expect(boardApi.deliver(report)).rejects.toMatchObject({ status: code,
      ...(code === 409 ? { message: expect.stringContaining('关闭详情后重新查看') } : {}) });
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

  it('桌面缺少专用桥时无法确认运行类型，不发起或推进', async () => {
    host.electron = { collaboration: {}, ipcRenderer: { invoke } };
    await expect(boardApi.launch(request())).rejects.toMatchObject({ status: 503 });
    await expect(boardApi.advance(ref)).rejects.toMatchObject({ status: 503 });
    expect(web).not.toHaveBeenCalled();
  });

  it('主进程确认普通单次后保留 HTTP 发起和推进', async () => {
    dispatch.mockResolvedValue({ status: 'ordinary' });
    const ordinary = { ...data, workItems: [] };
    web.mockImplementation(async () => response(ordinary));
    const input = request();
    await expect(boardApi.launch(input)).resolves.toEqual(ordinary);
    await expect(boardApi.advance(ref)).resolves.toEqual(ordinary);
    expect(web.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(String(init.body))])).toEqual([
      [runs, 'POST', { action: 'launch', ...input }], [runs, 'PATCH', { action: 'advance', ...ref }],
    ]);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});

const target = { ...ref, workItemId: 'run-1:model', itemId: `item-${'1'.repeat(64)}` };
const command = { ...target, attemptId: 'old', expectedItemRevision: 3, operationId: 'single' };
const retryItem = { ...command, action: 'retryItem' } as const;
const supplement = { ...command, action: 'supplementItem', reference: 'extra' } as const;
const cancel = { ...ref, action: 'cancel', expectedRunRevision: 6, operationId: 'stop' } as const;
const reconcile = { ...command, action: 'reconcile' } as const;
const queued = { ...target, status: 'queued', revision: 7, itemRevision: 4 };
const history = {
  ...target, status: 'available', ordinal: 3, itemRevision: 3, itemStatus: 'failed', stopped: false,
  attemptId: 'old', resumeAction: 'retryItem', attempts: [{ attemptId: 'old', confirmed: true, status: 'failed', reason: '导入失败' }],
};

describe('ACB.11-C1/C2/C5 受控单项桥', () => {
  it('桌面直传命令和历史定位，取消及核对沿用受理回执', async () => {
    dispatch.mockResolvedValueOnce(queued).mockResolvedValueOnce(history).mockResolvedValueOnce({ status: 'unavailable' })
      .mockResolvedValueOnce(accepted).mockResolvedValueOnce(accepted);
    await expect(boardApi.submitItem(supplement, 2)).resolves.toEqual(queued);
    await expect(boardApi.itemHistory(target)).resolves.toEqual(history);
    await expect(boardApi.itemHistory(target)).resolves.toEqual({ status: 'unavailable' });
    for (const input of [cancel, reconcile]) {
      await expect(boardApi.submitItem(input, 2)).resolves.toEqual({ status: 'accepted' });
    }
    const query = { action: 'itemHistory', ...target };
    expect(dispatch.mock.calls).toEqual([[supplement], [query], [query], [cancel], [reconcile]]);
    expect(web).not.toHaveBeenCalled();
  });

  it('Web 同源写入、历史仅 GET，保留控制命令原响应映射', async () => {
    delete host.electron;
    web.mockResolvedValueOnce(response(queued)).mockResolvedValueOnce(response(history))
      .mockResolvedValueOnce(response({ ...ref, revision: 7, stopRequestedAt: new Date().toISOString(), unconfirmedItems: 1 }))
      .mockResolvedValueOnce(response({ ...ref, revision: 8, itemStatus: 'unknown', itemRevision: 4 }));
    await expect(boardApi.submitItem(retryItem, 2)).resolves.toEqual(queued);
    await expect(boardApi.itemHistory(target)).resolves.toEqual(history);
    for (const input of [cancel, reconcile]) {
      await expect(boardApi.submitItem(input, 2)).resolves.toEqual({ status: 'accepted' });
    }
    expect(web.mock.calls.map(([url, init]) => [url, init.method, init.cache, init.redirect, init.body && JSON.parse(String(init.body))]))
      .toEqual([
        [runs, 'POST', 'no-store', 'error', retryItem],
        [`${runs}?${new URLSearchParams({ view: 'itemHistory', ...target })}`, 'GET', 'no-store', 'error', undefined],
        [runs, 'POST', 'no-store', 'error', cancel], [runs, 'POST', 'no-store', 'error', reconcile],
      ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([400, 403, 409, 503])('只传回受控错误码 %i', async code => {
    const reply = { status: 'rejected', code };
    dispatch.mockResolvedValue(reply);
    await expect(boardApi.submitItem(retryItem, 2)).resolves.toEqual(reply);
    await expect(boardApi.itemHistory(target)).resolves.toEqual(reply);
    delete host.electron;
    web.mockResolvedValue(response('PRIVATE', code));
    await expect(boardApi.submitItem(supplement, 2)).resolves.toEqual(reply);
    expect(web).toHaveBeenCalledOnce();
  });

  it('拒绝额外身份、路径及非法字段，未向任何通道发送', async () => {
    for (const value of [
      { ...supplement, userId: 'default' }, { ...supplement, reference: '/tmp/PRIVATE' }, { ...retryItem, force: true },
      { ...supplement, reference: undefined, note: ' ' }, { ...retryItem, expectedItemRevision: -1 },
    ]) { await expect(boardApi.submitItem(value, 2)).resolves.toEqual({ status: 'rejected', code: 400 }); }
    await expect(boardApi.itemHistory(command)).resolves.toEqual({ status: 'rejected', code: 400 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(web).not.toHaveBeenCalled();
  });

  it('不接受错项、错误代次、额外私有字段、跨域回执和不匹配的操作权限', async () => {
    for (const wrong of [
      { ...queued, itemRevision: 3 }, { ...queued, workItemId: 'other' }, { ...queued, itemId: `item-${'2'.repeat(64)}` },
      { ...queued, runId: 'other' }, { ...queued, sessionId: 'PRIVATE' }, accepted, { status: 'ordinary' },
    ]) {
      dispatch.mockResolvedValueOnce(wrong);
      await expect(boardApi.submitItem(supplement, 2)).resolves.toEqual({ status: 'uncertain' });
    }
    for (const wrong of [
      { ...history, definitionId: 'other' }, { ...history, itemId: `item-${'2'.repeat(64)}` },
      { ...history, stopped: true }, { ...history, attemptId: 'other' }, { ...history, attempts: [...history.attempts, ...history.attempts] },
      { ...history, resumeAction: 'supplementItem' }, { ...history, note: 'PRIVATE' }, { ...history, itemStatus: 'unknown' },
    ]) {
      dispatch.mockResolvedValueOnce(wrong);
      await expect(boardApi.itemHistory(target)).resolves.toEqual({ status: 'uncertain' });
    }
    dispatch.mockResolvedValueOnce({ ...accepted, definitionVersion: 1 }).mockResolvedValueOnce({ ...accepted, runId: 'other' });
    await expect(boardApi.submitItem(cancel, 2)).resolves.toEqual({ status: 'uncertain' });
    await expect(boardApi.submitItem(reconcile, 2)).resolves.toEqual({ status: 'uncertain' });
    expect(web).not.toHaveBeenCalled();
  });

  it('桥丢失、超时、普通或未决回执均不回退 HTTP 或重发', async () => {
    host.electron = {};
    await expect(boardApi.submitItem(supplement, 2)).resolves.toEqual({ status: 'rejected', code: 503 });
    await expect(boardApi.itemHistory(target)).resolves.toEqual({ status: 'rejected', code: 503 });
    host.electron = { collaboration: { dispatchStandaloneBatch: dispatch } };
    dispatch.mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValueOnce({ status: 'ordinary' })
      .mockResolvedValueOnce({ status: 'uncertain' });
    for (const input of [supplement, cancel, retryItem]) {
      await expect(boardApi.submitItem(input, 2)).resolves.toEqual({ status: 'uncertain' });
    }
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<typeof queued>();
      dispatch.mockReturnValueOnce(gate.promise);
      const lost = boardApi.submitItem(retryItem, 2);
      await vi.advanceTimersByTimeAsync(30000);
      await expect(lost).resolves.toEqual({ status: 'uncertain' });
      gate.resolve(queued);
    } finally { vi.useRealTimers(); }
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(web).not.toHaveBeenCalled();
  });
});
