// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASSISTANT_WINDOW_ENDPOINT,
  assistantTurnRef,
  assistantWindowFailure,
  assistantWindowSuccess,
  detachAssistantWindowDocument,
  parseAssistantWindowDetach,
  parseAssistantWindowRequest,
  requestAssistantWindow,
  sendAssistantWindowStream,
  watchAssistantWindowTask,
  type AssistantStreamEventV1,
  type AssistantWindowRequestV1,
} from '../../index';
import {
  abortAgentSession, bindAgentWindowSession, controlAgentTask, createAgentTask,
  deleteAgentSession, destroyAgentSession, getAgentTask, listAgentSessions,
  subscribeAgentEvents, subscribeAgentTaskRuntime,
} from '../agent-session';
import { createIdleAgentTaskExecutionState } from '../../../pi-agent/task-runtime/types';

const scope = { projectId: 'p', entryType: 'agent', entryId: 'agent-A' } as const;
const owner = { ...scope, windowId: 'instance-1', windowToken: 'ephemeral' };
const base = { version: 1, window: owner, requestId: 'rpc' } as const;
const target = { sessionId: 'A', streamId: 'stream-1', requestId: 'question-1' };
const send = { ...base, ...target, op: 'send', content: '你好' } as const;
const accepted = { ...target, state: 'accepted', kind: 'chat', saved: false } as const;
const stopped = { ...accepted, state: 'stopped', saved: true } as const;
const header = { ...target, version: 1, windowId: owner.windowId };
const delta = { type: 'text_delta', data: { delta: '你' } };
const snapshot = {
  version: 1, sessionId: 'A', execution: {
    ...createIdleAgentTaskExecutionState(2), taskId: 'task-a', expectedRevision: 9,
    mode: 'task_running', status: 'paused',
  },
} as const;
const call = { window: owner, requestId: 'rpc' };

afterEach(() => { vi.unstubAllGlobals(); });

