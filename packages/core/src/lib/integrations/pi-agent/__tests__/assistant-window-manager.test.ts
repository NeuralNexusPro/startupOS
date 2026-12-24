// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import {
  assistantTurnRef, assistantWindowFailure, type AssistantTurnV1, type AssistantWindowRequestV1,
} from '../assistant-window';
import { SessionManager, createAssistantWindowState, type AssistantWindowState } from '../hooks';
import { createIdleAgentTaskExecutionState, type AgentTaskExecutionStateV1 } from '../task-runtime/types';

const scope = { projectId: 'agent', entryId: 'agent', entryType: 'agent' } as const;
const owner = { ...scope, windowId: 'window-1', windowToken: 'private-token' };
const options = { projectName: '助手', systemPrompt: 'private-prompt' };
type Request = AssistantWindowRequestV1;
type Listener = (value: unknown) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function response(req: Request, data: unknown) {
  return {
    version: 1, success: true, timestamp: new Date().toISOString(), windowId: owner.windowId,
    op: req.op, requestId: req.requestId, data,
  };
}

function history(sessionId: string, messages: unknown[] = []) {
  return { sessionId, contractVersion: 1, projectContext: scope, messages, runtime: { restored: true, resumable: true } };
}

function row(sessionId: string, messageCount = 0) {
  return { sessionId, projectId: scope.projectId, projectName: '同名', status: 'active', createdAt: 1, updatedAt: 2, messageCount };
}

function task(sessionId: string, patch: Partial<AgentTaskExecutionStateV1> = {}) {
  return { version: 1, sessionId, execution: { ...createIdleAgentTaskExecutionState(1, '2026-01-01'), ...patch } };
}

function saved(turn: AssistantTurnV1, state: 'completed' | 'stopped' | 'waiting_user' = 'completed') {
  return { ...assistantTurnRef(turn), kind: 'chat', saved: true, state };
}

function running(turn: AssistantTurnV1, state = 'running') {
  return { ...assistantTurnRef(turn), kind: 'chat', saved: false, state };
}

const managers: SessionManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  const store = createStore<AssistantWindowState>(createAssistantWindowState);
  const manager = new SessionManager({ scope, store });
  managers.push(manager);
  const calls: Request[] = [];
  const streams = new Set<Listener>();
  const watches = new Set<Listener>();
  function listen(list: Set<Listener>) {
    return (callback: Listener) => {
      list.add(callback);
      return () => { list.delete(callback); };
    };
  }
  const hooks = new Map<Request['op'], (request: Request) => unknown>();
  function pause(op: Request['op']) {
    const start = deferred<Request>();
    const finish = deferred<unknown>();
    hooks.set(op, request => {
      hooks.delete(op);
      start.resolve(request);
      return finish.promise;
    });
    return { started: start.promise, resolve: finish.resolve };
  }
  async function invoke(req: Request) {
    calls.push(req);
    const hook = hooks.get(req.op);
    if (hook) return hook(req);
    switch (req.op) {
      case 'issue': return response(req, owner);
      case 'list': return response(req, { sessions: [], count: 0 });
      case 'create':
      case 'restore': return response(req, history(req.sessionId));
      case 'bind': return response(req, { sessionId: req.sessionId, execution: null });
      case 'select': return response(req, { sessionId: req.sessionId, selectionSeq: req.selectionSeq, execution: null });
      case 'release': return response(req, { sessionId: req.sessionId, released: true });
      case 'delete': return response(req, { sessionId: req.sessionId, deleted: true });
      case 'task-watch':
      case 'task-get': return response(req, task(req.sessionId));
      case 'send': return response(req, running(req, 'accepted'));
      case 'stop': return response(req, saved(req.target, 'stopped'));
      case 'answer': return response(req, running(req.target));
      case 'status': return response(req, saved(req.target));
      case 'cancel': return response(req, { outcome: 'cancelled', closeId: req.closeId, revision: req.revision });
      default: return assistantWindowFailure('UNAVAILABLE');
    }
  }
  vi.stubGlobal('window', { electron: { assistantWindow: { invoke, onEvent: listen(streams), onTask: listen(watches) } } });
  function batch(turn: AssistantTurnV1, ...events: unknown[]) {
    const frame = { ...assistantTurnRef(turn), version: 1, windowId: owner.windowId, type: 'batch_events', events };
    streams.forEach(listener => listener(frame));
    return frame;
  }
  function finish(turn: AssistantTurnV1, content: string) {
    batch(turn, { type: 'done', data: { content } }, { type: 'settled', data: saved(turn) });
  }
  function notify(snapshot: ReturnType<typeof task>, windowId = owner.windowId) {
    const event = { version: 1, type: 'agent_task_runtime_state', windowId, sessionId: snapshot.sessionId, snapshot };
    watches.forEach(listener => listener(event));
  }
  function requests<T extends Request['op']>(op: T) {
    return calls.filter((req): req is AssistantWindowRequestV1<T> => req.op === op);
  }
  const session = (id = 'A') => manager.state.sessions.get(id)!;
  const summary = (id = 'A') => manager.state.summaries.get(id)!;
  const contents = (id = 'A') => session(id).messages.map(message => message.content);
  return { store, manager, session, contents, summary, calls, requests, hooks, pause, streams, watches, batch, finish, notify };
}

const delta = (text: string) => ({ type: 'text_delta', data: { delta: text } });
const tool = { toolCallId: 'tool-1', toolName: 'preview' };
const question = { toolCallId: 'question-1', toolName: 'ask_user_question' };

