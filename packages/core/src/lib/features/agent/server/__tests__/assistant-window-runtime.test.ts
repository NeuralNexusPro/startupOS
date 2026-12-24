// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import {
  assistantTurnRef, type AssistantStreamEventV1, type AssistantWindowDataV1, type AssistantWindowOperation,
  type AssistantWindowIdentityV1, type AssistantWindowResponseV1,
} from '../../../../integrations/pi-agent/assistant-window';
import type { AssistantWindowHost, AssistantWindowOptions } from '../index';
import type { MemoryCore } from '../../../../../modules/memory-core';

import { getModel } from '@originos/pi-agent-adapter/ai';

const root = await mkdtemp(path.join(os.tmpdir(), 'os26-execution-'));
vi.stubEnv('DATA_ROOT', root);
vi.stubEnv('ANTHROPIC_API_KEY', 'test-fixture');
const { assistantWindowService: service, agentManager, agentSessionService: store } = await import('../index');
const { readSessionAttachment } = await import('../../session-attachments');
const { launch } = await import('../../../services/launcher');
const { getToolContext } = await import('../../../../integrations/pi-agent/tools/context');
const frozenContext = await import('../../../../integrations/pi-agent/session-prompt-context');
const { SessionManager, createAssistantWindowState } = await import('../../../../integrations/pi-agent/hooks');
const { MemoryProvider, HistoryStore } = await import('../../../../../modules/memory-core');
const { PatternProvider } = await import('../../cognitive/pattern');
const scope = { projectId: 'assistant', entryId: 'assistant', entryType: 'agent' as const };
const hosts: AssistantWindowHost[] = [];
let sequence = 0;

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

function data<K extends AssistantWindowOperation>(result: AssistantWindowResponseV1, op: K): AssistantWindowDataV1[K] {
  if (!result.success || result.op !== op) throw new Error(JSON.stringify(result));
  return result.data as AssistantWindowDataV1[K];
}

async function issue(host: AssistantWindowHost = { kind: 'web', visitorId: randomUUID(), scope }) {
  hosts.push(host);
  const window = data(await service.handle(host, { version: 1, op: 'issue', requestId: randomUUID(), scope }), 'issue');
  return client(window, host);
}

function client(window: AssistantWindowIdentityV1, host: AssistantWindowHost) {
  const request = (op: AssistantWindowOperation, fields: Record<string, unknown> = {}, options?: AssistantWindowOptions) =>
    service.handle(host, { version: 1, requestId: randomUUID(), op, window, ...fields }, { launch, ...options });
  const call = async <K extends AssistantWindowOperation>(op: K, fields: Record<string, unknown> = {}, options?: AssistantWindowOptions) =>
    data(await request(op, fields, options), op);
  const select = (sessionId: string) => call('select', { sessionId, selectionSeq: ++sequence });
  const open = async (sessionId: string, restore = false) => {
    const display = restore ? await call('restore', { sessionId })
      : await call('create', { sessionId, projectName: 'name', agentBaseDir: '/forged', systemPrompt: 'forged' });
    await call('bind', { sessionId });
    await select(sessionId);
    return display;
  };
  const close = async (options?: AssistantWindowOptions) => {
    const preview = await call('preflight');
    return call('confirm', { closeId: preview.closeId, revision: preview.revision, targets: preview.executions.map(assistantTurnRef) }, options);
  };
  return { window, host, request, call, select, open, close };
}

function sessionEnd(id: string) {
  const cognitive = Reflect.get(agentManager.getAgent(id)!, '__originosCognitiveManager') as {
    on_session_end(messages: unknown[]): Promise<void>;
  };
  return vi.spyOn(cognitive, 'on_session_end');
}

function provider(id: string, releaseOnAbort = true) {
  const agent = agentManager.getAgent(id)!;
  // Exercise real OriginOSAgent / AgentManager. Only the Pi provider is controlled.
  const pi = Reflect.get(agent, 'agent') as {
    prompt: (text: unknown) => Promise<void>;
    abort: () => void;
    emit: (event: unknown) => void;
  };
  const entered = gate();
  const finish = gate();
  const aborted = gate();
  const prompt = vi.spyOn(pi, 'prompt').mockImplementation(async () => {
    entered.open();
    await finish.promise;
  });
  const abort = vi.spyOn(pi, 'abort').mockImplementation(() => {
    aborted.open();
    if (releaseOnAbort) finish.open();
  });
  const delta = (text: string) => pi.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  const done = (text: string) => {
    const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop',
      usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, secret: 'hidden' } };
    pi.emit({ type: 'message_end', message });
    pi.emit({ type: 'agent_end', messages: [message] });
    finish.open();
  };
  return { agent, pi, entered, finish, aborted, prompt, abort, delta, done };
}

function send(c: ReturnType<typeof client>, id: string, fields = {}, options: AssistantWindowOptions = {}) {
  const target = { sessionId: id, requestId: randomUUID(), streamId: randomUUID() };
  const events: AssistantStreamEventV1[] = [];
  const settled = gate();
  const body = { ...target, content: '你好', ...fields };
  const accepted = c.call('send', body, {
    onEvent(event) {
      events.push(event);
      if (event.type === 'settled' || (event.type === 'status' && event.data.state === 'save_failed')) settled.open();
    }, ...options,
  });
  return { target, events, accepted, settled, body };
}

// Emit the Pi lifecycle from the prompt's async context, including the turn receipt.
async function completeTurn(c: ReturnType<typeof client>, id: string) {
  const p = provider(id);
  p.prompt.mockImplementationOnce(async () => {
    p.pi.emit({ type: 'message_end', message: { role: 'user', content: '你好' } });
    const message = { role: 'assistant', content: [{ type: 'text', text: '收到' }], stopReason: 'stop' };
    p.pi.emit({ type: 'message_end', message });
    p.pi.emit({ type: 'turn_end', message, toolResults: [] });
    p.pi.emit({ type: 'agent_end', messages: [message] });
  });
  const turn = send(c, id);
  await turn.accepted;
  await turn.settled.promise;
  return p;
}

