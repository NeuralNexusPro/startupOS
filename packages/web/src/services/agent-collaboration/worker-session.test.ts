import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  boardApi, createWorkerSessionReader, workerSessionSelection,
  type BoardTask, type WorkerSessionEvent, type WorkerSessionPreview, type WorkerSessionState,
} from './board';

import type { StandaloneWorkerSessionResult } from '@originos/core/modules/collaboration-runtime/facade';

type Page = Extract<StandaloneWorkerSessionResult, { status: 'available' }>;
const scope = { definitionId: 'drawings', runId: 'run1', workItemId: 'work:1', attemptId: 'claim:2' };
const agent = { agentId: 'artist', agentType: 'assistant' } as const;
const sessionId = 'acb-12345678901234567890123456789012';
const selection = { ...scope, ...agent, expectedSessionId: sessionId };
const session = { ...agent, status: 'available', sessionId, attemptId: scope.attemptId } as const;
const task: BoardTask = {
  id: scope.workItemId, source: 'standalone', title: '同名图纸', description: '', projectName: '建模',
  status: 'running', sessionId: scope.runId, runId: scope.runId, assignedTo: agent.agentId, createdAt: '2026-12-24',
  artifacts: [], dataChanges: [], executionSession: { ...session, previousAttemptIds: ['claim:1'] },
  standalone: { definitionId: scope.definitionId, workItemRevision: 2, runRevision: 5,
    artifactName: '模型', criteria: [], upstream: [], downstream: [] },
};
const preview: WorkerSessionPreview = {
  version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-model', action: 'open',
  source: { sessionId, toolCallId: 'build-1', toolName: 'build_model' },
  view: {
    kind: 'artifact', viewId: 'viewer', title: '模型',
    artifact: { artifactId: 'model', mediaType: 'model/gltf-binary', projectId: 'a', buildId: 'original' },
    url: `/api/sandbox/apps/agents/artist/viewer?project=a&build=original&artifact=model&session=${sessionId}`,
  },
};
const tool = {
  type: 'tool', toolCallId: 'build-1', toolName: 'build_model', state: 'completed',
  sequence: 2, timestamp: 102, presentation: preview,
} as const;
const message = (sequence: number, content = `消息${sequence}`): WorkerSessionEvent => ({
  sequence, timestamp: 100 + sequence, type: 'message', role: 'assistant', content,
});
const page: Page = { status: 'available', scope, executionSession: session, nextCursor: 2,
  events: [message(1), tool], truncated: false };
const denied = { status: 'unavailable' };
const response = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const web = vi.fn<[string, RequestInit], Promise<Response>>();
const desktop = vi.fn();
const invoke = vi.fn();
const host = window as Window & { electron?: unknown };
const states: WorkerSessionState[] = [];
const collect = (state: WorkerSessionState): void => { states.push(state); };
const latest = (): WorkerSessionState => states.at(-1)!;
const tick = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };
let reader = createWorkerSessionReader();

function installBridge(): void {
  host.electron = { collaboration: { readStandaloneWorkerSession: desktop }, ipcRenderer: { invoke }, assistantWindow: { invoke } };
}

function expectEmpty(status: 'loading' | 'unavailable', error?: string): void {
  expect(latest()).toEqual({ status, scope: expect.any(Object), events: [], nextCursor: 0, truncated: false,
    ...(error ? { error } : {}) });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  vi.stubGlobal('fetch', web);
  reader = createWorkerSessionReader();
});

afterEach(() => {
  reader.cancel();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  delete host.electron;
  states.length = 0;
});