describe('OS.26 assistant window', () => {
  it('T09/T13 leaves renderer destruction to Electron without registering Web listeners or sending DELETE', async () => {
    const { manager, watches, streams } = fixture();
    const addEventListener = vi.fn();
    Object.assign(window, { addEventListener, removeEventListener: vi.fn() });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await manager.select('A');
    await manager.send('A', 'hello');
    manager.dispose();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(watches.size + streams.size).toBe(0);
  });

  it.each(['A', 'B'])('T01 accepts both questions before the first delta, %s settles first', async first => {
    const { manager, calls, requests, streams, watches, finish, contents, summary } = fixture();
    const events: string[] = [];
    manager.subscribeEvents((id, event) => events.push(id + '/' + event.type));
    await manager.create('A', options);
    expect(calls.map(c => c.op)).toEqual(['issue', 'create', 'bind', 'select', 'task-watch']);
    expect(await manager.send('A', '你好')).toBe(true);
    await manager.create('B', options);
    expect(await manager.send('B', '你好')).toBe(true);
    expect(streams.size).toBe(2);
    expect(watches.size).toBe(2);
    expect(requests('send').map(r => [r.sessionId, r.content])).toEqual([['A', '你好'], ['B', '你好']]);
    const [a, b] = requests('send');
    expect(a!.requestId).not.toBe(b!.requestId);
    expect(a!.streamId).not.toBe(b!.streamId);
    const order = first === 'A' ? [a!, b!] : [b!, a!];
    for (const turn of order) finish(turn, '来自' + turn.sessionId);
    expect(contents()).toEqual(['你好', '来自A']);
    expect(contents('B')).toEqual(['你好', '来自B']);
    expect(events).toEqual(['A/agent_start', 'B/agent_start', ...order.flatMap(t =>
      [t.sessionId + '/message_end', t.sessionId + '/agent_end'])]);
    expect(streams.size).toBe(0);
    expect(summary().unread).toBe(true);
    expect(summary('B').unread).toBe(false);
    manager.markDisplayed('A');
    expect(summary().unread).toBe(true);
    await manager.select('A');
    expect(summary().unread).toBe(true);
    manager.markDisplayed('A');
    expect(summary().unread).toBe(false);
    expect(requests('send')).toHaveLength(2);
    manager.dispose();
    expect(watches.size).toBe(0);
  });

  it.each(['first', 'text', 'tool'])('T02 switches at %s without replacing the live stream or its tools', async phase => {
    const { manager, requests, calls, batch, finish, contents, session, summary } = fixture();
    await manager.select('A');
    manager.markDisplayed('A', true);
    await manager.send('A', '你好');
    const a = requests('send')[0]!;
    if (phase !== 'first') batch(a, delta('半句'));
    if (phase === 'tool') batch(a, { type: 'tool_start', data: tool });
    manager.setVisible(false);
    expect(manager.state.visible).toBe(false);
    manager.setVisible(true);
    await manager.newSession(options);
    expect(manager.state.selectedId).not.toBe('A');
    const size = calls.length;
    await manager.select('A');
    expect(calls.slice(size).map(c => c.op)).toEqual(['select']);
    expect(requests('issue')).toHaveLength(1);
    expect(requests('restore')).toHaveLength(1);
    expect(requests('stop')).toHaveLength(0);
    expect(requests('send')).toHaveLength(1);
    expect(summary().welcomed).toBe(true);
    if (phase !== 'first') expect(contents()).toEqual(['你好', '半句']);
    if (phase === 'tool') expect(session().tools[0]?.id).toBe(tool.toolCallId);
    finish(a, '半句后续');
    expect(session().tools).toEqual([]);
    expect(contents()).toEqual(['你好', '半句后续']);
  });

  it('T03 routes tool receipts, artifacts, images, usage and saved replies to their session only', async () => {
    const { manager, requests, session, batch, summary } = fixture();
    const events: string[] = [];
    manager.subscribeEvents((id, event) => events.push(id + '/' + event.type));
    await manager.select('A');
    const images = [{ path: 'image.png', mimeType: 'image/png' as const }];
    await manager.send('A', '你好', images);
    await manager.select('B');
    await manager.send('B', '你好');
    const a = requests('send')[0]!;
    const untouched = session('B');
    const listener = vi.fn();
    manager.subscribeSession('B', listener);
    const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10 };
    batch(a, delta('前文'), { type: 'assistant_message', data: { content: '前文' } },
      { type: 'tool_start', data: tool },
      { type: 'tool_end', data: { ...tool, toolCallId: 'other' } },
      { type: 'tool_end', data: { ...tool, result: 'preview-A' } },
      { type: 'artifact_changed', data: { path: 'A' } },
      { type: 'tool_start', data: question },
      { type: 'tool_end', data: { ...question, result: '问题' } },
      delta('请选择'), { type: 'done', data: { content: '请选择', usage } });
    expect(summary()).toMatchObject({ phase: 'saving', unread: false, canDelete: false });
    expect(await manager.deleteSession('A')).toBe(false);
    batch(a, { type: 'settled', data: saved(a, 'waiting_user') });
    expect(session().messages).toMatchObject([{ images }, { content: '前文' }, { content: '请选择', usage }]);
    expect(session().toolExecutions?.map(t => t.result)).toEqual(['preview-A', '问题']);
    expect(events).toEqual(['A/agent_start', 'B/agent_start', 'A/tool_execution_start', 'A/tool_execution_end',
      'A/artifact_changed', 'A/tool_execution_start', 'A/tool_execution_end', 'A/message_end', 'A/agent_end']);
    expect(summary().phase).toBe('waiting_user');
    expect(session().artifactVersion).toBe(1);
    expect(session('B')).toBe(untouched);
    expect(listener).not.toHaveBeenCalled();
    expect(await manager.answer('B', question.toolCallId, '选择')).toBe(false);
    expect(await manager.answer('A', question.toolCallId, '选择')).toBe(false);
    await manager.select('A');
    expect(await manager.answer('A', 'wrong', '选择')).toBe(false);
    expect(await manager.answer('A', question.toolCallId, '选择')).toBe(true);
    expect(requests('send')[2]).toMatchObject({ sessionId: 'A', replyTo: { toolCallId: question.toolCallId } });
    expect(requests('answer')).toHaveLength(0);
  });

  it('T03 targets a blocked tool without starting another turn and isolates background failure', async () => {
    const { manager, batch, requests, summary, session } = fixture();
    await manager.select('A');
    await manager.send('A', 'ask');
    const a = requests('send')[0]!;
    batch(a, { type: 'tool_start', data: question }, { type: 'status', data: running(a, 'waiting_user') });
    expect(await manager.answer('A', 'wrong', 'yes')).toBe(false);
    expect(await manager.answer('A', question.toolCallId, 'yes')).toBe(true);
    expect(requests('answer')[0]?.target).toEqual(assistantTurnRef(a));
    expect(requests('send')).toHaveLength(1);
    await manager.select('B');
    await manager.send('B', 'ask');
    batch(a, { type: 'error', data: { code: 'EXECUTION_FAILED' } },
      { type: 'settled', data: { ...saved(a), state: 'failed', code: 'EXECUTION_FAILED' } });
    expect(summary().phase).toBe('failed');
    expect(session().error?.code).toBe('EXECUTION_FAILED');
    expect(session('B').error).toBeNull();
    expect(summary('B').phase).toBe('accepted');
  });

  it('T04 gates the entire switch, releases both superseded reservations and commits only the latest restore', async () => {
    const { manager, requests, pause, batch, contents } = fixture();
    await manager.select('A');
    await manager.send('A', '你好');
    const slow = pause('restore');
    const b = manager.select('B');
    const req = await slow.started;
    expect(await manager.send('A', 'blocked')).toBe(false);
    expect(await manager.send('B', 'blocked')).toBe(false);
    const bind = pause('bind');
    const c = manager.select('C');
    const binding = await bind.started;
    expect(await manager.select('D')).toBe(true);
    bind.resolve(response(binding, { sessionId: 'C', execution: null }));
    expect(await c).toBe(false);
    slow.resolve(response(req, history('B')));
    expect(await b).toBe(false);
    batch(requests('send')[0]!, delta('仍在执行'));
    expect(contents()).toEqual(['你好', '仍在执行']);
    expect(manager.state.selectedId).toBe('D');
    expect(requests('select').map(r => r.selectionSeq)).toEqual([1, 4]);
    expect(requests('release').map(r => r.sessionId)).toEqual(['C', 'B']);
    expect(requests('send')).toHaveLength(1);
    expect(requests('stop')).toHaveLength(0);
  });

  it.each(['restore', 'bind', 'select'] as const)('T04 preserves original deltas on %s failure', async op => {
    const { manager, pause, requests, batch, contents, session } = fixture();
    await manager.select('A');
    await manager.send('A', '你好');
    const gate = pause(op);
    const switching = manager.select('B');
    await gate.started;
    batch(requests('send')[0]!, delta('新内容'));
    gate.resolve({ ...assistantWindowFailure('CORRUPT_SESSION'),
      error: { code: 'CORRUPT_SESSION', message: 'secret', retryable: false } });
    expect(await switching).toBe(false);
    expect(manager.state.selectedId).toBe('A');
    expect(manager.state.selectionError?.message).not.toContain('secret');
    expect(contents()).toEqual(['你好', '新内容']);
    expect(session('B')).toBeUndefined();
    expect(requests('release').map(r => r.sessionId)).toEqual(op === 'restore' ? [] : ['B']);
    expect(requests('stop')).toHaveLength(0);
  });

  it('T04 serializes release of a superseded create before restoring the same ID', async () => {
    const { manager, calls, pause, requests } = fixture();
    const create = pause('create');
    const first = manager.create('B', options);
    const req = await create.started;
    const release = pause('release');
    const next = manager.select('B');
    create.resolve(response(req, history('B')));
    const retiring = await release.started;
    expect(requests('restore')).toHaveLength(0);
    release.resolve(response(retiring, { sessionId: 'B', released: true }));
    expect(await first).toBe(false);
    expect(await next).toBe(true);
    expect(calls.map(r => r.op)).toEqual(['issue', 'create', 'release', 'restore', 'bind', 'select', 'task-watch']);
  });

  it('T04 defers abandoned reservations while frozen and retries a failed release without rebinding', async () => {
    const { manager, pause, hooks, requests } = fixture();
    const gate = pause('restore');
    const switching = manager.select('B');
    const req = await gate.started;
    hooks.set('preflight', r => response(r, { closeId: 'c', revision: 1, executions: [] }));
    expect(await manager.preflightClose()).not.toBeNull();
    gate.resolve(response(req, history('B')));
    expect(await switching).toBe(false);
    expect(requests('release')).toHaveLength(0);
    hooks.set('release', () => assistantWindowFailure('RELEASE_FAILED'));
    expect(await manager.cancelClose()).toBe(true);
    expect(requests('release')).toHaveLength(1);
    hooks.delete('release');
    await manager.collectIdle();
    await manager.collectIdle();
    expect(requests('release').map(r => r.sessionId)).toEqual(['B', 'B']);
    expect(requests('bind')).toHaveLength(0);
    expect(requests('stop')).toHaveLength(0);
  });

  it('T04 never releases or stops a busy session identified by a superseded binding', async () => {
    const { manager, pause, requests } = fixture();
    const gate = pause('bind');
    const switching = manager.select('B');
    const req = await gate.started;
    await manager.select('A');
    gate.resolve(response(req, { sessionId: 'B', execution: running({
      sessionId: 'B', requestId: 'turn', streamId: 'stream',
    }) }));
    expect(await switching).toBe(false);
    await manager.collectIdle();
    expect(requests('release')).toHaveLength(0);
    expect(requests('stop')).toHaveLength(0);
  });

  it('T04 reselects A when B committed on the host but C failed before the B receipt', async () => {
    const { manager, hooks, pause, requests, session } = fixture();
    await manager.select('B');
    await manager.select('A');
    const content = session();
    const gate = pause('select');
    const b = manager.select('B');
    const req = await gate.started;
    let host = 'B';
    hooks.set('restore', () => assistantWindowFailure('NOT_FOUND'));
    hooks.set('select', r => {
      if (r.op !== 'select') throw new Error();
      host = r.sessionId;
      return response(r, { sessionId: host, selectionSeq: r.selectionSeq, execution: null });
    });
    hooks.set('send', r => r.op === 'send' && host === r.sessionId
      ? response(r, running(r, 'accepted')) : assistantWindowFailure('STALE_SELECTION'));
    expect(await manager.select('C')).toBe(false);
    expect(host).toBe('A');
    expect(manager.state.selectionError?.code).toBe('NOT_FOUND');
    gate.resolve(response(req, { sessionId: 'B', selectionSeq: 3, execution: null }));
    expect(await b).toBe(false);
    expect(session()).toBe(content);
    expect(await manager.send('A', '继续')).toBe(true);
    expect(requests('select').map(r => [r.sessionId, r.selectionSeq])).toEqual([['B', 1], ['A', 2], ['B', 3], ['A', 5]]);
    expect(requests('restore').map(r => r.sessionId)).toEqual(['B', 'A', 'C']);
    expect(requests('send')).toHaveLength(1);
    expect(requests('release')).toHaveLength(0);
  });

  it('T04 never lets a late foreground repair overwrite a newer selection', async () => {
    const { manager, hooks, pause, requests } = fixture();
    await manager.select('B');
    await manager.select('A');
    const gate = pause('select');
    const b = manager.select('B');
    const req = await gate.started;
    const repair = pause('select');
    hooks.set('restore', () => assistantWindowFailure('NOT_FOUND'));
    const c = manager.select('C');
    const retry = await repair.started;
    expect(await manager.send('A', 'blocked')).toBe(false);
    expect(await manager.create('D', options)).toBe(true);
    repair.resolve(response(retry, { sessionId: 'A', selectionSeq: 5, execution: null }));
    gate.resolve(response(req, { sessionId: 'B', selectionSeq: 3, execution: null }));
    expect(await c).toBe(false);
    expect(await b).toBe(false);
    expect(manager.state).toMatchObject({ selectedId: 'D', switchingId: null, selectionError: null, selectionSeq: 6 });
    expect(await manager.send('D', '继续')).toBe(true);
    expect(requests('send')).toHaveLength(1);
  });

  it('T04 forbids empty reuse and deletion before acceptance and while unsaved, deletes idle without selecting', async () => {
    const { manager, pause, requests, batch, summary, hooks } = fixture();
    await manager.create('A', options);
    expect(manager.canReuse('A')).toBe(true);
    const gate = pause('send');
    const sending = manager.send('A', '你好');
    const req = await gate.started;
    expect(manager.canReuse('A')).toBe(false);
    expect(await manager.deleteSession('A')).toBe(false);
    expect(await manager.send('A', 'again')).toBe(false);
    await manager.newSession(options);
    const a = requests('send')[0]!;
    gate.resolve(response(req, running(a, 'accepted')));
    await sending;
    batch(a, delta('内容'), { type: 'settled', data: {
      ...running(a), state: 'save_failed', code: 'SAVE_FAILED',
    } });
    expect(summary()).toMatchObject({ phase: 'save_failed', canDelete: false, canReuse: false });
    expect(await manager.release('A')).toBe(false);
    expect(await manager.deleteSession('A')).toBe(false);
    expect(requests('delete')).toHaveLength(0);
    hooks.set('list', r => response(r, { count: 1, sessions: [row('A')] }));
    await manager.list();
    expect(manager.canReuse('A')).toBe(false);
    expect(await manager.queryStatus('A')).toBe(true);
    expect(manager.canReuse('A')).toBe(false);
    expect(await manager.deleteSession('A')).toBe(true);
    expect(requests('select')).toHaveLength(2);
    expect(requests('restore')).toHaveLength(0);
  });

  it('T05 reports stop success when the host settles before its IPC receipt while B keeps running', async () => {
    const { manager, hooks, batch, session, requests, streams } = fixture();
    await manager.select('A');
    await manager.send('A', 'first');
    await manager.select('B');
    await manager.send('B', 'second');
    await manager.select('A');
    hooks.set('stop', req => {
      if (req.op !== 'stop') throw new Error();
      const stopped = saved(req.target, 'stopped');
      batch(req.target, delta('部分回复'), { type: 'settled', data: stopped });
      return response(req, stopped);
    });
    expect(await manager.stop('A')).toBe(true);
    expect(session().execution).toMatchObject({ state: 'stopped', saved: true });
    expect(session().messages[1]).toMatchObject({ stopped: true, content: '部分回复' });
    expect(session('B').execution).toMatchObject({ state: 'accepted', saved: false });
    expect(requests('stop')).toHaveLength(1);
    expect(requests('status')).toHaveLength(0);
    expect(streams.size).toBe(1);
  });

  it('T05 suppresses old callbacks, nested batches, render timers and a late stop receipt', async () => {
    vi.useFakeTimers();
    const { manager, requests, pause, batch, streams, contents, summary, session } = fixture();
    await manager.select('A');
    await manager.send('A', '第一次');
    const first = requests('send')[0]!;
    const staleCallback = [...streams][0]!;
    batch(first, delta('等待计时器提交的部分回复'));
    await manager.select('B');
    await manager.send('B', '同一时间');
    await manager.select('A');
    const gate = pause('stop');
    const stopping = manager.stop('A', first);
    const req = await gate.started;
    expect(await manager.send('A', '重复')).toBe(false);
    expect(requests('stop')[0]?.target).toEqual(assistantTurnRef(first));
    batch(first, { type: 'settled', data: saved(first, 'stopped') });
    expect(session().messages[1]).toMatchObject({ stopped: true, content: '等待计时器提交的部分回复' });
    await manager.send('A', '第二次');
    const next = requests('send')[2]!;
    staleCallback(batch(first, delta('旧消息'), { type: 'settled', data: saved(first) }));
    batch(next, { ...delta('跨会话'), sessionId: 'B' }, { ...delta('跨轮'), streamId: first.streamId }, delta('新'));
    gate.resolve(response(req, saved(first, 'stopped')));
    expect(await stopping).toBe(true);
    vi.advanceTimersByTime(100);
    expect(await manager.stop('A', first)).toBe(false);
    expect(contents()).toEqual(['第一次', '等待计时器提交的部分回复', '第二次', '新']);
    expect(summary('B').phase).toBe('accepted');
    expect(streams.size).toBe(2);
    expect(requests('stop')).toHaveLength(1);
    manager.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(streams.size).toBe(0);
  });

  it('T05 stops before first text without fabricating a reply and queries uncertain acceptance exactly once', async () => {
    const { manager, hooks, requests, session, summary } = fixture();
    await manager.select('A');
    hooks.set('send', () => { throw new Error('secret'); });
    hooks.set('status', () => assistantWindowFailure('DISCONNECTED'));
    expect(await manager.send('A', '你好')).toBe(false);
    expect(summary()).toMatchObject({ phase: 'unknown', canDelete: false, canReuse: false });
    expect(await manager.send('A', '你好')).toBe(false);
    expect(requests('send')).toHaveLength(1);
    expect(requests('status').map(r => r.target)).toEqual([assistantTurnRef(requests('send')[0]!)]);
    expect(await manager.stop('A')).toBe(true);
    expect(session().messages).toMatchObject([{ role: 'user', content: '你好', stopped: true }]);
    expect(summary().phase).toBe('stopped');
  });

  it('T05 keeps task watches alive and rejects stale task IDs, revisions, epochs and late control responses', async () => {
    const { manager, hooks, requests, watches, notify, session, summary, pause } = fixture();
    const active: Partial<AgentTaskExecutionStateV1> = {
      status: 'running', mode: 'task_running', requestId: 'create-1', taskId: 'T',
      expectedRevision: 4, expectedCursor: '4', bridgeEpoch: 2,
    };
    hooks.set('task-create', req => response(req, task('A', active)));
    await manager.select('A');
    const draft = { requestId: 'create-1', objective: '执行任务' };
    expect(await manager.createTask('A', draft)).toBe(true);
    expect(await manager.send('A', '冲突')).toBe(false);
    expect(await manager.createTask('A', draft)).toBe(false);
    const control = pause('task-control');
    const stopping = manager.controlTask('A', 'stop');
    const req = await control.started;
    expect(req).toMatchObject({ action: 'stop', taskId: 'T', expectedRevision: 4, expectedCursor: '4', bridgeEpoch: 2 });
    await manager.select('B');
    expect(watches.size).toBe(2);
    expect(await manager.send('B', '聊天')).toBe(true);
    expect(await manager.createTask('B', draft)).toBe(false);
    const latest = task('A', { ...active, expectedRevision: 5, expectedCursor: '5', status: 'waiting_user' });
    notify(latest);
    notify(task('A', { ...active, bridgeEpoch: 1, expectedRevision: 10 }));
    notify(task('A', { ...active, taskId: 'other', expectedRevision: 10 }));
    notify(task('A', { ...active, expectedRevision: 10 }), 'other-window');
    notify(task('A', { ...active, expectedRevision: 5, expectedCursor: 'stale' }));
    control.resolve(response(req, task('A', { ...active, status: 'paused' })));
    await stopping;
    expect(session().task).toEqual(latest);
    expect(summary().phase).toBe('waiting_user');
    expect(session('B').task?.execution.status).toBe('idle');
    expect(await manager.replyToTask('A', '回复')).toBe(false);
    await manager.select('A');
    expect(await manager.send('A', '普通消息')).toBe(false);
    expect(await manager.replyToTask('A', '已确认')).toBe(true);
    expect(requests('send')[1]).toMatchObject({ sessionId: 'A',
      replyTo: { taskId: 'T', expectedRevision: 5, bridgeEpoch: 2 } });
    expect(requests('task-watch')).toHaveLength(2);
    expect(requests('task-create')).toHaveLength(1);
    manager.dispose();
    notify(latest);
    expect(watches.size).toBe(0);
    expect(manager.state.sessions.size).toBe(0);
  });

  it('T05 buffers early IPC events and never regresses to the late accepted receipt', async () => {
    const { manager, pause, requests, batch, summary, contents, streams } = fixture();
    await manager.create('A', options);
    const gate = pause('send');
    const send = manager.send('A', '问题');
    const req = await gate.started;
    const a = requests('send')[0]!;
    batch(a, delta('回答'), { type: 'done', data: { content: '回答' } }, { type: 'settled', data: saved(a) });
    expect(contents()).toEqual(['问题']);
    gate.resolve(response(req, running(a, 'accepted')));
    await send;
    expect(contents()).toEqual(['问题', '回答']);
    expect(summary().phase).toBe('completed');
    expect(streams.size).toBe(0);
  });

  it('T09/T11 coalesces close, allows progress during confirmation and retries only confirmed failures', async () => {
    const { manager, hooks, requests, batch, contents, summary, streams } = fixture();
    await manager.select('A');
    await manager.send('A', '你好');
    const a = requests('send')[0]!;
    const ref = assistantTurnRef(a);
    const close = { closeId: 'close-1', revision: 2 };
    const preview = { ...close, executions: [{ ...ref, title: '同名' }] };
    hooks.set('preflight', req => response(req, preview));
    const checking = manager.preflightClose();
    expect(manager.preflightClose()).toBe(checking);
    expect(await checking).toEqual(preview);
    expect(await manager.select('B')).toBe(false);
    batch(a, delta('进展'));
    expect(await manager.cancelClose()).toBe(true);
    expect(contents()).toEqual(['你好', '进展']);
    expect(streams.size).toBe(1);
    await manager.select('B');
    await manager.preflightClose();
    expect(await manager.send('B', '阻止')).toBe(false);
    hooks.set('confirm', req => response(req, { ...close, outcome: 'incomplete',
      results: [{ ...ref, state: 'save_failed', code: 'SAVE_FAILED' }] }));
    const confirming = manager.confirmClose();
    expect(manager.confirmClose()).toBe(confirming);
    await confirming;
    expect(manager.state.close.phase).toBe('incomplete');
    expect(summary().phase).toBe('save_failed');
    expect(requests('confirm')[0]?.targets).toEqual([ref]);
    hooks.set('retry', req => response(req, { outcome: 'closed', ...close }));
    await manager.retryClose();
    expect(manager.state.close.phase).toBe('closed');
    expect(requests('retry')).toHaveLength(1);
    expect(requests('retry')[0]).not.toHaveProperty('targets');
    expect(requests('confirm')).toHaveLength(1);
    expect(requests('preflight')).toHaveLength(2);
    expect(requests('stop')).toHaveLength(0);
    manager.dispose();
    expect(streams.size).toBe(0);
  });

  it('T11 keeps the window on failure and requires explicit confirmation of a changed target set', async () => {
    const { manager, hooks, requests } = fixture();
    hooks.set('preflight', () => assistantWindowFailure('DISCONNECTED'));
    expect(await manager.preflightClose()).toBeNull();
    expect(manager.state.close.phase).toBe('failed');
    expect(await manager.confirmClose()).toBeNull();
    await manager.cancelClose();
    const empty = { closeId: 'c', revision: 1, executions: [] };
    hooks.set('preflight', req => response(req, empty));
    await manager.preflightClose();
    const changed = { ...empty, revision: 2, executions: [
      { sessionId: 'A', streamId: 'next', requestId: 'new', title: 'A' },
    ] };
    hooks.set('confirm', req => response(req, { outcome: 'reconfirm', preview: changed }));
    await manager.confirmClose();
    expect(manager.state.close).toMatchObject({ phase: 'preview', preview: changed });
    expect(requests('confirm')).toHaveLength(1);
    expect(await manager.cancelClose()).toBe(true);
    expect(requests('cancel')[0]?.revision).toBe(2);
  });

  it('T13 loads 1000 summaries lazily, keeps old stopped projections, reclaims idle bindings and subscriptions', async () => {
    const { manager, store, requests, streams, watches, session, summary, hooks, batch, finish } = fixture();
    const log = vi.spyOn(console, 'log');
    const info = vi.spyOn(console, 'info');
    const error = vi.spyOn(console, 'error');
    const rows = Array.from({ length: 1000 }, (_, i) => row(String(i), 2));
    hooks.set('list', req => response(req, { count: rows.length, sessions: rows }));
    const start = performance.now();
    await manager.list();
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(manager.state.history).toHaveLength(1000);
    expect(manager.state.sessions.size).toBe(0);
    expect(watches.size).toBe(0);
    hooks.set('restore', req => response(req, history('0', [
      { role: 'user', content: '旧问题' }, { role: 'assistant', content: '部分', stopped: true },
    ])));
    const before = performance.now();
    const select = manager.select('0');
    expect(manager.state.switchingId).toBe('0');
    const feedback = performance.now() - before;
    expect(feedback).toBeLessThan(500);
    await select;
    expect(session('0').messages[1]?.stopped).toBe(true);
    hooks.delete('restore');
    const unsubscribe = vi.fn();
    const subscribe = store.subscribe;
    store.subscribe = listener => {
      const release = subscribe(listener);
      return () => { unsubscribe(); release(); };
    };
    const off = manager.subscribeSession('0', vi.fn());
    off();
    off();
    manager.subscribeSession('0', vi.fn());
    await manager.send('0', 'private-input');
    await manager.select('1');
    const a = requests('send')[0]!;
    const summaries = manager.state.summaries;
    batch(a, delta('文字'));
    const runningSummaries = manager.state.summaries;
    expect(runningSummaries).not.toBe(summaries);
    batch(a, delta('更新'));
    expect(manager.state.summaries).toBe(runningSummaries);
    await manager.collectIdle(Date.now() + 31 * 60_000);
    expect(requests('release')).toHaveLength(0);
    finish(a, '文字更新');
    await manager.collectIdle(Date.now() + 31 * 60_000);
    expect(requests('release').map(r => r.sessionId)).toEqual(['0']);
    expect(session('0')).toBeUndefined();
    expect(summary('0').unread).toBe(true);
    expect(watches.size).toBe(1);
    expect(streams.size).toBe(0);
    await manager.select('0');
    expect(requests('restore').map(r => r.sessionId)).toEqual(['0', '1', '0']);
    expect(summary('0').unread).toBe(true);
    manager.markDisplayed('0');
    expect(summary('0').unread).toBe(false);
    manager.dispose();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    expect(watches.size).toBe(0);
    expect(JSON.stringify([log.mock.calls, error.mock.calls, info.mock.calls])).not.toContain('private-');
    info.mockRestore();
    console.info('T13 list ms', elapsed, 'feedback ms', feedback);
  });

  it('T03 marks a minimized result unread until visible and rejects a malformed display before binding', async () => {
    const { manager, requests, session, summary, hooks, finish } = fixture();
    await manager.select('A');
    await manager.send('A', 'question');
    manager.setVisible(false);
    finish(requests('send')[0]!, 'answer');
    manager.markDisplayed('A');
    expect(summary().unread).toBe(true);
    manager.setVisible(true);
    manager.markDisplayed('A');
    expect(summary().unread).toBe(false);
    hooks.set('restore', req => response(req, history('B', [null])));
    expect(await manager.select('B')).toBe(false);
    expect(manager.state.selectionError?.code).toBe('CORRUPT_SESSION');
    expect(session('B')).toBeUndefined();
    expect(requests('bind').map(r => r.sessionId)).toEqual(['A']);
    expect(requests('release').map(r => r.sessionId)).toEqual(['B']);
  });

  it('T04 discards late select and list responses without losing new bindings or reviving deleted history', async () => {
    const { manager, pause, requests, watches } = fixture();
    await manager.select('A');
    const first = pause('select');
    const b = manager.select('B');
    const request = await first.started;
    const slowList = pause('list');
    const list = manager.list();
    const old = await slowList.started;
    await manager.create('C', options);
    first.resolve(response(request, { sessionId: 'B', execution: null, selectionSeq: 2 }));
    slowList.resolve(response(old, { count: 1, sessions: [row('A')] }));
    expect(await list).toBeNull();
    expect(await b).toBe(false);
    expect(manager.state.history[0]?.sessionId).toBe('C');
    expect(manager.state.selectedId).toBe('C');
    expect(requests('release').map(r => r.sessionId)).toEqual(['B']);
    const pending = pause('list');
    const listing = manager.list();
    const stale = await pending.started;
    expect(await manager.deleteSession('A')).toBe(true);
    pending.resolve(response(stale, { count: 1, sessions: [row('A')] }));
    await listing;
    expect(manager.state.history.map(item => item.sessionId)).toEqual(['C']);
    expect(watches.size).toBe(1);
  });

  it('T05 rolls back rejected sends and restores a pending question with exact tool identity', async () => {
    const { manager, hooks, requests, session, contents } = fixture();
    hooks.set('restore', req => response(req, {
      ...history('A', [{ role: 'user', content: '你好', timestamp: 3 }]),
      toolExecutions: [{ ...question, result: 'choose', timestamp: 4, isError: false }],
    }));
    await manager.select('A');
    hooks.set('send', () => assistantWindowFailure('SESSION_BUSY'));
    expect(await manager.answer('A', question.toolCallId, 'yes')).toBe(false);
    expect(session().pendingQuestionId).toBe(question.toolCallId);
    expect(contents()).toEqual(['你好']);
    expect(session().error?.code).toBe('SESSION_BUSY');
    expect(requests('status')).toHaveLength(0);
    hooks.delete('send');
    expect(await manager.answer('A', question.toolCallId, 'yes')).toBe(true);
    expect(session().pendingQuestionId).toBeNull();
  });

  it('T05 allows planning to be stopped without reviving it from the late creation response', async () => {
    const { manager, hooks, notify, pause, summary, session } = fixture();
    await manager.select('A');
    const gate = pause('task-create');
    const planning = manager.createTask('A', { requestId: 'draft', objective: 'draft' });
    const req = await gate.started;
    notify(task('A', { requestId: 'draft', status: 'planning', mode: 'task_planning', updatedAt: '2026-01-02' }));
    hooks.set('task-control', r => response(r, task('A', {
      requestId: 'draft', status: 'cancelled', updatedAt: '2026-01-03',
    })));
    expect(await manager.stop('A')).toBe(true);
    gate.resolve(response(req, task('A', { requestId: 'draft', status: 'running', taskId: 'obsolete' })));
    expect(await planning).toBe(false);
    expect(session().task?.execution.status).toBe('cancelled');
    expect(summary().phase).not.toBe('running');
  });

  it('T05/T11 never treats in-flight submission as idle when preflight overtakes acceptance', async () => {
    const { manager, pause, hooks, requests, summary } = fixture();
    await manager.create('A', options);
    const gate = pause('send');
    const sending = manager.send('A', '你好');
    const req = await gate.started;
    hooks.set('preflight', r => response(r, { closeId: 'c', revision: 1, executions: [] }));
    hooks.set('status', () => assistantWindowFailure('NOT_FOUND'));
    expect(await manager.preflightClose()).toBeNull();
    expect(manager.state.close.phase).toBe('failed');
    expect(await manager.confirmClose()).toBeNull();
    expect(requests('confirm')).toHaveLength(0);
    expect(await manager.cancelClose()).toBe(true);
    gate.resolve(response(req, running(requests('send')[0]!, 'accepted')));
    expect(await sending).toBe(true);
    expect(summary().canDelete).toBe(false);
    expect(requests('send')).toHaveLength(1);
  });

  it('T13 fails closed on an old bridge and shares one authorization among concurrent requests', async () => {
    const { manager, pause, requests } = fixture();
    const gate = pause('issue');
    const list = manager.list();
    const select = manager.select('A');
    await gate.started;
    gate.resolve({ success: true });
    expect(await list).toBeNull();
    expect(await select).toBe(false);
    expect(manager.state.listError?.code).toBe('UNAVAILABLE');
    expect(manager.state.selectionError?.code).toBe('UNAVAILABLE');
    expect(requests('issue')).toHaveLength(1);
    expect(requests('restore')).toHaveLength(0);
  });

  it('T01/T02/T05 keeps both Web SSE requests live, verifies a disconnect and cancels readers on teardown', async () => {
    const manager = new SessionManager({ scope, store: createStore<AssistantWindowState>(createAssistantWindowState) });
    managers.push(manager);
    const calls: Request[] = [];
    const readers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const cancelled: string[] = [];
    const checked = deferred<void>();
    function write(controller: ReadableStreamDefaultController<Uint8Array>, value: unknown) {
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(value) + '\r\n\r\n'));
    }
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const req: Request = JSON.parse(String(init.body));
      calls.push(req);
      switch (req.op) {
        case 'issue': return Response.json(response(req, owner));
        case 'restore': return Response.json(response(req, history(req.sessionId)));
        case 'bind': return Response.json(response(req, { sessionId: req.sessionId, execution: null }));
        case 'select': return Response.json(response(req, {
          sessionId: req.sessionId, execution: null, selectionSeq: req.selectionSeq,
        }));
        case 'status': return Response.json(response(req, saved(req.target, 'stopped')));
        case 'task-get': return Response.json(response(req, task(req.sessionId)));
        case 'task-watch':
        case 'send': {
          const key = req.op + req.sessionId;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              readers.set(key, controller);
              write(controller, response(req, req.op === 'task-watch' ? task(req.sessionId) : running(req, 'accepted')));
            },
            cancel() { cancelled.push(key); },
          }), { headers: { 'Content-Type': 'text/event-stream' } });
        }
        default: return Response.json(assistantWindowFailure('UNAVAILABLE'));
      }
    });
    manager.subscribeSession('A', session => { if (session?.execution?.saved) checked.resolve(); });
    await manager.select('A');
    await manager.send('A', '你好');
    await manager.select('B');
    await manager.send('B', '你好');
    expect(cancelled).toEqual([]);
    const sends = calls.filter(req => req.op === 'send');
    expect(sends).toHaveLength(2);
    const a = readers.get('sendA')!;
    write(a, { ...assistantTurnRef(sends[0]!), version: 1, windowId: owner.windowId, ...delta('部分内容') });
    a.close();
    await checked.promise;
    expect(calls.filter(req => req.op === 'status')).toMatchObject([{ target: assistantTurnRef(sends[0]!) }]);
    expect(manager.state.sessions.get('A')?.messages[1]).toMatchObject({ content: '部分内容', stopped: true });
    expect(manager.state.sessions.get('B')?.messages).toHaveLength(1);
    expect(calls.filter(req => req.op === 'send')).toHaveLength(2);
    expect(cancelled).toEqual([]);
    manager.dispose();
    expect(cancelled).toEqual(['sendB']);
  });

  it('T05 validates the watch receipt before applying buffered task events and guards a late task-get', async () => {
    const { manager, pause, notify, session, summary, requests } = fixture();
    const start = pause('task-watch');
    const choosing = manager.select('A');
    const req = await start.started;
    const active: Partial<AgentTaskExecutionStateV1> = {
      mode: 'task_running', taskId: 'A-task', expectedRevision: 2, status: 'running',
    };
    notify(task('A', { ...active, taskId: 'old', expectedRevision: 90 }));
    notify(task('A', { ...active, expectedRevision: 3 }));
    start.resolve(response(req, task('A', active)));
    await choosing;
    expect(session().task?.execution).toMatchObject({ taskId: 'A-task', expectedRevision: 3 });
    expect(await manager.replyToTask('A', 'no blocker')).toBe(false);
    expect(await manager.release('A')).toBe(false);
    const check = pause('task-get');
    const checking = manager.refreshTask('A');
    const query = await check.started;
    await manager.select('B');
    notify(task('A', { ...active, status: 'completed', expectedRevision: 4 }));
    check.resolve(response(query, task('A', active)));
    await checking;
    expect(summary()).toMatchObject({ phase: 'completed', unread: true });
    expect(session().task?.execution.expectedRevision).toBe(4);
    expect(requests('task-watch')).toHaveLength(2);
  });

  it('T05 targets the bound scheduled task and waits for host durability even if its task card already ended', async () => {
    const { manager, hooks, requests, pause, notify, summary } = fixture();
    const turn = { requestId: 'task', sessionId: 'A', streamId: 'continuation' };
    const execution = { ...running(turn, 'scheduled'), taskId: 'T', kind: 'task' };
    hooks.set('select', r => r.op === 'select' && response(r, { sessionId: 'A', selectionSeq: r.selectionSeq, execution }));
    hooks.set('task-watch', r => response(r, task('A', {
      status: 'running', taskId: 'T', mode: 'task_running', expectedRevision: 1,
    })));
    await manager.select('A');
    expect(summary().phase).toBe('scheduled');
    const check = pause('status');
    notify(task('A', { status: 'completed', taskId: 'T', expectedRevision: 2 }));
    const req = await check.started;
    expect(summary().canDelete).toBe(false);
    expect(await manager.send('A', 'still busy')).toBe(false);
    const settled = deferred<void>();
    manager.subscribeSession('A', next => { if (next?.execution?.saved) settled.resolve(); });
    check.resolve(response(req, { ...saved(turn), taskId: 'T', kind: 'task' }));
    await settled.promise;
    expect(summary().phase).toBe('completed');
    expect(requests('status')[0]?.target).toEqual(turn);
    expect(requests('send')).toHaveLength(0);
  });

  it('T05 rechecks timeouts without replaying a prompt and keeps the original stream until settlement', async () => {
    const { manager, hooks, streams, requests, batch, summary } = fixture();
    await manager.select('A');
    await manager.send('A', 'once');
    const turn = requests('send')[0]!;
    hooks.set('stop', () => assistantWindowFailure('STOP_TIMEOUT'));
    hooks.set('status', req => response(req, { ...running(turn, 'unknown'), code: 'STOP_TIMEOUT' }));
    expect(await manager.stop('A')).toBe(false);
    expect(summary().phase).toBe('unknown');
    expect(await manager.send('A', 'blocked')).toBe(false);
    expect(streams.size).toBe(1);
    batch(turn, { type: 'settled', data: saved(turn, 'stopped') });
    expect(streams.size).toBe(0);
    expect(requests('status')).toHaveLength(1);
    expect(requests('send')).toHaveLength(1);
  });

  it('T11 retains lock and targets after cancel/confirm errors, releases only after a closed receipt', async () => {
    const { manager, hooks, watches, requests } = fixture();
    await manager.select('A');
    const ref = { closeId: 'close', revision: 2 };
    hooks.set('preflight', req => response(req, { ...ref, executions: [] }));
    hooks.set('cancel', () => assistantWindowFailure('DISCONNECTED'));
    hooks.set('confirm', () => assistantWindowFailure('STOP_TIMEOUT'));
    await manager.preflightClose();
    expect(await manager.cancelClose()).toBe(false);
    expect(await manager.send('A', 'blocked')).toBe(false);
    expect(await manager.confirmClose()).toBeNull();
    expect(watches.size).toBe(1);
    expect(manager.state.close.phase).toBe('incomplete');
    hooks.set('retry', req => response(req, { ...ref, outcome: 'closed' }));
    expect(await manager.retryClose()).toMatchObject({ outcome: 'closed' });
    expect(watches.size).toBe(0);
    expect(requests('confirm')).toHaveLength(1);
    expect(await manager.select('B')).toBe(false);
    expect(await manager.cancelClose()).toBe(false);
  });

  it('T05 protects a task with ambiguous admission until an authoritative refresh and never resends it', async () => {
    const { manager, pause, hooks, requests, summary, session } = fixture();
    await manager.select('A');
    hooks.set('task-create', () => assistantWindowFailure('DISCONNECTED'));
    const checking = pause('task-get');
    const creating = manager.createTask('A', { requestId: 'plan', objective: 'plan' });
    await checking.started;
    expect(await manager.send('A', 'blocked')).toBe(false);
    expect(await manager.deleteSession('A')).toBe(false);
    checking.resolve(assistantWindowFailure('DISCONNECTED'));
    expect(await creating).toBe(false);
    expect(summary()).toMatchObject({ phase: 'unknown', canDelete: false, canReuse: false });
    hooks.set('task-get', req => response(req, task('A', {
      requestId: 'plan', taskId: 'task-a', mode: 'task_running', status: 'running', expectedRevision: 1,
    })));
    expect(await manager.refreshTask('A')).toBe(true);
    expect(summary().phase).toBe('running');
    expect(session().taskError).toBeNull();
    expect(requests('task-create')).toHaveLength(1);
    expect(requests('send')).toHaveLength(0);
  });

  it('T05 reconnects a failed task watch and keeps a release failure recoverable', async () => {
    const { manager, hooks, requests, watches, summary, session } = fixture();
    hooks.set('task-watch', () => assistantWindowFailure('DISCONNECTED'));
    await manager.select('A');
    expect(watches.size).toBe(0);
    expect(summary().phase).toBe('unknown');
    expect(await manager.send('A', 'blocked')).toBe(false);
    hooks.delete('task-watch');
    expect(await manager.refreshTask('A')).toBe(true);
    expect(session().taskError).toBeNull();
    expect(await manager.controlTask('A', 'resume')).toBe(false);
    await manager.select('B');
    hooks.set('release', () => assistantWindowFailure('RELEASE_FAILED'));
    expect(await manager.release('A')).toBe(false);
    expect(watches.size).toBe(2);
    hooks.delete('release');
    const releasing = manager.release('A');
    expect(manager.release('A')).toBe(releasing);
    await releasing;
    expect(watches.size).toBe(1);
    expect(requests('release')).toHaveLength(2);
  });
});
