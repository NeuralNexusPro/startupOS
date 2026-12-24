// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import {
  assistantTurnRef, assistantWindowFailure, type AssistantWindowRequestV1,
} from '../assistant-window';
import { SessionManager, createAssistantWindowState, type AssistantWindowState } from '../hooks';
import { createIdleAgentTaskExecutionState, type AgentTaskExecutionStatus } from '../task-runtime/types';

const scope = { projectId: 'a', entryType: 'agent', entryId: 'a' } as const;
const owner = { ...scope, windowId: 'web', windowToken: 'test' };
type Request = AssistantWindowRequestV1;
type Stream = ReadableStreamDefaultController<Uint8Array>;

function snapshot(sessionId: string, status: AgentTaskExecutionStatus = 'idle', revision = 0) {
  return {
    version: 1, sessionId,
    execution: {
      ...createIdleAgentTaskExecutionState(1, new Date(revision).toISOString()), status, expectedRevision: revision,
      ...(status === 'idle' ? {} : { requestId: 'plan-' + sessionId }),
      ...(status === 'idle' || status === 'planning' ? {} : { taskId: 'task-' + sessionId }),
    },
  };
}

function write(stream: Stream, value: unknown) {
  stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(value) + '\n\n'));
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(accept => { resolve = accept; });
  return { promise, resolve };
}

const windows: SessionManager[] = [];
afterEach(() => {
  windows.splice(0).forEach(manager => manager.dispose());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Real V1 fetch, SSE decoder and abort signals. Fail immediately on admission
// beyond the HTTP/1.1 pool instead of waiting on an intentionally hung request.
function web() {
  const store = createStore<AssistantWindowState>(createAssistantWindowState);
  const manager = new SessionManager({ scope, store });
  windows.push(manager);
  const calls: Request[] = [];
  const deletes: RequestInit[] = [];
  const blocked: Request['op'][] = [];
  const watches = new Map<string, Stream>();
  const chats = new Map<string, Stream>();
  const states = new Map<string, ReturnType<typeof snapshot>>();
  const hooks = new Map<Request['op'], (req: Request) => Promise<void>>();
  let inUse = 0;
  const requests = <T extends Request['op']>(op: T) =>
    calls.filter((r): r is AssistantWindowRequestV1<T> => r.op === op);
  const current = (id: string) => states.get(id) ?? snapshot(id);
  const set = (id: string, status: AgentTaskExecutionStatus, revision: number) => {
    const state = snapshot(id, status, revision);
    const previous = states.get(id)?.execution;
    if (previous?.requestId && status !== 'idle') state.execution.requestId = previous.requestId;
    states.set(id, state);
    return state;
  };
  function notify(id: string, status: AgentTaskExecutionStatus, revision: number) {
    write(watches.get(id)!, { type: 'agent_task_runtime_state', version: 1, windowId: owner.windowId,
      sessionId: id, snapshot: set(id, status, revision) });
  }
  function disconnect(id: string) {
    watches.get(id)!.close();
    watches.delete(id);
    inUse--;
  }

  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') {
      deletes.push(init);
      return new Response(null, { status: 204 });
    }
    const req: Request = JSON.parse(String(init.body));
    if (inUse >= 6) {
      blocked.push(req.op);
      throw new Error('pool exhausted');
    }
    calls.push(req);
    inUse++;
    let streaming = false;
    const ack = (data: unknown) => ({
      version: 1, success: true, timestamp: 'test', requestId: req.requestId,
      windowId: owner.windowId, op: req.op, data,
    });
    const result = (data: unknown) => Response.json(ack(data));
    try {
      await hooks.get(req.op)?.(req);
      switch (req.op) {
        case 'issue': return result(owner);
        case 'list': return result({ sessions: [], count: 0 });
        case 'restore': return result({ contractVersion: 1, sessionId: req.sessionId, projectContext: scope,
          messages: [], runtime: { restored: true, resumable: true } });
        case 'bind': return result({ sessionId: req.sessionId, execution: null });
        case 'select': return result({ sessionId: req.sessionId, execution: null, selectionSeq: req.selectionSeq });
        case 'task-get': return result(current(req.sessionId));
        case 'task-create': return result(set(req.sessionId, 'running', 1));
        case 'task-control': {
          const state = set(req.sessionId, req.action === 'stop' ? 'paused' : 'running', req.expectedRevision + 1);
          if (req.action === 'retry' && !req.taskId) state.execution.requestId = req.requestId;
          return result(state);
        }
        case 'task-watch':
        case 'send': {
          const group = req.op === 'task-watch' ? watches : chats;
          const id = req.sessionId;
          const data = req.op === 'task-watch' ? current(id) : {
            ...assistantTurnRef(req), state: 'accepted', saved: false, kind: req.replyTo ? 'task' : 'chat',
          };
          streaming = true;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              group.set(id, controller);
              write(controller, ack(data));
            },
            cancel() { group.delete(id); inUse--; },
          }), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        case 'status': return result({ ...req.target, state: 'running', saved: false, kind: 'chat' });
        case 'preflight': return result({
          closeId: 'close', revision: 1, executions: requests('send').filter(turn => chats.has(turn.sessionId))
            .map(turn => ({ ...assistantTurnRef(turn), title: turn.sessionId })),
        });
        case 'confirm': return result({ closeId: 'close', revision: 1, outcome: 'closed' });
        case 'cancel': return result({ closeId: 'close', revision: 1, outcome: 'cancelled' });
        default: return Response.json(assistantWindowFailure('UNAVAILABLE'));
      }
    } finally {
      if (!streaming) inUse--;
    }
  });

  const phase = (id: string) => manager.state.summaries.get(id)?.phase;
  const streamEvent = (id: string, event: unknown) => {
    const turn = requests('send').find(item => item.sessionId === id)!;
    write(chats.get(id)!, { version: 1, windowId: owner.windowId, ...assistantTurnRef(turn),
      type: 'batch_events', events: [event] });
  };
  return { manager, requests, chats, watches, blocked, hooks, notify, set, phase, disconnect, streamEvent,
    deletes, inUse: () => inUse };
}