const read = async (id: string) => (await store.getSession(id, scope.projectId))!;
beforeAll(async () => {
  await mkdir(path.join(root, 'agents', scope.entryId), { recursive: true });
  await writeFile(path.join(root, 'agents', scope.entryId, 'Agent.md'), 'Trusted agent fixture');
});
beforeEach(() => {
  // The global Pi double omits model.api. Use the production custom-model fallback.
  vi.mocked(getModel).mockImplementation(() => { throw new Error('fixture model'); });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map(host => service.destroy(host, undefined, 300)));
  agentManager.destroyAll();
  await rm(path.join(root, 'projects'), { recursive: true, force: true });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('OS.26 production assistant window service', () => {
  it.each([true, false])('T01 concurrent same-text prompts before either first token, A first = %s', async first => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    const display = await c.open(a);
    expect(JSON.stringify(display)).not.toMatch(/forged|Trusted agent fixture|llmConfig|apiKey/);
    expect((await read(a)).systemPrompt).toContain('Trusted agent fixture');
    expect(display.workingDirectory).toBe(path.join(root, 'agents', scope.entryId));
    const A = provider(a);
    const one = send(c, a);
    await one.accepted;
    await A.entered.promise;
    await c.open(b);
    const B = provider(b);
    const two = send(c, b);
    await two.accepted;
    await B.entered.promise;
    expect(A.prompt).toHaveBeenCalledTimes(1);
    expect(B.prompt).toHaveBeenCalledTimes(1);
    await c.select(a);
    expect(agentManager.getAgent(a)).toBe(A.agent);
    expect(A.abort).not.toHaveBeenCalled();
    const pairs = [[A, one, a], [B, two, b]] as const;
    for (const [p, turn, id] of first ? pairs : [...pairs].reverse()) {
      p.delta('答'); p.delta('答');
      p.done('答' + id);
      await turn.settled.promise;
      expect(turn.events.filter(e => e.type === 'text_delta')).toHaveLength(1);
      expect(turn.events.slice(-2).map(e => e.type)).toEqual(['done', 'settled']);
      expect(turn.events.every(e => e.sessionId === id && e.streamId === turn.target.streamId)).toBe(true);
      expect((await read(id)).messages.map(m => m.content)).toEqual(['你好', '答' + id]);
      expect((await read(id)).messages[1]?.usage?.totalTokens).toBe(3);
      expect(p.prompt).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(turn.events)).not.toMatch(/windowToken|hidden/);
    }
    expect((await c.close()).outcome).toBe('closed');
  });

  it('T14 skips both providers and history projection on idle create and restore, keeping the retryable hook', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    await c.open(b);
    const first = sessionEnd(a);
    const state = vi.spyOn(agentManager.getAgent(a)!, 'getSessionState');
    const memory = vi.spyOn(MemoryProvider.prototype, 'on_session_end').mockResolvedValue(null);
    const pattern = vi.spyOn(PatternProvider.prototype, 'on_session_end').mockResolvedValue(undefined);
    const history = vi.spyOn(HistoryStore.prototype, 'readAll');
    expect(await c.close()).toMatchObject({ outcome: 'closed' });
    expect(first.mock.calls).toEqual([[[]]]);
    expect(state).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();

    await store.addMessage(a, { role: 'user', content: '只查看已保存历史' }, scope.projectId);
    const next = await issue();
    expect((await next.open(a, true)).messages).toHaveLength(1);
    history.mockClear();
    const restoredState = vi.spyOn(agentManager.getAgent(a)!, 'getSessionState');
    expect(await next.close()).toMatchObject({ outcome: 'closed' });
    await agentManager.shutdown();
    expect(restoredState).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    expect(memory).not.toHaveBeenCalled();
    expect(pattern).not.toHaveBeenCalled();
  });

  it('T14 closes, reopens and closes the same history during slow analysis, keeping all three new sources', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const entered = gate(), finish = gate();
    const sync = vi.spyOn(MemoryProvider.prototype, 'sync_turn');
    const pattern = vi.spyOn(PatternProvider.prototype, 'on_session_end').mockResolvedValue(undefined);
    const owners: unknown[] = [];
    const memory = vi.spyOn(MemoryProvider.prototype, 'on_session_end').mockImplementation(async function (
      this: InstanceType<typeof MemoryProvider>,
    ) {
      owners.push((Reflect.get(this, 'core') as MemoryCore).ownership);
      entered.open();
      await finish.promise;
      return null;
    });
    const first = await completeTurn(c, id);
    const second = await completeTurn(c, id);
    const history = vi.spyOn(HistoryStore.prototype, 'readAll');
    try {
      expect(await c.close({ timeoutMs: 250 })).toMatchObject({ outcome: 'closed' });
      expect(service.isManaged(id)).toBe(false);
      expect(agentManager.hasAgent(id)).toBe(false);
      expect(getToolContext(id)).toEqual({});
      await entered.promise;
      expect(history).not.toHaveBeenCalled();
      const next = await issue();
      expect((await next.open(id, true)).messages).toHaveLength(4);
      history.mockClear();
      const third = await completeTurn(next, id);
      expect(await next.close({ timeoutMs: 250 })).toMatchObject({ outcome: 'closed' });
      expect(history).not.toHaveBeenCalled();
      expect(memory).toHaveBeenCalledOnce();
      expect(pattern).not.toHaveBeenCalled();
      expect([first, second, third].map(p => p.prompt.mock.calls.length)).toEqual([1, 1, 1]);
      const saved = await read(id);
      const draining = vi.fn();
      const shutdown = agentManager.shutdown().then(draining);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(draining).not.toHaveBeenCalled();
      finish.open();
      await shutdown;
      expect(memory.mock.calls).toEqual([[[], { incremental: true }], [[], { incremental: true }]]);
      expect(pattern).toHaveBeenCalledTimes(2);
      expect(owners).toEqual([0, 1].map(() => expect.objectContaining({
        sessionId: id, ownerScope: 'agent', ownerId: scope.entryId, ownerDirectory: path.join(root, 'agents', scope.entryId),
      })));
      expect(sync.mock.calls.map(([turn]) => turn.source)).toEqual(saved.messages.filter(m => m.role === 'user')
        .map(m => expect.objectContaining({ sessionId: id, messageId: m.id })));
      expect(sync.mock.calls.map(([turn]) => turn.turnNumber)).toEqual([1, 2, 1]);
      expect((await read(id)).messages).toEqual(saved.messages);
      expect(agentManager.hasAgent(id)).toBe(false);
    } finally { finish.open(); }
  });

  it('T14 never starts analysis on cancellation or a failed peer, and coalesces repeated retries', async () => {
    const host = { kind: 'electron' as const, nativeWindowId: 1, instanceId: randomUUID(), scope };
    const a = await issue(host), b = await issue({ ...host, nativeWindowId: 2, instanceId: randomUUID() });
    const id = randomUUID(), peer = randomUUID();
    await a.open(id);
    await b.open(peer);
    const memory = vi.spyOn(MemoryProvider.prototype, 'on_session_end').mockResolvedValue(null);
    const pattern = vi.spyOn(PatternProvider.prototype, 'on_session_end').mockResolvedValue(undefined);
    const prepare = sessionEnd(id);
    const failed = sessionEnd(peer).mockRejectedValueOnce(new Error('private'));
    await completeTurn(a, id);
    await service.prepareNativeClose().finish('cancel');
    expect(prepare).not.toHaveBeenCalled();
    const plan = service.prepareNativeClose();
    expect((await plan.finish('confirm')).map(item => item.result.outcome)).toEqual(['incomplete', 'incomplete']);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(memory).not.toHaveBeenCalled();
    expect(pattern).not.toHaveBeenCalled();
    expect(service.isManaged(id)).toBe(true);
    const retries = await Promise.all([plan.finish('retry'), plan.finish('retry')]);
    expect(retries.flat().every(item => item.result.outcome === 'closed')).toBe(true);
    await agentManager.shutdown();
    expect(prepare).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledTimes(2);
    expect(memory).toHaveBeenCalledOnce();
    expect(pattern).toHaveBeenCalledOnce();
  });

  it('T05 registers before first await, rejects duplicates and quarantines late stop and event batches', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    const A = provider(a);
    const first = send(c, a);
    const duplicate = c.call('send', first.body);
    const second = c.request('send', { ...first.body, requestId: randomUUID(), streamId: randomUUID() });
    const deletion = c.request('delete', { sessionId: a });
    expect(await duplicate).toMatchObject(first.target);
    expect(await second).toMatchObject({ success: false, error: { code: 'SESSION_BUSY' } });
    expect(await deletion).toMatchObject({ success: false, error: { code: 'SESSION_BUSY' } });
    expect(await c.request('send', { ...first.body, content: 'changed' })).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    await A.entered.promise;
    await c.open(b);
    const B = provider(b);
    const other = send(c, b);
    await B.entered.promise;
    await c.select(a);
    A.delta('一半<th'); A.delta('ink>private');
    const target = first.target;
    expect(await c.call('stop', { target })).toMatchObject({ saved: true, state: 'stopped' });
    expect((await read(a)).messages[1]).toMatchObject({ content: '一半', metadata: { assistantTurnState: 'stopped' } });
    expect(JSON.stringify(first.events)).not.toContain('private');
    expect(A.prompt).toHaveBeenCalledTimes(1);
    const next = provider(a);
    const third = send(c, a);
    await next.entered.promise;
    next.pi.emit({ type: 'batch_events', ...target, events: [{ type: 'text_delta', delta: 'late' }] });
    expect(await c.call('stop', { target })).toMatchObject({ state: 'stopped' });
    expect(await c.request('stop', { target: { ...target, streamId: 'fake' } })).toMatchObject({ error: { code: 'STALE_EXECUTION' } });
    expect(next.abort).not.toHaveBeenCalled();
    expect(B.abort).not.toHaveBeenCalled();
    B.done('乙');
    next.done('第二轮');
    await Promise.all([other.settled.promise, third.settled.promise]);
    expect(JSON.stringify(third.events)).not.toContain('late');
    expect((await read(a)).messages.map(m => m.content)).toEqual(['你好', '一半', '你好', '第二轮']);
  });

  it('T06 validates host, entry, paths, session data and exclusive ownership even before bind', async () => {
    const owner = await issue();
    const other = await issue();
    const id = randomUUID();
    const release = service.acquireLegacy(id);
    expect(await owner.request('create', { sessionId: id, projectName: 'secret' })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    release!();
    await owner.call('create', { sessionId: id, projectName: 'secret' });
    expect(service.acquireLegacy(id)).toBeNull();
    expect(service.acquireLegacy(id.toUpperCase())).toBeNull();
    expect(await other.request('restore', { sessionId: id })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    expect(await other.request('delete', { sessionId: id })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    expect(await other.call('list')).toEqual({ sessions: [], count: 0 });
    expect(await client(owner.window, other.host).request('list')).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    expect(await client({ ...owner.window, windowToken: 'fake' }, owner.host).request('preflight')).toMatchObject({ error: { code: 'WINDOW_EXPIRED' } });
    for (const invalid of ['..', 'a/b', 'a\\b', 'NUL', '.sessions-index', 'x%2fy']) {
      expect(await owner.request('restore', { sessionId: invalid })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    }
    const wrong = await store.createSession({ projectId: scope.projectId, projectName: 'private', agentType: 'assistant',
      projectContext: { ...scope, entryType: 'role-agent' } });
    expect(await owner.request('restore', { sessionId: wrong.sessionId })).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    expect(JSON.stringify(await owner.call('list'))).not.toContain('private');
    expect(await owner.request('select', { sessionId: id, selectionSeq: 1 })).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    await owner.call('bind', { sessionId: id });
    await owner.select(id);
    expect(await owner.request('select', { sessionId: id, selectionSeq: 0 })).toMatchObject({ error: { code: 'STALE_SELECTION' } });
    await owner.close();
    expect(await owner.request('list')).toMatchObject({ error: { code: 'WINDOW_EXPIRED' } });
    await other.open(id, true);
    await other.call('release', { sessionId: id });
    await other.call('delete', { sessionId: id });
    expect(await read(id)).toBeNull();
  });

  it('T06 rejects legacy launcher and runtime refreshes without disturbing an active window', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    const context = getToolContext(id);
    const prompt = vi.spyOn(p.agent, 'setSystemPrompt');
    const model = vi.spyOn(p.agent, 'setModel');
    const sessionContext = vi.spyOn(p.agent, 'setSessionContext');
    const other = 'other-assistant';
    await mkdir(path.join(root, 'agents', other), { recursive: true });
    await writeFile(path.join(root, 'agents', other, 'Agent.md'), 'Other agent fixture');
    for (const attempt of [{ entryId: other, sessionId: id }, { entryId: scope.entryId, restoreSessionId: id }]) {
      expect(await launch({ entryType: 'agent', isWindowBound: true, ...attempt })).toMatchObject({
        success: false, error: 'WINDOW_CONFLICT', systemPrompt: '', baseDir: '', sessionId: '',
      });
    }
    expect(await store.getSession(id, other)).toBeNull();
    const forged = { ...await read(id), systemPrompt: 'forged' };
    await expect(agentManager.getOrCreateAgent(id, other, { systemPrompt: 'forged', isWindowBound: true }))
      .rejects.toThrow('WINDOW_CONFLICT');
    await expect(agentManager.getOrCreateAgent(id.toUpperCase(), other)).rejects.toThrow('WINDOW_CONFLICT');
    await expect(agentManager.restoreAgentRuntime(forged)).rejects.toThrow('WINDOW_CONFLICT');
    await expect(agentManager.getOrRestoreAgentRuntime(forged)).rejects.toThrow('WINDOW_CONFLICT');
    await expect(agentManager.getOrCreateTaskRuntime(forged, { persist: vi.fn() })).rejects.toThrow('WINDOW_CONFLICT');
    expect(prompt).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    expect(sessionContext).not.toHaveBeenCalled();
    expect(getToolContext(id)).toBe(context);
    expect(agentManager.getAgent(id)).toBe(p.agent);
    expect(p.abort).not.toHaveBeenCalled();
    p.done('仍在原窗口');
    await turn.settled.promise;
    expect((await read(id)).messages.at(-1)?.content).toBe('仍在原窗口');
    expect(await c.close()).toMatchObject({ outcome: 'closed' });
    expect(await launch({ ...scope, restoreSessionId: id })).toMatchObject({ success: true, sessionId: id });
    expect(await agentManager.getOrRestoreAgentRuntime(await read(id))).toBe(agentManager.getAgent(id));
  });

  it('T06 reserves before the first read and protects launcher creation on both sides of registration', async () => {
    const c = await issue();
    const id = randomUUID();
    const before = gate(), start = gate(), registered = gate(), finish = gate();
    const create = c.call('create', { sessionId: id, projectName: 'test' }, {
      launch: async input => {
        before.open();
        await start.promise;
        const result = await launch(input);
        registered.open();
        await finish.promise;
        return result;
      },
    });
    await before.promise;
    expect(await launch({ ...scope, sessionId: id, isWindowBound: true }))
      .toMatchObject({ success: false, error: 'WINDOW_CONFLICT' });
    expect(await store.getSession(id, scope.projectId)).toBeNull();
    start.open();
    await registered.promise;
    const agent = agentManager.getAgent(id);
    expect(agent).toBeTruthy();
    expect(await launch({ ...scope, restoreSessionId: id })).toMatchObject({ success: false, error: 'WINDOW_CONFLICT' });
    finish.open();
    await create;
    await c.call('bind', { sessionId: id });
    await c.select(id);
    expect(agentManager.getAgent(id)).toBe(agent);
  });

  it('T06 refuses a window reservation while older legacy creation or hydration is in flight', async () => {
    const c = await issue();
    const id = randomUUID();
    const old = agentManager.getOrCreateAgent(id, scope.projectId, { agentType: 'skill' });
    expect(await c.request('create', { sessionId: id, projectName: 'test' })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    expect(await old).toBe(agentManager.getAgent(id));
    expect(service.isManaged(id)).toBe(false);
    agentManager.removeAgent(id);
    await c.open(id);
    await c.call('release', { sessionId: id });
    const stored = await read(id);
    const resume = gate();
    vi.spyOn(frozenContext, 'loadFrozenSessionContext').mockImplementationOnce(async () => {
      await resume.promise;
      return 'old context';
    });
    const restoring = agentManager.restoreAgentRuntime(stored);
    expect(await c.request('restore', { sessionId: id })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    expect(service.isManaged(id)).toBe(false);
    resume.open();
    await restoring;
    expect(agentManager.hasAgent(id)).toBe(true);
  });

  it('T06 keeps pending window hydration private and rejects a legacy launcher arriving late', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    await c.call('release', { sessionId: id });
    const stored = await read(id);
    const reading = gate(), resume = gate();
    vi.spyOn(store, 'getSession').mockImplementationOnce(async () => {
      reading.open();
      await resume.promise;
      return stored;
    });
    const legacy = launch({ ...scope, restoreSessionId: id });
    await reading.promise;
    const entered = gate(), hydrate = gate();
    vi.spyOn(frozenContext, 'loadFrozenSessionContext').mockImplementationOnce(async () => {
      entered.open();
      await hydrate.promise;
      return 'window context';
    });
    const opening = c.open(id, true);
    await entered.promise;
    const acquire = agentManager.getOrRestoreAgentRuntime(stored);
    const restore = agentManager.restoreAgentRuntime(stored);
    const denied = Promise.all([acquire, restore].map(work => expect(work).rejects.toThrow('WINDOW_CONFLICT')));
    hydrate.open();
    await denied;
    await opening;
    const agent = agentManager.getAgent(id);
    resume.open();
    expect(await legacy).toMatchObject({ success: false, error: 'WINDOW_CONFLICT' });
    expect(agentManager.getAgent(id)).toBe(agent);
    await c.select(id);
  });

  it('T06 releases a failed launch and revokes its detached callbacks before the ID is reused', async () => {
    const c = await issue();
    const id = randomUUID();
    const late = gate();
    let detached!: Promise<unknown>;
    expect(await c.request('create', { sessionId: id, projectName: 'test' }, {
      launch: async () => {
        detached = late.promise.then(() => agentManager.getOrCreateAgent(id, scope.projectId));
        throw new Error('private failure');
      },
    })).toMatchObject({ success: false, error: { code: 'RESTORE_FAILED' } });
    expect(service.isManaged(id)).toBe(false);
    late.open();
    await expect(detached).rejects.toThrow('WINDOW_CONFLICT');
    expect(agentManager.hasAgent(id)).toBe(false);
    expect(await launch({ ...scope, sessionId: id })).toMatchObject({ success: true, sessionId: id });
  });

  it('T10 stops before user persistence, closes only after saving and rejects replay on restore', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const gateWrite = gate();
    const save = store.saveAssistantTurn.bind(store);
    vi.spyOn(store, 'saveAssistantTurn').mockImplementationOnce(async (...args: Parameters<typeof save>) => {
      await gateWrite.promise;
      return save(...args);
    });
    const turn = send(c, id);
    const preview = await c.call('preflight');
    expect(preview.executions.map(assistantTurnRef)).toEqual([turn.target]);
    const closing = c.close();
    await p.aborted.promise;
    expect(service.isManaged(id)).toBe(true);
    gateWrite.open();
    expect(await closing).toMatchObject({ outcome: 'closed' });
    expect(p.prompt).not.toHaveBeenCalled();
    expect((await read(id)).messages).toMatchObject([{ role: 'user', content: '你好', metadata: { assistantTurnState: 'stopped' } }]);
    const reopened = await issue();
    expect((await reopened.open(id, true)).messages).toMatchObject([{ role: 'user', stopped: true }]);
    expect(await reopened.request('send', turn.body)).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    expect((await reopened.call('preflight')).executions).toHaveLength(0);
  });

  it('T10 filters tool payloads, persists a terminated question as idle and limits reply to its call', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    const call = { toolName: 'ask_user_question', toolCallId: 'ask-1' };
    p.pi.emit({ type: 'tool_execution_start', ...call, args: { secret: 'private' } });
    expect((await c.call('status', { target: turn.target })).state).toBe('waiting_user');
    const preview = await c.call('preflight');
    expect(preview.executions).toHaveLength(1);
    await c.call('cancel', { closeId: preview.closeId, revision: preview.revision });
    const result = { terminate: true, content: [{ type: 'text', text: 'private' }], details: {
      type: call.toolName, question: '哪个？', options: [{ label: '甲', description: 'A', secret: 'private' }] } };
    for (let i = 0; i < 2; i++) p.pi.emit({ type: 'tool_execution_end', ...call, result, isError: false });
    p.finish.open();
    await turn.settled.promise;
    expect(turn.events.at(-1)).toMatchObject({ type: 'settled', data: { state: 'waiting_user', saved: true } });
    expect(JSON.stringify(turn.events)).not.toContain('private');
    expect((await read(id)).messages.map(m => m.role)).toEqual(['user', 'toolResult']);
    expect((await c.call('preflight')).executions).toHaveLength(0);
    await c.close();
    const second = await issue();
    const history = await second.open(id, true);
    expect(history.toolExecutions).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain('private');
    const body = { ...turn.body, requestId: randomUUID(), streamId: randomUUID() };
    expect(await second.request('send', body)).toMatchObject({ error: { code: 'STALE_EXECUTION' } });
    const reply = provider(id);
    const next = send(second, id, { replyTo: { toolCallId: call.toolCallId }, content: '甲' });
    await reply.entered.promise;
    reply.done('已选择甲');
    await next.settled.promise;
    expect((await read(id)).messages.map(m => m.role)).toEqual(['user', 'toolResult', 'user', 'assistant']);
  });

  it('T11 cancel, changed targets, shrinking snapshot and timed out provider drain', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    const A = provider(a);
    const first = send(c, a);
    await A.entered.promise;
    const pre = await c.call('preflight');
    expect(await c.request('create', { sessionId: b, projectName: 'name' })).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    await c.call('cancel', { closeId: pre.closeId, revision: pre.revision });
    expect(A.abort).not.toHaveBeenCalled();
    await c.open(b);
    const B = provider(b, false);
    const second = send(c, b);
    await B.entered.promise;
    const { closeId, revision, executions } = await c.call('preflight');
    expect(executions).toHaveLength(2);
    expect(new Set(executions.map(item => item.title)).size).toBe(2);
    expect(await c.call('confirm', { closeId, revision, targets: [first.target] })).toMatchObject({ outcome: 'reconfirm' });
    A.done('自然完成');
    await first.settled.promise;
    const incomplete = await c.close({ timeoutMs: 5 });
    expect(incomplete).toMatchObject({ outcome: 'incomplete', results: expect.arrayContaining([
      expect.objectContaining({ sessionId: a, state: 'completed' }),
      expect.objectContaining({ sessionId: b, code: 'STOP_TIMEOUT' }),
    ]) });
    expect(A.abort).not.toHaveBeenCalled();
    expect(B.abort).toHaveBeenCalledTimes(1);
    expect(service.isManaged(a)).toBe(true);
    B.finish.open();
    await second.settled.promise;
    expect(await c.call('retry', { closeId, revision })).toMatchObject({ outcome: 'closed' });
    expect((await read(a)).messages[1]?.metadata?.['assistantTurnState']).toBe('completed');
  });

  it('T11 retries the identical final receipt after a lost acknowledgement without rerunning or duplicating', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const save = store.saveAssistantTurn.bind(store);
    const memory = vi.spyOn(MemoryProvider.prototype, 'on_session_end').mockResolvedValue(null);
    const pattern = vi.spyOn(PatternProvider.prototype, 'on_session_end').mockResolvedValue(undefined);
    const turn = send(c, id);
    await p.entered.promise;
    p.pi.emit({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] });
    p.delta('部分内容');
    const writes = vi.spyOn(store, 'saveAssistantTurn').mockImplementationOnce(async (...args: Parameters<typeof save>) => {
      await save(...args);
      throw new Error('private');
    });
    const { closeId, revision } = await c.call('preflight');
    expect(await c.close()).toMatchObject({ outcome: 'incomplete', results: [{ state: 'save_failed', code: 'SAVE_FAILED' }] });
    expect(turn.events.some(e => e.type === 'settled')).toBe(false);
    expect(service.isManaged(id)).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(memory).not.toHaveBeenCalled();
    expect(pattern).not.toHaveBeenCalled();
    expect(await c.call('retry', { closeId, revision })).toMatchObject({ outcome: 'closed' });
    expect(writes.mock.calls[1]).toEqual(writes.mock.calls[0]);
    expect(turn.events.filter(event => event.type === 'settled')).toHaveLength(1);
    expect((await read(id)).messages.map(m => m.content)).toEqual(['你好', '部分内容']);
    expect(p.abort).toHaveBeenCalledTimes(1);
    await agentManager.shutdown();
    expect(memory).toHaveBeenCalledOnce();
    expect(pattern).toHaveBeenCalledOnce();
  });

  it('T10 interrupts live pi-tasks planning before task_plan can be invoked', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const planning = gate(), release = gate();
    const save = store.updateSession.bind(store);
    vi.spyOn(store, 'updateSession').mockImplementation(async (...args: Parameters<typeof save>) => {
      if (args[1].taskRuntime?.execution.status === 'planning') {
        planning.open();
        await release.promise;
      }
      return save(...args);
    });
    const task = c.request('task-create', { sessionId: id, objective: '受控规划' });
    await Promise.race([planning.promise, task.then(result => { throw new Error(JSON.stringify(result)); })]);
    const preview = await c.call('preflight');
    expect(preview.executions).toHaveLength(1);
    const close = c.close();
    await p.aborted.promise;
    release.open();
    await task;
    expect(await close).toMatchObject({ outcome: 'closed' });
    expect(p.prompt).not.toHaveBeenCalled();
    expect((await read(id)).taskRuntime).toMatchObject({ execution: { status: 'cancelled' }, branchEntries: [] });
  });

  it('T05/T10 pauses a real task between continuations, excludes chat, disposes watchers and retains progress', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const waiting = gate(), resume = gate();
    const subscriber = vi.fn();
    const disconnected = new AbortController();
    await c.call('task-watch', { sessionId: id }, { onTask: subscriber, signal: disconnected.signal });
    disconnected.abort();
    const live = vi.fn(), end = vi.fn();
    await c.call('task-watch', { sessionId: id }, { onTask: live, onEnd: end });
    vi.spyOn(p.agent, 'waitForIdle').mockImplementationOnce(async () => { waiting.open(); await resume.promise; });
    const created = await c.call('task-create', { sessionId: id, objective: '管理任务', context: 'private' });
    expect(created.execution.status).toBe('running');
    expect(created.projection?.taskId).toBeTruthy();
    await waiting.promise;
    expect(await c.request('send', { sessionId: id, content: '你好', streamId: randomUUID() })).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    expect(await c.request('task-control', { sessionId: id, action: 'stop', taskId: 'forged',
      bridgeEpoch: created.execution.bridgeEpoch, expectedCursor: created.execution.expectedCursor,
      expectedRevision: created.execution.expectedRevision })).toMatchObject({ error: { code: 'TASK_CONFLICT' } });
    const close = c.close();
    await p.aborted.promise;
    resume.open();
    expect(await close).toMatchObject({ outcome: 'closed' });
    expect(p.prompt).not.toHaveBeenCalled();
    expect(subscriber).not.toHaveBeenCalled();
    expect(live.mock.calls.at(-1)?.[0].snapshot.execution.status).toBe('paused');
    expect(JSON.stringify(live.mock.calls)).not.toContain('private');
    expect(end).toHaveBeenCalledOnce();
    const stored = await read(id);
    expect(stored.taskRuntime?.execution).toMatchObject({ taskId: created.projection?.taskId, status: 'paused' });
    expect(stored.taskRuntime?.branchEntries.length).toBeGreaterThan(0);
    const next = await issue();
    await next.open(id, true);
    expect((await next.call('task-get', { sessionId: id })).execution).toMatchObject({ taskId: created.projection?.taskId, status: 'paused' });
    expect((await next.call('preflight')).executions).toHaveLength(0);
  });

  it('T10 web disconnect aborts just its turn, waits on the blocked tool and on idle', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    const A = provider(a);
    const stream = new AbortController();
    const first = send(c, a, {}, { signal: stream.signal });
    await A.entered.promise;
    const idle = gate();
    vi.spyOn(A.agent, 'waitForIdle').mockImplementationOnce(() => idle.promise);
    A.pi.emit({ type: 'tool_execution_start', toolCallId: 'q', toolName: 'ask_user_question' });
    await c.open(b);
    const B = provider(b);
    const second = send(c, b);
    await B.entered.promise;
    stream.abort();
    await A.aborted.promise;
    expect((await c.call('status', { target: first.target })).state).toBe('stopping');
    expect(B.abort).not.toHaveBeenCalled();
    B.done('B继续');
    await second.settled.promise;
    idle.open();
    expect(await c.call('stop', { target: first.target })).toMatchObject({ saved: true, state: 'stopped' });
    expect((await read(a)).messages).toHaveLength(1);
  });

  it('T11 keeps the real client, both bindings and task watches usable after a session-end failure', async () => {
    const host = { kind: 'electron' as const, nativeWindowId: 1, instanceId: randomUUID(), scope };
    hosts.push(host);
    const events = new Set<(event: AssistantStreamEventV1) => void>();
    const watchEnd = vi.fn();
    const invoke = async (request: { op: string }) => structuredClone(await service.handle(host, structuredClone(request), {
      launch, onEvent: event => events.forEach(receive => receive(structuredClone(event))),
      onTask: vi.fn(), onEnd: request.op === 'task-watch' ? watchEnd : undefined,
    }));
    vi.stubGlobal('window', { electron: { assistantWindow: {
      invoke, onTask: () => () => undefined,
      onEvent: (receive: (event: AssistantStreamEventV1) => void) => {
        events.add(receive);
        return () => events.delete(receive);
      },
    } } });
    const m = new SessionManager({ scope, store: createStore(createAssistantWindowState) });
    try {
      const a = randomUUID(), b = randomUUID();
      for (const id of [a, b]) expect(await m.create(id, { projectName: 'test' })).toBe(true);
      const first = sessionEnd(a).mockRejectedValueOnce(new Error('private'));
      const second = sessionEnd(b);
      await m.preflightClose();
      expect(await m.confirmClose()).toMatchObject({
        outcome: 'incomplete', results: [{ sessionId: a, state: 'release_failed', code: 'RELEASE_FAILED' }],
      });
      expect(await m.cancelClose()).toBe(true);
      expect(await m.select(a)).toBe(true);
      expect(await m.select(b)).toBe(true);
      expect(watchEnd).not.toHaveBeenCalled();
      const p = provider(b);
      expect(await m.send(b, '继续')).toBe(true);
      await p.entered.promise;
      p.done('已继续');
      await vi.waitFor(() => expect(m.state.sessions.get(b)?.execution?.saved).toBe(true));
      expect((await read(b)).messages.at(-1)?.content).toBe('已继续');
      await m.preflightClose();
      expect(await m.confirmClose()).toMatchObject({ outcome: 'closed' });
      expect(first).toHaveBeenCalledTimes(2);
      expect(second).toHaveBeenCalledTimes(2);
      expect(watchEnd).toHaveBeenCalledTimes(2);
    } finally { m.dispose(); }
  });

  it('T11 a late session-end hook cannot destroy the next turn after a timeout and cancel', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    await c.open(b);
    const late = gate();
    const first = sessionEnd(a).mockImplementationOnce(() => late.promise);
    const other = sessionEnd(b);
    const p = provider(a);
    const { closeId, revision } = await c.call('preflight');
    const result = await c.close({ timeoutMs: 10 });
    expect(result).toMatchObject({ outcome: 'incomplete', results: [{ sessionId: a, state: 'release_failed' }] });
    expect(first).toHaveBeenCalledOnce();
    expect(await c.call('cancel', { closeId, revision })).toMatchObject({ outcome: 'cancelled' });
    await c.select(b);
    await c.select(a);
    const next = send(c, a);
    await p.entered.promise;
    late.open();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(agentManager.getAgent(a)).toBe(p.agent);
    expect(p.abort).not.toHaveBeenCalled();
    expect(await c.call('status', { target: next.target })).toMatchObject({ saved: false });
    p.done('超时后继续');
    await next.settled.promise;
    expect((await read(a)).messages.at(-1)?.content).toBe('超时后继续');
    expect(await c.close()).toMatchObject({ outcome: 'closed' });
    expect(first).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledOnce();
  });

  it('T11 joins a timed out preparation on retry and commits both bindings once', async () => {
    const c = await issue();
    const a = randomUUID(), b = randomUUID();
    await c.open(a);
    await c.open(b);
    const slow = gate();
    const first = sessionEnd(a).mockImplementationOnce(() => slow.promise);
    const other = sessionEnd(b);
    const { closeId, revision } = await c.call('preflight');
    expect(await c.close({ timeoutMs: 10 })).toMatchObject({ outcome: 'incomplete' });
    expect([a, b].every(id => agentManager.hasAgent(id) && service.isManaged(id))).toBe(true);
    const retry = c.call('retry', { closeId, revision });
    const repeated = c.call('retry', { closeId, revision });
    expect(await c.request('cancel', { closeId, revision })).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    slow.open();
    expect(await Promise.all([retry, repeated])).toMatchObject([{ outcome: 'closed' }, { outcome: 'closed' }]);
    expect(first).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    expect([a, b].some(id => agentManager.hasAgent(id) || service.isManaged(id))).toBe(false);
  });

  it('T06/T11 aggregates native instances, cancels together and retries only failed release', async () => {
    const host = { kind: 'electron' as const, nativeWindowId: 1, instanceId: randomUUID(), scope };
    const a = await issue(host);
    const b = await issue({ ...host, nativeWindowId: 2, instanceId: randomUUID() });
    const id = randomUUID(), other = randomUUID();
    await a.open(id);
    await b.open(other);
    expect(await client(a.window, { ...host, instanceId: 'new' }).request('preflight')).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    const p = provider(id);
    send(a, id);
    await p.entered.promise;
    const plan = service.prepareNativeClose();
    expect(plan.previews.map(w => w.preview.executions.length)).toEqual([1, 0]);
    await plan.finish('cancel');
    expect(p.abort).not.toHaveBeenCalled();
    const first = sessionEnd(id).mockRejectedValueOnce(new Error('private'));
    const second = sessionEnd(other);
    const full = service.prepareNativeClose();
    const results = await full.finish('confirm');
    expect(results).toMatchObject([
      { result: { outcome: 'incomplete', results: [{ state: 'stopped' }, { sessionId: id, state: 'release_failed' }] } },
      { result: { outcome: 'incomplete', results: [] } },
    ]);
    expect([id, other].every(sessionId => service.isManaged(sessionId))).toBe(true);
    expect(await full.finish('retry')).toMatchObject([{ result: { outcome: 'closed' } }, { result: { outcome: 'closed' } }]);
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledOnce();
    expect(p.abort).toHaveBeenCalledOnce();
    expect(service.prepareNativeClose().previews).toEqual([]);
  });

  it('T11/T12 returns every native window to its original identity and live task watch after failed quit', async () => {
    const host = { kind: 'electron' as const, nativeWindowId: 1, instanceId: randomUUID(), scope };
    const a = await issue(host);
    const b = await issue({ ...host, nativeWindowId: 2, instanceId: randomUUID() });
    const id = randomUUID(), other = randomUUID();
    await a.open(id);
    await b.open(other);
    const onTask = vi.fn(), onEnd = vi.fn();
    await b.call('task-watch', { sessionId: other }, { onTask, onEnd });
    const prepare = agentManager.prepareAssistantRelease.bind(agentManager);
    const fault = vi.spyOn(agentManager, 'prepareAssistantRelease').mockImplementation((sessionId, agent) =>
      sessionId === id ? Promise.resolve(false) : prepare(sessionId, agent));
    const plan = service.prepareNativeClose();
    expect((await plan.finish('confirm')).map(item => item.result.outcome)).toEqual(['incomplete', 'incomplete']);
    fault.mockRestore();
    expect((await plan.finish('cancel')).map(item => item.result.outcome)).toEqual(['cancelled', 'cancelled']);
    await a.select(id);
    await b.select(other);
    expect(onEnd).not.toHaveBeenCalled();
    const p = provider(other);
    await b.call('task-create', { sessionId: other, objective: '退出取消后继续任务' });
    await p.entered.promise;
    expect(onTask).toHaveBeenCalledWith(expect.objectContaining({ windowId: b.window.windowId, sessionId: other }));
    expect((await service.prepareNativeClose().finish('confirm')).map(item => item.result.outcome)).toEqual(['closed', 'closed']);
    expect(onTask.mock.calls.at(-1)?.[0].snapshot.execution.status).toBe('paused');
    expect(onEnd).toHaveBeenCalledOnce();
  });

  it('T11/T12 rechecks native membership after hooks and cleans up only an unexpectedly destroyed peer', async () => {
    const host = { kind: 'electron' as const, nativeWindowId: 1, instanceId: randomUUID(), scope };
    const a = await issue(host);
    const b = await issue({ ...host, nativeWindowId: 2, instanceId: randomUUID() });
    const id = randomUUID(), other = randomUUID();
    await a.open(id);
    await b.open(other);
    const entered = gate(), slow = gate();
    const hook = sessionEnd(id).mockImplementationOnce(async () => { entered.open(); await slow.promise; });
    const plan = service.prepareNativeClose();
    const quit = plan.finish('confirm');
    await entered.promise;
    const destroyed = service.destroy(b.host, b.window.windowId);
    await issue({ ...host, nativeWindowId: 3, instanceId: randomUUID() });
    slow.open();
    await expect(quit).rejects.toMatchObject({ code: 'CLOSE_CHANGED' });
    await destroyed;
    await vi.waitFor(() => expect(service.isManaged(other)).toBe(false));
    expect(await plan.finish('cancel')).toMatchObject([{ windowId: a.window.windowId, result: { outcome: 'cancelled' } }]);
    await a.select(id);
    expect((await service.prepareNativeClose().finish('confirm')).map(item => item.result.outcome)).toEqual(['closed', 'closed']);
    expect(hook).toHaveBeenCalledOnce();
  });

  it('T10 verifies images against the runtime root, transports them once and reopens references only', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const image = { path: 'fixture.png', mimeType: 'image/png', name: 'fixture' };
    await writeFile(path.join(root, 'agents', scope.entryId, image.path), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const body = { sessionId: id, streamId: randomUUID(), content: '图片', images: [image] };
    expect(await c.request('send', body)).toMatchObject({ error: { code: 'VISION_NOT_SUPPORTED' } });
    const { model, provider: name } = p.agent.getChatModelCapability();
    await writeFile(path.join(root, 'user-config.json'), JSON.stringify({ llm: { model, provider: name, supportsVision: true } }));
    try {
      expect(await c.request('send', { ...body, images: [{ ...image, path: '../fixture.png' }] }))
        .toMatchObject({ error: { code: 'INVALID_IMAGE' } });
      expect((await read(id)).messages).toHaveLength(0);
      const photo = { ...image, name: image.path };
      const chatFiles = [
        { name: '报告 (1).pdf', path: '报告 (1).pdf', size: 100, mimeType: 'application/pdf' },
        { ...photo, size: 8 },
      ];
      const content = '[附件: 报告 (1).pdf (报告 (1).pdf)]\n  图片  ';
      expect(await c.request('send', { ...body, images: [photo], chatFiles }))
        .toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      expect(await c.request('send', { ...body, content, images: [photo], chatFiles: [
        { ...chatFiles[0], source: 'forbidden' }, chatFiles[1],
      ] })).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      expect((await read(id)).messages).toHaveLength(0);
      const turn = send(c, id, { content, images: [photo], chatFiles });
      await turn.accepted;
      await p.entered.promise;
      expect(p.prompt.mock.calls[0]?.[0]).toMatchObject({ metadata: { images: [photo] },
        content: [expect.objectContaining({ type: 'text' }), expect.objectContaining({ type: 'image' })] });
      p.done('图片已收到');
      await turn.settled.promise;
      await c.close();
      const display = await (await issue()).open(id, true);
      expect(display.messages[0]?.images).toEqual([photo]);
      expect(display.messages[0]?.historyDisplay).toEqual({ text: '  图片  ', files: chatFiles });
      const restored = await readSessionAttachment({
        ...scope, sessionId: id, messageId: display.messages[0]?.id, index: 1,
      }, 'image');
      expect(restored.mimeType).toBe(photo.mimeType);
      expect(restored.bytes).toHaveLength(8);
      expect(JSON.stringify(display)).not.toContain('iVBOR');
    } finally {
      await rm(path.join(root, 'user-config.json'), { force: true });
    }
  });

  it('T11 treats a missing initial receipt as unsaved until an explicit retry, never dispatches twice', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const writes = vi.spyOn(store, 'saveAssistantTurn').mockResolvedValueOnce(null as never);
    const turn = send(c, id);
    await turn.settled.promise;
    expect(writes).toHaveBeenCalledOnce();
    expect(await c.call('status', { target: turn.target })).toMatchObject({ state: 'save_failed', saved: false });
    expect(await c.request('release', { sessionId: id })).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    expect(await c.call('stop', { target: turn.target })).toMatchObject({ state: 'failed', saved: true });
    expect(writes.mock.calls[1]).toEqual(writes.mock.calls[0]);
    expect(p.prompt).not.toHaveBeenCalled();
    expect((await read(id)).messages).toHaveLength(1);
  });

  it('T10/T11 waits for an actual pending managed operation, not just Pi idle', async () => {
    const c = await issue();
    const id = randomUUID();
    const issued = gate(), release = gate();
    const { bindToolsToSession } = await import('../../../../integrations/pi-agent/tools/bind-session');
    const { runManagedOperation } = await import('../../../../integrations/pi-agent/tools/execution-scope');
    const wrappedLaunch: typeof launch = async input => {
      const result = await launch(input);
      const agent = agentManager.getAgent(id)!;
      const controlled = {
        name: 'controlled', label: 'controlled', description: 'fixture', parameters: {},
        async execute() {
          issued.open();
          await runManagedOperation(() => release.promise);
          return { content: [], details: {} };
        },
      };
      const [tool] = bindToolsToSession([controlled], id);
      agent.setTools([tool as never]);
      return result;
    };
    await c.call('create', { sessionId: id, projectName: 'name' }, { launch: wrappedLaunch });
    await c.call('bind', { sessionId: id });
    await c.select(id);
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    const tool = p.agent.getTools()[0]!;
    const operation = tool.execute('controlled', {}).catch((error: Error) => error.name);
    await issued.promise;
    const { closeId, revision } = await c.call('preflight');
    expect(await c.close({ timeoutMs: 10 })).toMatchObject({ outcome: 'incomplete', results: [{ code: 'STOP_TIMEOUT' }] });
    expect(service.isManaged(id)).toBe(true);
    release.open();
    expect(await operation).toBe('AbortError');
    await turn.settled.promise;
    expect(await c.call('retry', { closeId, revision })).toMatchObject({ outcome: 'closed' });
  });

  it('T10 persists a failed provider as a redacted failure and drops unknown tool output', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    const call = { toolCallId: 'tool-call', toolName: 'read_file' };
    p.pi.emit({ type: 'tool_execution_start', ...call, args: { private: 'sensitive' } });
    p.pi.emit({ type: 'tool_execution_end', ...call, result: { secret: 'sensitive' } });
    p.pi.emit({ type: 'agent_error', error: new Error('sensitive') });
    p.finish.open();
    await turn.settled.promise;
    expect(turn.events.at(-1)).toMatchObject({ data: { state: 'failed', saved: true, code: 'EXECUTION_FAILED' } });
    expect(JSON.stringify(turn.events)).not.toContain('sensitive');
    expect((await read(id)).messages).toMatchObject([{ metadata: { assistantTurnState: 'failed' } }]);
  });

  it('T06 denies a missing runtime during preflight, keeps an unbound restore reusable and cleans up unexpected destruction', async () => {
    const id = randomUUID();
    const c = await issue({ kind: 'electron', nativeWindowId: 3, instanceId: randomUUID(), scope });
    const first = await c.call('create', { sessionId: id, projectName: 'test' });
    const agent = agentManager.getAgent(id);
    expect(await c.call('restore', { sessionId: id })).toEqual(first);
    expect(agentManager.getAgent(id)).toBe(agent);
    await c.call('bind', { sessionId: id });
    await c.select(id);
    vi.spyOn(agentManager, 'getAgent').mockReturnValueOnce(null);
    expect(await c.request('preflight')).toMatchObject({ success: false, error: { code: 'RESTORE_FAILED' } });
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    p.delta('已生成');
    await service.destroy(c.host, c.window.windowId);
    expect(service.isManaged(id)).toBe(false);
    expect(agentManager.getAgent(id)).toBeNull();
    expect(await c.request('status', { target: turn.target })).toMatchObject({ error: { code: 'WINDOW_EXPIRED' } });
    expect((await read(id)).messages[1]).toMatchObject({ content: '已生成', metadata: { assistantTurnState: 'stopped' } });
  });

  it('T05/T11 permits controlled task resume, guards replay and retries task persistence before release', async () => {
    const id = randomUUID();
    const c = await issue();
    await c.open(id);
    const first = provider(id);
    const created = await c.call('task-create', { sessionId: id, objective: '可暂停' });
    await first.entered.promise;
    const control = (snapshot: typeof created, action: 'stop' | 'resume') => {
      const { taskId, expectedRevision, expectedCursor, bridgeEpoch } = snapshot.execution;
      return { sessionId: id, requestId: randomUUID(), taskId, action, expectedRevision, expectedCursor, bridgeEpoch };
    };
    const stop = control(created, 'stop');
    const paused = await c.call('task-control', stop);
    expect(paused.execution.status).toBe('paused');
    expect(first.abort).toHaveBeenCalledOnce();
    const second = provider(id);
    await c.call('task-control', control(paused, 'resume'));
    await second.entered.promise;
    await c.call('task-control', stop);
    expect(second.abort).not.toHaveBeenCalled();
    const preview = await c.call('preflight');
    const update = store.updateSession.bind(store);
    let failure = true;
    vi.spyOn(store, 'updateSession').mockImplementation(async (...args: Parameters<typeof update>) => {
      if (failure && args[1].taskRuntime?.execution.status === 'paused') {
        failure = false;
        return null;
      }
      return update(...args);
    });
    expect(await c.close()).toMatchObject({ outcome: 'incomplete', results: [{ state: 'save_failed' }] });
    expect(await c.call('retry', { closeId: preview.closeId, revision: preview.revision })).toMatchObject({ outcome: 'closed' });
    expect((await read(id)).taskRuntime?.execution).toMatchObject({ status: 'paused', taskId: created.execution.taskId });
    expect(second.abort).toHaveBeenCalledOnce();
  });

  it('T10 preserves visible segments and usage across a tool boundary without leaking reasoning', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id);
    const turn = send(c, id);
    await p.entered.promise;
    const message = { role: 'assistant', content: [{ type: 'text', text: '前段' }, { type: 'thinking', thinking: 'private' }],
      usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3 }, stopReason: 'toolUse' };
    p.pi.emit({ type: 'message_start', message });
    p.pi.emit({ type: 'message_end', message });
    p.pi.emit({ type: 'tool_execution_start', toolName: 'read_file', toolCallId: 'read' });
    p.pi.emit({ type: 'tool_execution_end', toolName: 'read_file', toolCallId: 'read', result: { secret: 'private' } });
    p.pi.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    p.delta('后段');
    expect(await c.call('stop', { target: turn.target })).toMatchObject({ state: 'stopped', saved: true });
    expect((await read(id)).messages[1]).toMatchObject({
      content: '前段\n\n后段', usage: { totalTokens: 3 }, contextTokenEstimate: { estimated: true },
    });
    expect(JSON.stringify(turn.events)).not.toContain('private');
  });

  it('T11 fails closed when process-tree termination cannot be verified', async () => {
    const c = await issue();
    const id = randomUUID();
    await c.open(id);
    const p = provider(id, false);
    const turn = send(c, id);
    await p.entered.promise;
    const closing = c.close();
    await p.aborted.promise;
    p.pi.emit({ type: 'tool_execution_end', toolCallId: 'bash', toolName: 'bash', isError: true,
      result: { content: [{ type: 'text', text: 'TOOL_PROCESS_STOP_FAILED' }] } });
    p.finish.open();
    expect(await closing).toMatchObject({ outcome: 'incomplete', results: [{ state: 'stop_failed', code: 'STOP_FAILED' }] });
    expect(await c.call('status', { target: turn.target })).toMatchObject({ state: 'unknown', saved: false, code: 'STOP_FAILED' });
    expect(service.isManaged(id)).toBe(true);
    expect(turn.events.some(e => e.type === 'settled')).toBe(false);
  });

  it('T06 shares a reservation across separately evaluated launcher and server bundles', async () => {
    const c = await issue();
    const id = randomUUID();
    vi.resetModules();
    const reloaded = await import('../index');
    const other = await import('../../../services/launcher/registry');
    expect(other.launch).not.toBe(launch);
    expect(reloaded.agentManager).toBe(agentManager);
    expect(reloaded.assistantWindowService).toBe(service);
    await c.call('create', { sessionId: id, projectName: 'test' }, { launch: other.launch });
    expect(await other.launch({ ...scope, sessionId: id })).toMatchObject({ success: false, error: 'WINDOW_CONFLICT' });
    expect(await launch({ ...scope, restoreSessionId: id })).toMatchObject({ success: false, error: 'WINDOW_CONFLICT' });
    await c.call('bind', { sessionId: id });
    await c.select(id);
    expect(await c.close()).toMatchObject({ outcome: 'closed' });
  });
});