describe('ACB.6-C1/C4 · task board worker session selection', () => {
  it('keeps the run ID out of the session binding and uses only verified attempts', () => {
    expect(workerSessionSelection(task)).toEqual(selection);
    expect(workerSessionSelection(task, 'claim:1')).toEqual({ ...scope, ...agent, attemptId: 'claim:1' });
    expect(workerSessionSelection(task, 'unknown')).toBeUndefined();
    expect(workerSessionSelection({ ...task, source: 'supervisor' })).toBeUndefined();
    expect(workerSessionSelection({ ...task, executionSession: undefined })).toBeUndefined();
    expect(workerSessionSelection({ ...task, assignedTo: 'other' })).toBeUndefined();
    for (const change of [{ status: 'starting' }, { status: 'unavailable' }, { sessionId: undefined },
      { sessionId: task.runId }] as const) {
      expect(workerSessionSelection({ ...task, executionSession: { ...session, ...change } })).toBeUndefined();
    }
    expect(web).not.toHaveBeenCalled();
  });

  it('does not subscribe to worker history on an ordinary project board read', async () => {
    installBridge();
    web.mockResolvedValueOnce(response({ projects: [] }));
    expect(await boardApi.projection({ projectId: 'a b' })).toEqual({ projects: [] });
    expect(web.mock.calls).toEqual([['/api/collaboration/task-board?projectId=a+b', { cache: 'no-store' }]]);
    expect(desktop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses only encoded GET locators and reads direct public results without any command or model requests', async () => {
    const target = { ...scope, workItemId: 'work:+&1', itemId: '图 1&after=9' };
    const input = { ...selection, ...target, userId: 'forged', sessionId: 'foreign', after: -1, authorization: 'secret' };
    const result = { ...page, scope: target, executionSession: { ...session, itemId: target.itemId } };
    web.mockResolvedValueOnce(response(result)).mockResolvedValueOnce(response({ ...result, events: [] }));
    const stop = reader.subscribe(input, collect);
    expectEmpty('loading');
    await tick(3000);
    expect(latest()).toMatchObject({ ...result, preview });
    expect(states).toHaveLength(2);
    stop();
    await tick(30000);
    expect(web).toHaveBeenCalledTimes(2);
    for (const [index, [url, init]] of web.mock.calls.entries()) {
      expect(url).toContain('/api/collaboration/task-board/worker-session?');
      expect(url).toContain('workItemId=work%3A%2B%261');
      const params = new URL(url, location.origin).searchParams;
      expect(Object.fromEntries(params)).toEqual({ ...target, after: index ? '2' : '0' });
      expect(params.size).toBe(6);
      expect(init).toEqual({ method: 'GET', cache: 'no-store', redirect: 'manual', signal: expect.any(AbortSignal) });
    }
  });
});

describe('ACB.6-C1/C3 · viewer lifetime and cursor recovery', () => {
  it('retains the first disconnection time, retries at the last cursor and merges replayed events once', async () => {
    web.mockResolvedValueOnce(response(page)).mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(response({}, 503)).mockResolvedValueOnce(response({
        ...page, events: [message(4), tool, message(3), message(3)], nextCursor: 4, truncated: true,
      }));
    reader.subscribe(selection, collect);
    await tick(6000);
    expect(latest()).toMatchObject({ status: 'disconnected', error: 'disconnected', lastUpdatedAt: 10000,
      disconnectedAt: 13000, nextCursor: 2, preview, events: page.events });
    const originalPreview = latest().preview;
    reader.reconnect();
    reader.reconnect();
    await tick();
    expect(latest()).toMatchObject({ status: 'available', nextCursor: 4, truncated: true, preview });
    expect(latest().disconnectedAt).toBeUndefined();
    expect(latest().error).toBeUndefined();
    expect(latest().events).toEqual([message(1), tool, message(3), message(4)]);
    expect(latest().preview).toBe(originalPreview);
    expect(web.mock.calls.map(([url]) => new URL(url, location.origin).searchParams.get('after'))).toEqual(['0', '2', '2', '2']);
  });

  it('bounds history to 200 events and removes expired preview references', async () => {
    const events = Array.from({ length: 200 }, (_, index) => message(index + 3));
    web.mockResolvedValueOnce(response(page)).mockResolvedValueOnce(response({ ...page, events, nextCursor: 202 }));
    reader.subscribe(selection, collect);
    await tick(3000);
    expect(latest()).toMatchObject({ nextCursor: 202, events, truncated: true });
    expect(latest().preview).toBeUndefined();
  });

  it('drops a late same-name attempt, invalidates old cleanup and cancels the pending Web read on close', async () => {
    const late = Promise.withResolvers<Response>();
    const closing = Promise.withResolvers<Response>();
    const next = { ...scope, runId: 'run2', attemptId: 'claim:1' };
    web.mockResolvedValueOnce(response(page)).mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(response({ ...page, scope: next, events: [message(1, '第二张图')], nextCursor: 1,
        executionSession: { ...session, attemptId: next.attemptId, sessionId: 'second' } }))
      .mockReturnValueOnce(closing.promise);
    const stop = reader.subscribe(selection, collect);
    await tick(3000);
    expect(latest().preview).toEqual(preview);
    reader.subscribe({ ...next, ...agent }, collect);
    expectEmpty('loading');
    expect(web.mock.calls[1]?.[1].signal?.aborted).toBe(true);
    stop();
    await tick();
    expect(latest()).toMatchObject({ status: 'available', scope: next, events: [message(1, '第二张图')] });
    expect(latest().preview).toBeUndefined();
    expect(web.mock.calls[2]?.[0]).toContain('after=0');
    late.resolve(response(page));
    await tick(3000);
    reader.cancel();
    expect(web.mock.calls[3]?.[1].signal?.aborted).toBe(true);
    closing.resolve(response(denied, 403));
    await tick(30000);
    expect(states).toHaveLength(4);
    expect(latest().scope).toEqual(next);
    expect(web).toHaveBeenCalledTimes(4);
  });

  it('aborts a stalled request, reconnects automatically and ignores the late body', async () => {
    const stalled = Promise.withResolvers<Response>();
    web.mockReturnValueOnce(stalled.promise).mockResolvedValueOnce(response(page));
    reader.subscribe(selection, collect);
    await tick(15000);
    expect(web.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(latest().status).toBe('disconnected');
    await tick(3000);
    stalled.resolve(response(denied));
    await tick();
    expect(latest()).toMatchObject({ status: 'available', preview });
    expect(web).toHaveBeenCalledTimes(2);
  });
});

describe('ACB.6-C3/C5 · dedicated Electron bridge', () => {
  it('pins the first historical session and clears a changed binding without using Web or generic IPC', async () => {
    installBridge();
    const input = { ...scope, ...agent, userId: 'private', sessionId: 'forged', after: 99 };
    desktop.mockResolvedValueOnce(page).mockResolvedValueOnce({ ...page, executionSession: { ...session, sessionId: 'other' } });
    reader.subscribe(input, collect);
    await tick();
    expect(latest().preview).toEqual(preview);
    await tick(3000);
    expectEmpty('unavailable', 'mismatch');
    expect(desktop.mock.calls).toEqual([[{ ...scope, after: 0 }], [{ ...scope, after: 2 }]]);
    expect(invoke).not.toHaveBeenCalled();
    expect(web).not.toHaveBeenCalled();
  });

  it('drops delayed IPC replies even when a viewer reselects the same locator', async () => {
    installBridge();
    const late = Promise.withResolvers<Page>();
    desktop.mockReturnValueOnce(late.promise).mockResolvedValueOnce(denied);
    reader.subscribe(selection, collect);
    reader.subscribe(selection, collect);
    await tick();
    late.resolve(page);
    await tick(30000);
    expectEmpty('unavailable', 'unavailable');
    expect(states).toHaveLength(3);
    expect(desktop).toHaveBeenCalledTimes(2);
  });

  it('reads the selected item in a separate viewer without cancelling the previous attempt in another window', async () => {
    installBridge();
    const other = createWorkerSessionReader();
    const target = { ...scope, itemId: 'item:2' };
    const history = workerSessionSelection(task, 'claim:1')!;
    const priorScope = { ...scope, attemptId: history.attemptId };
    const prior = { ...page, scope: priorScope, events: [message(1, '首次失败')], nextCursor: 1,
      executionSession: { ...session, attemptId: history.attemptId, sessionId: 'first' } };
    const item = { ...page, scope: target, executionSession: { ...session, itemId: target.itemId } };
    const otherStates: WorkerSessionState[] = [];
    desktop.mockResolvedValueOnce(prior).mockResolvedValueOnce(item).mockResolvedValueOnce({ ...prior, events: [] });
    reader.subscribe(history, collect);
    const close = other.subscribe({ ...selection, ...target }, state => otherStates.push(state));
    await tick();
    close();
    await tick(3000);
    expect(otherStates.at(-1)).toMatchObject({ scope: target, preview });
    expect(latest()).toMatchObject({ scope: priorScope, events: prior.events });
    expect(latest().preview).toBeUndefined();
    expect(desktop.mock.calls).toEqual([[{ ...priorScope, after: 0 }], [{ ...target, after: 0 }], [{ ...priorScope, after: 1 }]]);
    expect(web).not.toHaveBeenCalled();
  });

  it('does not fall back to HTTP when the Electron preload did not initialize', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Electron/42.7.0' });
    reader.subscribe(selection, collect);
    await tick();
    expectEmpty('unavailable', 'unavailable');
    expect(web).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'rejected', 'missing'])('fails closed on %s after an authorized read', async kind => {
    installBridge();
    desktop.mockResolvedValueOnce(page);
    reader.subscribe(selection, collect);
    await tick();
    expect(latest().preview).toEqual(preview);
    if (kind === 'missing') { delete host.electron; }
    if (kind === 'rejected') { desktop.mockRejectedValueOnce(new Error('sensitive IPC error')); }
    if (kind === 'unavailable') { desktop.mockResolvedValueOnce(denied); }
    await tick(3000);
    expectEmpty('unavailable', 'unavailable');
    reader.reconnect();
    await tick(30000);
    expect(desktop).toHaveBeenCalledTimes(kind === 'missing' ? 1 : 2);
    expect(invoke).not.toHaveBeenCalled();
    expect(web).not.toHaveBeenCalled();
  });
});

describe('ACB.6-C5 · authorization and receipt checks', () => {
  it('does not accept an envelope or an HTTP refusal carrying an otherwise valid page', async () => {
    web.mockResolvedValueOnce(response({ data: page })).mockResolvedValueOnce(response(page, 403));
    for (let i = 0; i < 2; i++) {
      reader.subscribe(selection, collect);
      await tick();
      expectEmpty('unavailable', 'unavailable');
    }
  });

  it.each([200, 400, 401, 403, 404, 500])('clears all state on HTTP %s with unavailable, including after a disconnect', async status => {
    web.mockResolvedValueOnce(response(page)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(response(denied, status));
    reader.subscribe(selection, collect);
    await tick(3000);
    expect(latest().preview).toEqual(preview);
    await tick(3000);
    expectEmpty('unavailable', 'unavailable');
    reader.reconnect();
    await tick(30000);
    expect(web).toHaveBeenCalledTimes(3);
  });

  it.each([
    ...['definitionId', 'runId', 'workItemId', 'attemptId', 'itemId'].map(key =>
      [`scope.${key}`, { scope: { ...scope, [key]: 'foreign' } }] as const),
    ...['agentId', 'agentType', 'sessionId', 'attemptId', 'itemId', 'status'].map(key =>
      [`executionSession.${key}`, { executionSession: { ...session, [key]: 'foreign' } }] as const),
    ...[-1, 1, 1.5, 4, Number.MAX_SAFE_INTEGER + 1].map(nextCursor => [`cursor ${nextCursor}`, { nextCursor }] as const),
    ['event beyond cursor', { events: [message(3)] }],
    ['event timestamp', { nextCursor: 3, events: [{ ...message(3), timestamp: null }] }],
    ['private message', { nextCursor: 3, events: [{ ...message(3), role: 'system' }] }],
  ] as const)('removes the prior transcript and preview on a mismatched %s', async (_field, change) => {
    web.mockResolvedValueOnce(response(page)).mockResolvedValueOnce(response({ ...page, ...change }));
    reader.subscribe(selection, collect);
    await tick(3000);
    expectEmpty('unavailable', 'mismatch');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks the board session before showing the first response, never interpreting a run as a session', async () => {
    web.mockResolvedValueOnce(response(page))
      .mockResolvedValueOnce(response({ ...page, executionSession: { ...session, sessionId: scope.runId } }));
    reader.subscribe({ ...selection, expectedSessionId: 'different' }, collect);
    await tick();
    expectEmpty('unavailable', 'mismatch');
    reader.subscribe({ ...scope, ...agent }, collect);
    await tick();
    expectEmpty('unavailable', 'mismatch');
  });

  it('rejects swapped, incomplete and redirected previews while retaining the authorized message and tool progress', async () => {
    const invalid = [
      { source: { ...preview.source, sessionId: 'other' } }, { source: { ...preview.source, sessionId: undefined } },
      { source: { ...preview.source, toolCallId: 'other' } }, { source: { ...preview.source, toolName: 'other' } },
      { view: { ...preview.view, url: 'https://example.org/model' } },
      { view: { ...preview.view, url: preview.view.url?.replace('artist', 'other') } },
      { view: { ...preview.view, url: preview.view.url?.replace('original', 'changed') } },
      { view: { ...preview.view, url: preview.view.url?.replace('&build=original', '') } },
      { view: { ...preview.view, url: `${preview.view.url  }&build=changed` } },
    ];
    const events = [message(1), ...invalid.map((change, index) => ({
      ...tool, sequence: index + 2, presentation: { ...preview, ...change }, args: 'SECRET',
    })), { ...tool, sequence: invalid.length + 2, state: 'failed' }];
    web.mockResolvedValueOnce(response({ ...page, events, nextCursor: events.length }));
    reader.subscribe(selection, collect);
    await tick();
    expect(latest().events).toHaveLength(events.length);
    expect(latest().events[0]).toEqual(message(1));
    expect(latest().events.at(-1)).toMatchObject({ type: 'tool', state: 'failed' });
    expect(latest().preview).toBeUndefined();
    expect(JSON.stringify(latest().events)).not.toMatch(/presentation|SECRET/);
  });
});