function webDocument() {
  const page = new EventTarget();
  const added = vi.spyOn(page, 'addEventListener');
  const removed = vi.spyOn(page, 'removeEventListener');
  vi.stubGlobal('window', page);
  const hide = (persisted: boolean) => page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted }));
  const mayLeave = () => page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  return { page, added, removed, hide, mayLeave, ...web() };
}

it('T02 renders a long Web delta across switches and clears browser timers on final flush and disposal', async () => {
  vi.useFakeTimers();
  // Chromium rejects timer methods invoked with a scheduler instance as their receiver.
  const timers = {
    apply(timer: typeof setTimeout | typeof clearTimeout, receiver: unknown, args: unknown[]) {
      if (receiver != null && receiver !== globalThis) throw new TypeError('Illegal invocation');
      return Reflect.apply(timer, globalThis, args);
    },
  };
  vi.stubGlobal('setTimeout', new Proxy(globalThis.setTimeout, timers));
  vi.stubGlobal('clearTimeout', new Proxy(globalThis.clearTimeout, timers));
  const { manager, chats, requests, streamEvent } = webDocument();
  const reply = (id: string) => manager.state.sessions.get(id)?.messages[1];
  for (const id of ['A', 'B']) {
    await manager.select(id);
    expect(await manager.send(id, 'hello')).toBe(true);
  }
  await manager.select('A');
  const idleTimers = vi.getTimerCount();
  streamEvent('A', { type: 'text_delta', data: { delta: 'A-progress' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(reply('A')?.content).toBe('A-pr');
  await manager.select('B');
  await vi.advanceTimersByTimeAsync(64);
  expect(reply('A')).toMatchObject({ content: 'A-progress', isStreaming: true });
  expect(reply('B')).toBeUndefined();
  expect(chats.size).toBe(2);

  streamEvent('B', { type: 'text_delta', data: { delta: 'B-progress' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(idleTimers + 1);
  streamEvent('B', { type: 'done', data: { content: 'B-progress-final' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(reply('B')).toMatchObject({ content: 'B-progress-final', isStreaming: false });
  expect(vi.getTimerCount()).toBe(idleTimers);
  streamEvent('B', { type: 'settled', data: {
    ...assistantTurnRef(requests('send')[1]!), kind: 'chat', state: 'completed', saved: true,
  } });
  streamEvent('A', { type: 'text_delta', data: { delta: '-more' } });
  await vi.advanceTimersByTimeAsync(0);
  expect([...chats.keys()]).toEqual(['A']);
  expect(vi.getTimerCount()).toBe(idleTimers + 1);
  manager.dispose();
  expect(vi.getTimerCount()).toBe(0);
  expect(chats.size).toBe(0);
  expect(requests('send')).toHaveLength(2);
  expect(requests('status')).toHaveLength(0);
  expect(requests('stop')).toHaveLength(0);
});

describe('Web task subscriptions', () => {
  it('T13 rotates 12 idle histories within six connections and retains A/B through status, cancel and close', async () => {
    vi.useFakeTimers();
    const { manager, requests, chats, watches, blocked, streamEvent, inUse } = web();
    for (let i = 0; i < 12; i++) {
      expect(await manager.select('s' + i)).toBe(true);
    }
    expect(watches.size).toBe(0);
    expect(requests('task-watch')).toHaveLength(0);
    expect(requests('task-get')).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests('task-get')).toHaveLength(12);
    for (const id of ['A', 'B']) {
      expect(await manager.select(id)).toBe(true);
      expect(await manager.send(id, '你好')).toBe(true);
    }
    for (let i = 11; i >= 0; i--) expect(await manager.select('s' + i)).toBe(true);
    expect(requests('task-get')).toHaveLength(14);
    expect(await manager.queryStatus('A')).toBe(true);
    expect(await manager.preflightClose()).toMatchObject({ executions: [{ title: 'A' }, { title: 'B' }] });
    expect(await manager.cancelClose()).toBe(true);
    expect(chats.size).toBe(2);
    for (const id of ['A', 'B']) streamEvent(id, { type: 'text_delta', data: { delta: id } });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of ['A', 'B']) expect(manager.state.sessions.get(id)?.messages[1]?.content).toBe(id);
    expect(requests('stop')).toHaveLength(0);
    expect(requests('send')).toHaveLength(2);
    await manager.preflightClose();
    expect(await manager.confirmClose()).toMatchObject({ outcome: 'closed' });
    expect(inUse()).toBe(0);
    expect(blocked).toEqual([]);
  });

  it('T05/T13 observes planning while creation is pending, then releases at pause and at background completion', async () => {
    vi.useFakeTimers();
    const { manager, hooks, requests, notify, watches, phase } = web();
    const planning = gate();
    hooks.set('task-create', () => planning.promise);
    await manager.select('A');
    const creating = manager.createTask('A', { requestId: 'plan-A', objective: 'plan' });
    await vi.advanceTimersByTimeAsync(0);
    expect(watches.has('A')).toBe(true);
    notify('A', 'planning', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(await manager.stop('A')).toBe(true);
    expect(phase('A')).toBe('paused');
    expect(watches.size).toBe(0);
    planning.resolve();
    expect(await creating).toBe(false);
    expect(phase('A')).toBe('paused');
    expect(await manager.controlTask('A', 'resume')).toBe(true);
    expect(watches.has('A')).toBe(true);
    await manager.select('B');
    notify('A', 'running', 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(phase('A')).toBe('running');
    expect(phase('B')).toBe('idle');
    notify('A', 'completed', 4);
    await vi.advanceTimersByTimeAsync(0);
    expect(watches.size).toBe(0);
    expect(manager.state.summaries.get('A')).toMatchObject({ phase: 'completed', unread: true });
    expect(requests('task-create')).toHaveLength(1);
    expect(requests('task-control').map(r => r.action)).toEqual(['stop', 'resume']);
  });

  it('T05 watches a failed draft retry under its new planning request ID until completion', async () => {
    vi.useFakeTimers();
    const { manager, requests, set, notify, watches, phase } = web();
    const failed = set('A', 'failed', 0);
    delete failed.execution.taskId;
    await manager.select('A');
    expect(watches.size).toBe(0);
    expect(await manager.controlTask('A', 'retry')).toBe(true);
    expect(phase('A')).toBe('running');
    expect(manager.state.sessions.get('A')?.task?.execution.requestId).toBe(requests('task-control')[0]?.requestId);
    expect(watches.size).toBe(1);
    await manager.select('B');
    notify('A', 'completed', 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(watches.size).toBe(0);
    expect(manager.state.summaries.get('A')).toMatchObject({ unread: true, phase: 'completed' });
    expect(requests('task-control')).toHaveLength(1);
    expect(requests('task-create')).toHaveLength(0);
  });

  it('T05/T13 rechecks disconnected Web tasks and still receives later completion without repeating creation', async () => {
    vi.useFakeTimers();
    const { manager, watches, disconnect, requests, notify, phase } = web();
    await manager.select('A');
    await manager.createTask('A', { requestId: 'plan-A', objective: 'plan' });
    await manager.select('B');
    const count = requests('task-get').length;
    disconnect('A');
    await vi.advanceTimersByTimeAsync(0);
    expect(requests('task-get').length).toBe(count + 1);
    expect(phase('A')).toBe('running');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watches.has('A')).toBe(true);
    notify('A', 'completed', 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.state.summaries.get('A')).toMatchObject({ unread: true, phase: 'completed' });
    expect(watches.size).toBe(0);
    expect(requests('task-create')).toHaveLength(1);
    expect(requests('send')).toHaveLength(0);
    expect(requests('task-control')).toHaveLength(0);
  });

  it('T01/T05 limits Web task streams and follows overflow tasks while three chat streams continue', async () => {
    vi.useFakeTimers();
    const { manager, requests, watches, chats, blocked, set, notify, phase } = web();
    for (const id of ['A', 'B', 'C']) {
      await manager.select(id);
      expect(await manager.send(id, 'hello')).toBe(true);
    }
    for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) {
      set(id, 'running', 1);
      expect(await manager.select(id)).toBe(true);
    }
    expect(watches.size).toBe(1);
    expect(chats.size).toBe(3);
    expect(await manager.queryStatus('B')).toBe(true);
    set('T2', 'completed', 2);
    set('T3', 'failed', 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(manager.state.summaries.get('T2')).toMatchObject({ phase: 'completed', unread: true });
    expect(phase('T3')).toBe('failed');
    notify('T1', 'completed', 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watches.size).toBe(1);
    expect([...watches.keys()]).toEqual(['T4']);
    expect(requests('task-get').filter(req => req.sessionId === 'T2')).toHaveLength(2);
    expect(requests('send')).toHaveLength(3);
    expect(chats.size).toBe(3);
    expect(blocked).toEqual([]);
    manager.dispose();
    const before = requests('task-get').length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests('task-get')).toHaveLength(before);
    expect(watches.size + chats.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('T05 opens a task watch for a controlled reply and retains the subsequent continuation', async () => {
    vi.useFakeTimers();
    const { manager, set, watches, notify, requests, streamEvent, chats, phase } = web();
    set('A', 'waiting_user', 4);
    await manager.select('A');
    expect(watches.size).toBe(0);
    expect(await manager.replyToTask('A', '继续')).toBe(true);
    const send = requests('send')[0]!;
    expect(send.replyTo).toEqual({ taskId: 'task-A', expectedRevision: 4, bridgeEpoch: 1 });
    expect(watches.size).toBe(1);
    set('A', 'running', 5);
    streamEvent('A', { type: 'settled', data: {
      ...assistantTurnRef(send), saved: true, kind: 'task', taskId: 'task-A', state: 'completed',
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(chats.size).toBe(0);
    expect(phase('A')).toBe('running');
    expect(watches.size).toBe(1);
    await manager.select('B');
    notify('A', 'completed', 6);
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.state.summaries.get('A')).toMatchObject({ unread: true, phase: 'completed' });
    expect(watches.size).toBe(0);
    expect(requests('send')).toHaveLength(1);
  });

  it('T05 applies a newer final watch receipt arriving after the create acknowledgement', async () => {
    vi.useFakeTimers();
    const { manager, set, watches, hooks } = web();
    const firstFrame = gate();
    hooks.set('task-watch', () => firstFrame.promise);
    await manager.select('A');
    await manager.createTask('A', { requestId: 'plan-A', objective: 'plan' });
    await manager.select('B');
    set('A', 'completed', 2);
    firstFrame.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.state.summaries.get('A')).toMatchObject({ phase: 'completed', unread: true });
    expect(watches.size).toBe(0);
  });

  it('T05 recovers from failed task-watch admission and a failed follow-up query without resending', async () => {
    vi.useFakeTimers();
    const { manager, requests, watches, hooks, set, phase } = web();
    await manager.select('A');
    hooks.set('task-watch', async () => { throw new Error('offline'); });
    await manager.createTask('A', { requestId: 'plan-A', objective: 'plan' });
    hooks.set('task-get', async () => { throw new Error('offline'); });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phase('A')).toBe('unknown');
    hooks.delete('task-get');
    set('A', 'completed', 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phase('A')).toBe('completed');
    expect(watches.size).toBe(0);
    const checks = requests('task-get').length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests('task-get').length).toBe(checks);
    expect(requests('task-create')).toHaveLength(1);
    expect(requests('task-control')).toHaveLength(0);
  });

  it('T13 cannot revive a detached watch from an in-flight recovery query', async () => {
    vi.useFakeTimers();
    const { manager, requests, watches, hooks, disconnect, set } = web();
    set('A', 'running', 1);
    await manager.select('A');
    const retry = gate();
    hooks.set('task-get', () => retry.promise);
    disconnect('A');
    await vi.advanceTimersByTimeAsync(0);
    expect(requests('task-get')).toHaveLength(2);
    manager.dispose();
    retry.resolve();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(watches.size).toBe(0);
    expect(requests('task-watch')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Web document lifetime', () => {
  it('T09/T13 installs nothing for discarded renders, keeps cached pages and detaches once on final pagehide', async () => {
    const { manager, requests, deletes, page, added, removed, hide, mayLeave } = webDocument();
    const discarded = new SessionManager({ scope, store: createStore<AssistantWindowState>(createAssistantWindowState) });
    discarded.dispose();
    expect(added).not.toHaveBeenCalled();
    expect(requests('issue')).toHaveLength(0);
    expect(await manager.select('A')).toBe(true);
    await manager.list();
    const unsubscribe = manager.subscribeSession('A', vi.fn());
    unsubscribe();
    manager.setVisible(false);
    page.dispatchEvent(new Event('blur'));
    page.dispatchEvent(new Event('visibilitychange'));
    expect(mayLeave()).toBe(true);
    hide(true);
    expect(deletes).toHaveLength(0);
    expect(manager.state.selectedId).toBe('A');
    expect(await manager.select('B')).toBe(true);
    expect(requests('issue')).toHaveLength(1);
    expect(added.mock.calls.filter(([type]) => type === 'pagehide')).toHaveLength(1);
    hide(false);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({ method: 'DELETE', keepalive: true, credentials: 'same-origin' });
    expect(JSON.parse(String(deletes[0]?.body))).toEqual({ version: 1, window: owner });
    expect(manager.state.sessions.size).toBe(0);
    hide(false);
    manager.dispose();
    expect(deletes).toHaveLength(1);
    expect(removed.mock.calls).toEqual(added.mock.calls);
    expect(requests('preflight')).toHaveLength(0);
    expect(requests('stop')).toHaveLength(0);
  });

  it('T09 prompts on a background chat but only actual disposal disconnects it', async () => {
    const { manager, requests, deletes, chats, added, removed, hide, mayLeave } = webDocument();
    await manager.select('A');
    await manager.send('A', 'hello');
    await manager.select('B');
    manager.setVisible(false);
    expect(mayLeave()).toBe(false);
    expect(deletes).toHaveLength(0);
    expect(chats.has('A')).toBe(true);
    expect(await manager.queryStatus('A')).toBe(true);
    expect(requests('send')).toHaveLength(1);
    expect(requests('stop')).toHaveLength(0);
    manager.dispose();
    expect(deletes).toHaveLength(1);
    expect(chats.size).toBe(0);
    expect(mayLeave()).toBe(true);
    expect(removed.mock.calls).toEqual(expect.arrayContaining(added.mock.calls));
    hide(false);
    manager.dispose();
    expect(deletes).toHaveLength(1);
  });

  it('T09 stops warning after the final active task settles and never detaches on normal close', async () => {
    vi.useFakeTimers();
    const { manager, set, notify, requests, deletes, added, removed, hide, mayLeave } = webDocument();
    set('A', 'running', 1);
    await manager.select('A');
    await manager.select('B');
    expect(mayLeave()).toBe(false);
    notify('A', 'completed', 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(mayLeave()).toBe(true);
    expect(await manager.preflightClose()).not.toBeNull();
    expect(await manager.cancelClose()).toBe(true);
    expect(deletes).toHaveLength(0);
    await manager.preflightClose();
    expect(await manager.confirmClose()).toMatchObject({ outcome: 'closed' });
    expect(removed.mock.calls).toEqual(expect.arrayContaining(added.mock.calls));
    hide(false);
    manager.dispose();
    expect(requests('preflight')).toHaveLength(2);
    expect(requests('cancel')).toHaveLength(1);
    expect(requests('confirm')).toHaveLength(1);
    expect(deletes).toHaveLength(0);
  });

  it('T13 detaches a late shared issue once without starting requests or installing listeners', async () => {
    const { manager, requests, hooks, deletes, added } = webDocument();
    const issue = gate();
    hooks.set('issue', () => issue.promise);
    const listing = manager.list();
    const selecting = manager.select('A');
    expect(requests('issue')).toHaveLength(1);
    manager.dispose();
    expect(deletes).toHaveLength(0);
    issue.resolve();
    expect(await listing).toBeNull();
    expect(await selecting).toBe(false);
    manager.dispose();
    expect(deletes).toHaveLength(1);
    expect(added).not.toHaveBeenCalled();
    expect(requests('list')).toHaveLength(0);
    expect(requests('restore')).toHaveLength(0);
  });

  it('T13 installs no listeners or detach request on an unsuccessful issue', async () => {
    const { manager, added, hooks, deletes } = webDocument();
    hooks.set('issue', async () => { throw new Error('offline'); });
    expect(await manager.select('A')).toBe(false);
    manager.dispose();
    expect(added).not.toHaveBeenCalled();
    expect(deletes).toHaveLength(0);
  });

  it('T13 remains usable outside a DOM without attempting Web teardown', async () => {
    const { manager, deletes } = web();
    expect(typeof window).toBe('undefined');
    expect(await manager.select('A')).toBe(true);
    manager.dispose();
    expect(deletes).toHaveLength(0);
  });
});