describe('Web document detach', () => {
  const body = { version: 1, window: owner };

  it('T06 accepts only a V1 identity and keeps DELETE separate from commands', () => {
    expect(parseAssistantWindowDetach(body)).toEqual(body);
    expect(parseAssistantWindowRequest(body)).toBeNull();
    expect(parseAssistantWindowRequest({ ...base, op: 'detach' })).toBeNull();
    for (const invalid of [
      null, {}, { window: owner }, { ...body, version: 2 }, { ...base, op: 'preflight' },
      { ...body, sessionId: 'A' }, { ...body, window: scope },
      { ...body, window: { ...owner, entryType: 'skill' } },
      { ...body, window: { ...owner, windowToken: ' ' } },
      { ...body, window: { ...owner, sessionId: 'A' } },
    ]) {
      expect(parseAssistantWindowDetach(invalid)).toBeNull();
    }
  });

  it('sends only the window identity in a same-origin keepalive DELETE', () => {
    vi.stubGlobal('window', {});
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(detachAssistantWindowDocument(owner)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/sessions/window', {
      method: 'DELETE', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  });

  it('skips non-browser, malformed and Electron calls without an IPC fallback', () => {
    const fetchMock = vi.fn();
    const invoke = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    detachAssistantWindowDocument(owner);
    vi.stubGlobal('window', {});
    detachAssistantWindowDocument({ ...owner, windowId: '' });
    vi.stubGlobal('window', { electron: { ipcRenderer: { invoke }, assistantWindow: { invoke } } });
    detachAssistantWindowDocument(owner);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('absorbs synchronous and asynchronous transport failures without logging credentials', async () => {
    vi.stubGlobal('window', {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error(owner.windowToken);
    const fetchMock = vi.fn().mockImplementationOnce(() => { throw failure; }).mockRejectedValueOnce(failure);
    vi.stubGlobal('fetch', fetchMock);
    expect(detachAssistantWindowDocument(owner)).toBeUndefined();
    expect(detachAssistantWindowDocument(owner)).toBeUndefined();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

function transport(kind: 'IPC' | 'HTTP') {
  const handle = vi.fn();
  const ipc = { invoke: handle, onEvent: vi.fn(), onTask: vi.fn() };
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    expect(url).toBe(ASSISTANT_WINDOW_ENDPOINT);
    expect(options.method).toBe('POST');
    const result = await handle(JSON.parse(String(options.body)));
    if (result instanceof Response) return result;
    return Response.json(result, { status: result.success ? 200 : 403 });
  });
  vi.stubGlobal('fetch', fetchMock);
  if (kind === 'IPC') vi.stubGlobal('window', { electron: { assistantWindow: ipc } });
  return { handle, ipc, fetchMock };
}

function sse(...frames: unknown[]): Response {
  const bytes = new TextEncoder().encode(': keep-alive\r\n\r\n'
    + frames.map(frame => 'data: ' + JSON.stringify(frame) + '\r\n\r\n').join(''));
  return new Response(new ReadableStream({
    start(controller) {
      // Force UTF-8, CRLF and JSON to cross chunk boundaries.
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

describe.each(['IPC', 'HTTP'] as const)('assistant window %s', kind => {
  it('T05 keeps issue, create, restore, bind and selection receipts distinct', async () => {
    const { handle } = transport(kind);
    const issue = { version: 1, requestId: 'first', op: 'issue', scope } as const;
    handle.mockResolvedValueOnce(assistantWindowSuccess(issue, owner));
    expect(await requestAssistantWindow(issue)).toMatchObject({ success: true, data: owner });
    const display = {
      contractVersion: 1, sessionId: 'A', messages: [], projectContext: scope,
      runtime: { restored: true, resumable: true },
    } as const;
    for (const request of [
      { ...base, op: 'create', sessionId: 'A', projectName: 'test' },
      { ...base, op: 'restore', sessionId: 'A' },
    ] as const) {
      handle.mockResolvedValueOnce(assistantWindowSuccess(request, { ...display, messages: [] }));
      expect(await requestAssistantWindow(request)).toMatchObject({
        success: true, data: display,
      });
    }
    const selection = { ...base, op: 'select', sessionId: 'A', selectionSeq: 2 } as const;
    const binding = { ...base, op: 'bind', sessionId: 'A' } as const;
    handle.mockResolvedValueOnce(assistantWindowSuccess(binding, { sessionId: 'A', execution: accepted }));
    expect(await bindAgentWindowSession({ sessionId: 'A', projectId: 'p' }, call)).toMatchObject({ success: true });
    handle.mockResolvedValueOnce(assistantWindowSuccess(selection, {
      sessionId: 'A', selectionSeq: 1, execution: accepted,
    }));
    expect(await requestAssistantWindow(selection)).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    expect(handle.mock.calls.map(([value]) => value.op)).toEqual(['issue', 'create', 'restore', 'bind', 'select']);
  });

  it('T05 preserves idempotency keys and busy errors, and never broadens a stop or status query', async () => {
    const { handle, fetchMock } = transport(kind);
    const task = { version: 1, sessionId: 'A', requestId: 'same', objective: 'task' } as const;
    const busy = assistantWindowFailure('SESSION_BUSY');
    handle.mockResolvedValue(busy);
    for (let i = 0; i < 2; i++) {
      expect(await createAgentTask(task, owner)).toMatchObject({ error: busy.error });
      expect(handle).toHaveBeenNthCalledWith(i + 1, { ...task, window: owner, op: 'task-create' });
    }
    const stop = { ...base, op: 'stop', target } as const;
    handle.mockResolvedValueOnce(assistantWindowSuccess(stop, stopped));
    expect(await abortAgentSession('A', { ...call, target })).toMatchObject({ data: stopped });
    expect(handle).toHaveBeenLastCalledWith(stop);
    const next = { ...target, streamId: 'next', requestId: 'question-2' };
    for (const op of ['stop', 'status'] as const) {
      const request = { ...base, op, target: next };
      handle.mockResolvedValueOnce(assistantWindowSuccess(request, stopped));
      expect(await requestAssistantWindow(request)).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
      expect(handle).toHaveBeenLastCalledWith(request);
    }
    expect(await abortAgentSession('B', { ...call, target })).toMatchObject({ error: { code: 'STALE_EXECUTION' } });
    expect(handle).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledTimes(kind === 'HTTP' ? 5 : 0);
  });

  it('T05 accepts before completion, filters old turns and tool calls, waits for saved settlement', async () => {
    const { handle, ipc, fetchMock } = transport(kind);
    const complete = Promise.withResolvers<void>();
    const events: AssistantStreamEventV1[] = [];
    const controller = new AbortController();
    const onDisconnect = vi.fn();
    const release = vi.fn();
    ipc.onEvent.mockReturnValue(release);
    const ack = assistantWindowSuccess(send, accepted);
    const frames = [
      { ...header, ...delta, windowId: 'other' },
      { ...header, ...delta, sessionId: 'B' },
      { ...header, ...delta, requestId: 'old' },
      { ...header, type: 'batch_events', streamId: 'old', events: [delta] },
      { ...header, type: 'batch_events', events: [
        { ...delta, streamId: 'old' }, delta, { ...delta, sessionId: 'B' },
        { type: 'tool_end', data: { toolName: 'read' } },
        { type: 'tool_start', data: { toolName: 'read', toolCallId: 'call-1' } },
      ] },
      { ...header, type: 'done', data: { content: '你好' } },
      { ...header, type: 'settled', data: { ...stopped, saved: false } },
      { ...header, type: 'settled', data: stopped },
      { ...header, ...delta },
    ];
    handle.mockImplementation(() => {
      if (kind === 'HTTP') return sse(ack, ...frames);
      const receive = ipc.onEvent.mock.calls[0]?.[0];
      receive(frames[0]);
      receive(frames[4]);
      expect(events).toEqual([]);
      return ack;
    });
    const response = await sendAssistantWindowStream(send, {
      signal: controller.signal, onDisconnect,
      onEvent(event) {
        events.push(event);
        if (event.type === 'settled') complete.resolve();
      },
    });
    expect(response).toEqual(ack);
    if (kind === 'IPC') {
      const receive = ipc.onEvent.mock.calls[0]?.[0];
      frames.forEach((frame, i) => { if (i !== 4) receive(frame); });
    } else {
      expect(fetchMock.mock.calls[0]?.[1].headers).toMatchObject({ Accept: 'text/event-stream' });
    }
    await complete.promise;
    controller.abort();
    expect(events.map(event => event.type)).toEqual(['text_delta', 'tool_start', 'done', 'settled']);
    for (const event of events) expect(event).toMatchObject(header);
    expect(events[0]?.data).toEqual({ delta: '你' });
    expect(events[1]?.data).toMatchObject({ toolCallId: 'call-1' });
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(kind === 'IPC' ? 1 : 0);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith(send);
  });

  it('T06 rejects foreign scope, forged instance, replay and cross-turn access without disclosing host data', async () => {
    const { handle } = transport(kind);
    for (const window of [{ ...owner, entryId: 'other' }, { ...owner, windowId: 'other' },
      { ...owner, windowToken: 'expired' }, owner]) {
      const request = { ...base, op: 'stop', window, target: { ...target, streamId: 'unowned' } } as const;
      handle.mockResolvedValueOnce({
        version: 1, success: false, data: { title: 'private title' },
        error: { code: 'OWNERSHIP_MISMATCH', message: 'private body', details: { token: 'private token' } },
      });
      const result = await requestAssistantWindow(request);
      expect(handle).toHaveBeenLastCalledWith(request);
      expect(result).toMatchObject({ success: false, error: { code: 'OWNERSHIP_MISMATCH' } });
      expect(JSON.stringify(result)).not.toContain('private');
    }
    const restore = { ...base, op: 'restore', sessionId: 'A' } as const;
    handle.mockResolvedValueOnce({
      ...assistantWindowSuccess(restore, {
        contractVersion: 1, sessionId: 'A', projectContext: scope, messages: [],
        runtime: { restored: true, resumable: true },
      }),
      windowId: 'old-instance',
    });
    expect(await requestAssistantWindow(restore)).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    expect(await deleteAgentSession('A', 'wrong-project', call)).toMatchObject({ success: false });
    expect(await destroyAgentSession({ projectId: 'p' }, call)).toMatchObject({ success: false });
    expect(handle).toHaveBeenCalledTimes(5);
  });

  it('T06 discards pre-acceptance events on rejection and releases the subscription', async () => {
    const { handle, ipc } = transport(kind);
    const release = vi.fn();
    ipc.onEvent.mockReturnValue(release);
    handle.mockImplementation(() => {
      if (kind === 'IPC') ipc.onEvent.mock.calls[0]?.[0]({ ...header, ...delta });
      return assistantWindowFailure('WINDOW_EXPIRED');
    });
    const onEvent = vi.fn();
    const result = await sendAssistantWindowStream(send, {
      signal: new AbortController().signal, onEvent, onDisconnect: vi.fn(),
    });
    expect(result).toMatchObject({ success: false, error: { code: 'WINDOW_EXPIRED' } });
    expect(onEvent).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(kind === 'IPC' ? 1 : 0);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it('T06 requires an exact close snapshot, supports cancel, reconfirm and retry without resending titles', async () => {
    const { handle } = transport(kind);
    const ref = { closeId: 'close', revision: 3 };
    const preflight = { ...base, op: 'preflight' } as const;
    const preview = { ...ref, executions: [{ ...target, title: '同名' }] };
    handle.mockResolvedValueOnce(assistantWindowSuccess(preflight, preview));
    expect(await requestAssistantWindow(preflight)).toMatchObject({ data: preview });
    handle.mockResolvedValueOnce(assistantWindowSuccess(preflight, {
      ...preview, executions: [{ ...target, title: 'private', ...{ body: 'private' } }],
    }));
    expect(await requestAssistantWindow(preflight)).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    const confirm = { ...base, ...ref, op: 'confirm' as const, targets: preview.executions.map(assistantTurnRef) };
    expect(confirm.targets).toEqual([target]);
    handle.mockResolvedValueOnce(assistantWindowSuccess(confirm, { outcome: 'reconfirm', preview }));
    expect(await requestAssistantWindow(confirm)).toMatchObject({ data: { outcome: 'reconfirm' } });
    expect(handle).toHaveBeenLastCalledWith(confirm);
    const retry = { ...base, ...ref, op: 'retry' } as const;
    handle.mockResolvedValueOnce(assistantWindowSuccess(retry, {
      ...ref, outcome: 'incomplete', results: [{ ...target, state: 'save_failed', code: 'SAVE_FAILED' }],
    }));
    expect(await requestAssistantWindow(retry)).toMatchObject({ data: { outcome: 'incomplete' } });
    const cancel = { ...base, ...ref, op: 'cancel' } as const;
    handle.mockResolvedValueOnce(assistantWindowSuccess(cancel, { ...ref, outcome: 'cancelled' }));
    expect(await requestAssistantWindow(cancel)).toMatchObject({ data: { outcome: 'cancelled' } });
    handle.mockResolvedValueOnce(assistantWindowSuccess(retry, { ...ref, outcome: 'closed' }));
    expect(await requestAssistantWindow(retry)).toMatchObject({ data: { outcome: 'closed' } });
  });

  it('T05 carries scope through old task, list, release and delete APIs', async () => {
    const { handle } = transport(kind);
    const control = { version: 1, requestId: 'control', sessionId: 'A', action: 'stop',
      expectedRevision: 9, expectedCursor: null, bridgeEpoch: 2, taskId: 'task-a' } as const;
    handle.mockImplementation((request: AssistantWindowRequestV1) => {
      switch (request.op) {
        case 'list': return assistantWindowSuccess(request, { sessions: [], count: 0 });
        case 'task-get':
        case 'task-control': return assistantWindowSuccess(request, snapshot);
        case 'release': return assistantWindowSuccess(request, { sessionId: 'A', released: true });
        case 'delete': return assistantWindowSuccess(request, { sessionId: 'A', deleted: true });
        default: return assistantWindowFailure('INVALID_REQUEST');
      }
    });
    expect(await listAgentSessions('p', call)).toMatchObject({ success: true });
    expect(await getAgentTask({ version: 1, sessionId: 'A' }, call)).toMatchObject({ data: snapshot });
    expect(await controlAgentTask(control, owner)).toMatchObject({ data: snapshot });
    expect(handle).toHaveBeenLastCalledWith({ ...control, op: 'task-control', window: owner });
    expect(await destroyAgentSession({ projectId: 'p', sessionId: 'A' }, call)).toMatchObject({ success: true });
    expect(await deleteAgentSession('A', 'p', call)).toMatchObject({ data: { deleted: true } });
    expect(handle.mock.calls.map(([request]) => request.window)).toEqual(Array(5).fill(owner));
  });
});

it('T06 fails closed on a legacy host, unknown versions, incomplete identities and invalid targets', async () => {
  const invoke = vi.fn();
  const fetchMock = vi.fn();
  vi.stubGlobal('window', { electron: { ipcRenderer: { invoke } } });
  vi.stubGlobal('fetch', fetchMock);
  const stop = { ...base, op: 'stop', target } as const;
  expect(await requestAssistantWindow(stop)).toMatchObject({ error: { code: 'UNAVAILABLE' } });
  for (const input of [
    { ...stop, version: 2 }, { ...stop, window: { ...owner, entryType: 'skill' } },
    { ...stop, window: { ...owner, windowToken: '' } }, { ...stop, target: { sessionId: 'A' } },
    { ...stop, target: { ...target, streamId: ' ' } }, { ...stop, senderId: 'forged' },
  ]) {
    expect(parseAssistantWindowRequest(input)).toBeNull();
    expect(await requestAssistantWindow(input as typeof stop)).toMatchObject({ success: false });
  }
  expect(invoke).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('T05 reports an interrupted SSE as unknown without resubmitting or synthesizing completion', async () => {
  const { handle } = transport('HTTP');
  const interrupted = Promise.withResolvers<void>();
  const onEvent = vi.fn();
  const onDisconnect = vi.fn(() => interrupted.resolve());
  handle.mockResolvedValueOnce(sse(assistantWindowSuccess(send, accepted), { ...header, ...delta }));
  const ack = await sendAssistantWindowStream(send, { signal: new AbortController().signal, onEvent, onDisconnect });
  expect(ack).toMatchObject({ data: accepted });
  await interrupted.promise;
  expect(onDisconnect).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: 'DISCONNECTED' }) }));
  expect(onEvent).toHaveBeenCalledTimes(1);
  expect(handle).toHaveBeenCalledTimes(1);
});

it('T05 isolates task snapshots by window, session and protocol, and releases a watch exactly once', async () => {
  const { handle, ipc } = transport('IPC');
  const release = vi.fn();
  const onEvent = vi.fn();
  ipc.onTask.mockReturnValue(release);
  const request = { ...base, sessionId: 'A', op: 'task-watch' } as const;
  const event = { version: 1, windowId: owner.windowId, type: 'agent_task_runtime_state', sessionId: 'A', snapshot };
  const controller = new AbortController();
  handle.mockResolvedValueOnce(assistantWindowSuccess(request, snapshot));
  expect(await watchAssistantWindowTask(request, {
    signal: controller.signal, onEvent, onDisconnect: vi.fn(),
  })).toMatchObject({ data: snapshot });
  const receive = ipc.onTask.mock.calls[0]?.[0];
  receive({ ...event, version: 0 });
  receive({ ...event, windowId: 'old-instance' });
  receive({ ...event, snapshot: { ...snapshot, sessionId: 'B' } });
  receive(event);
  controller.abort();
  receive(event);
  expect(release).toHaveBeenCalledTimes(1);
  expect(onEvent).toHaveBeenCalledTimes(1);
  expect(onEvent).toHaveBeenCalledWith(event);
});

it('T06 prevents legacy subscribers from consuming window events even for the same session', () => {
  const on = vi.fn();
  vi.stubGlobal('window', { electron: { ipcRenderer: { on } } });
  const listener = vi.fn();
  subscribeAgentEvents(listener, 'A');
  subscribeAgentTaskRuntime('A', listener);
  on.mock.calls[0]?.[1]({ ...header, ...delta });
  on.mock.calls[1]?.[1]({ ...header, type: 'agent_task_runtime_state', snapshot });
  expect(listener).not.toHaveBeenCalled();
});

it('T05 keeps B and the next A stream alive after A stops and its old batch arrives late', async () => {
  const { handle, ipc } = transport('IPC');
  const listeners = new Set<(frame: unknown) => void>();
  ipc.onEvent.mockImplementation((listener: (frame: unknown) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const emit = (frame: unknown) => { for (const receive of listeners) receive(frame); };
  const turnB = { ...target, sessionId: 'B', requestId: 'b' };
  const next = { ...target, streamId: 'stream-2', requestId: 'a2' };
  const events: string[] = [];
  const controller = new AbortController();
  const open = async (turn: typeof target) => {
    const request = { ...send, ...turn };
    handle.mockResolvedValueOnce(assistantWindowSuccess(request, { ...accepted, ...turn }));
    await sendAssistantWindowStream(request, {
      signal: controller.signal,
      onEvent: event => events.push(event.requestId + '/' + event.type),
      onDisconnect: vi.fn(),
    });
  };
  await Promise.all([open(target), open(turnB)]);
  expect(listeners.size).toBe(2);
  const stop = { ...base, op: 'stop', target } as const;
  handle.mockResolvedValueOnce(assistantWindowSuccess(stop, stopped));
  expect(await requestAssistantWindow(stop)).toMatchObject({ data: stopped });
  emit({ ...header, type: 'settled', data: stopped });
  expect(listeners.size).toBe(1);
  await open(next);
  emit({ ...header, type: 'batch_events', events: [delta, { type: 'settled', data: stopped }] });
  emit({ ...header, ...turnB, ...delta });
  emit({ ...header, ...next, ...delta });
  expect(events).toEqual(['question-1/settled', 'b/text_delta', 'a2/text_delta']);
  expect(listeners.size).toBe(2);
  expect(handle.mock.calls.map(([request]) => request.op)).toEqual(['send', 'send', 'stop', 'send']);
  controller.abort();
  expect(listeners.size).toBe(0);
});

it('T05 cancels a pending SSE read on release without a second stop or a spurious disconnect', async () => {
  const { handle } = transport('HTTP');
  const cancelled = Promise.withResolvers<void>();
  const controller = new AbortController();
  const onDisconnect = vi.fn();
  const stream = new ReadableStream({
    start(source) {
      const ack = assistantWindowSuccess(send, accepted);
      source.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(ack) + '\n\n'));
    },
    cancel: () => cancelled.resolve(),
  });
  handle.mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
  expect(await sendAssistantWindowStream(send, {
    signal: controller.signal, onEvent: vi.fn(), onDisconnect,
  })).toMatchObject({ data: accepted });
  controller.abort();
  await cancelled.promise;
  expect(onDisconnect).not.toHaveBeenCalled();
  expect(handle).toHaveBeenCalledTimes(1);
});
