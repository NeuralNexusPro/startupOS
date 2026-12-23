// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NextRequest } from 'next/server';

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import type { AssistantWindowHost } from '@originos/core/lib/features/agent/server';
import type {
  AssistantWindowDataV1, AssistantWindowIdentityV1, AssistantWindowOperation, AssistantWindowResponseV1,
} from '@originos/core/lib/integrations/electron';

const root = await mkdtemp(path.join(os.tmpdir(), 'os26-web-'));
vi.stubEnv('DATA_ROOT', root);
vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-key');
const { POST, DELETE } = await import('../window/route');
const { agentManager, assistantWindowService: service, agentSessionService: store } =
  await import('@originos/core/lib/features/agent/server');
const { assistantTurnRef, assistantWindowSuccess, assistantWindowFailure } = await import('@originos/core/lib/integrations/electron');
const origin = 'https://localhost';
const endpoint = `${origin}/api/agent/sessions/window`;
const scope = { entryType: 'agent' as const, entryId: 'fixture', projectId: 'fixture' };
const assistantEntries = { fixture: 'assistant', legacy: 'agent', untyped: undefined, unknown: 'unknown' };
const hosts: AssistantWindowHost[] = [];
let seq = 0;

function request(body: unknown, cookie = '', signal?: AbortSignal, headers: Record<string, string> = {}) {
  return POST(new NextRequest(endpoint, {
    method: 'POST', body: JSON.stringify(body), signal,
    headers: { 'content-type': 'application/json', origin, cookie, ...headers },
  }));
}

function detach(body: unknown, cookie: string, headers: Record<string, string> = {}): Promise<Response> {
  return DELETE(new NextRequest(endpoint, {
    method: 'DELETE', body: JSON.stringify(body), keepalive: true,
    headers: { 'content-type': 'application/json', origin, cookie, ...headers },
  }));
}

function data<K extends AssistantWindowOperation>(result: AssistantWindowResponseV1, op: K): AssistantWindowDataV1[K] {
  if (!result.success || result.op !== op) { throw new Error(result.success ? 'unexpected receipt' : result.error.code); }
  return result.data as AssistantWindowDataV1[K];
}

async function issue(entryId = scope.entryId) {
  const body = { version: 1, op: 'issue', requestId: randomUUID(), scope: { ...scope, entryId, projectId: entryId } };
  const response = await request(body);
  const window = data(await response.json(), 'issue');
  const header = response.headers.get('set-cookie')!;
  expect(response.headers.has('x-middleware-set-cookie')).toBe(false);
  expect(header).toMatch(/HttpOnly/i);
  expect(header).toMatch(/SameSite=strict/i);
  expect(header).toContain('Secure');
  expect(header).toContain('Path=/api/agent/sessions/window');
  expect(header).not.toContain(window.windowToken);
  const cookie = header.split(';')[0]!;
  expect(JSON.stringify(window)).not.toContain(cookie.split('=')[1]!.split('.')[0]);
  return { ...client(window, cookie), body };
}

function client(window: AssistantWindowIdentityV1, cookie: string) {
  const post = (op: AssistantWindowOperation, fields = {}, signal?: AbortSignal) =>
    request({ version: 1, requestId: randomUUID(), window, op, ...fields }, cookie, signal);
  const call = async <K extends AssistantWindowOperation>(op: K, fields = {}) =>
    data(await (await post(op, fields)).json(), op);
  const select = (sessionId: string) => call('select', { sessionId, selectionSeq: ++seq });
  const open = async (sessionId: string, restore = false) => {
    const display = restore ? await call('restore', { sessionId })
      : await call('create', { sessionId, projectName: 'fixture', systemPrompt: 'forged' });
    await call('bind', { sessionId });
    await select(sessionId);
    return display;
  };
  const close = async () => {
    const { closeId, revision, executions } = await call('preflight');
    return call('confirm', { closeId, revision, targets: executions.map(assistantTurnRef) });
  };
  return { post, call, select, window, cookie, open, close };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

// Control only model dispatch. Use the real Launcher, Core admission, JSON storage and close protocol.
async function send(c: ReturnType<typeof client>, sessionId: string) {
  const agent = agentManager.getAgent(sessionId)!;
  const entered = gate(), finish = gate();
  let emit!: (event: unknown) => void;
  vi.spyOn(agent, 'subscribe').mockImplementation(listener => {
    emit = event => listener(event as Parameters<typeof listener>[0]);
    return vi.fn();
  });
  const prompt = vi.spyOn(agent, 'prompt').mockImplementation(async () => {
    entered.open();
    await finish.promise;
  });
  const abort = vi.spyOn(agent, 'abort').mockImplementation(finish.open);
  const transport = new AbortController();
  const target = { sessionId, streamId: randomUUID(), requestId: randomUUID() };
  const body = { ...target, content: '你好' };
  const response = await c.post('send', body, transport.signal);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  expect(await frame(reader)).toMatchObject({ success: true, op: 'send', data: { ...target, saved: false } });
  await entered.promise;
  const delta = (delta: string) => emit({ type: 'text_delta', delta });
  const done = (text: string) => {
    emit({ type: 'message_end', message: { role: 'assistant', content: text } });
    finish.open();
  };
  return { agent, emit, abort, prompt, target, body, transport, reader, done, delta };
}

async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { done, value } = await reader.read();
  if (done) { return null; }
  const text = new TextDecoder().decode(value);
  expect(text.startsWith('data: ') && text.endsWith('\n\n')).toBe(true);
  return JSON.parse(text.slice(6)) as Record<string, unknown>;
}

async function drain(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const events = [];
  for (;;) {
    const next = await frame(reader);
    if (!next) { return events; }
    events.push(next);
  }
}

beforeAll(async () => {
  const agents = path.join(root, 'agents');
  for (const [entry, type] of Object.entries({ ...assistantEntries, role: 'role-agent', project: 'project-agent' })) {
    const dir = path.join(agents, entry);
    await mkdir(dir, { recursive: true });
    const frontmatter = type ? `agentType: ${type}` : `name: ${entry}`;
    await writeFile(path.join(dir, 'Agent.md'), `---\n${frontmatter}\n---\nprivate prompt`);
  }
  await symlink(path.join(agents, 'fixture'), path.join(agents, 'linked'), 'junction');
  await mkdir(path.join(agents, 'linked-file'));
  await symlink(path.join(agents, 'fixture', 'Agent.md'), path.join(agents, 'linked-file', 'Agent.md'));
});

const handle = service.handle.bind(service);
beforeEach(() => {
  vi.spyOn(service, 'handle').mockImplementation((host, input, options) => {
    if (typeof input === 'object' && input && 'op' in input && input.op === 'issue') { hosts.push(host); }
    return handle(host, input, options);
  });
});

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => service.destroy(host, undefined, 300)));
  agentManager.destroyAll();
  vi.restoreAllMocks();
  await rm(path.join(root, 'projects'), { recursive: true, force: true });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it.each([true, false])('T01/T02 overlapping HTTP streams survive switches, A first = %s', async aFirst => {
  const c = await issue();
  const a = randomUUID(), b = randomUUID();
  const display = await c.open(a);
  expect(display.workingDirectory).toBe(path.join(root, 'agents', scope.entryId));
  expect(JSON.stringify(display)).not.toMatch(/private prompt|forged|apiKey|fixture-key/);
  const A = await send(c, a);
  await c.open(b);
  const B = await send(c, b);
  expect([A.prompt.mock.calls.length, B.prompt.mock.calls.length]).toEqual([1, 1]);
  A.delta('一半');
  await c.select(a);
  A.emit({ type: 'tool_execution_start', toolCallId: 'tool', toolName: 'read_file', args: { secret: 'hidden' } });
  await c.select(b);
  A.emit({ type: 'tool_execution_end', toolCallId: 'tool', toolName: 'read_file', result: { secret: 'hidden' } });
  await c.select(a);
  expect(agentManager.getAgent(a)).toBe(A.agent);
  const turns = aFirst ? [A, B] : [B, A];
  for (const turn of turns) {
    const id = turn.target.sessionId;
    turn.done(`答${id}`);
    const events = await drain(turn.reader);
    expect(events.at(-1)).toMatchObject({ type: 'settled', data: { saved: true, state: 'completed' } });
    for (const event of events) { expect(event).toMatchObject({ ...turn.target, windowId: c.window.windowId }); }
    expect(JSON.stringify(events)).not.toMatch(/hidden|windowToken|private prompt/);
    if (turn === A) {expect(events.map(e => e['type'])).toEqual([
      'status', 'text_delta', 'tool_start', 'tool_end', 'assistant_message', 'status', 'done', 'settled',
    ]);}
    expect((await store.getSession(id, scope.projectId))?.messages.map(m => m.content)).toEqual(['你好', `答${id}`]);
    turn.transport.abort();
    expect(turn.abort).not.toHaveBeenCalled();
    expect(turn.prompt).toHaveBeenCalledOnce();
  }
  expect((await c.close()).outcome).toBe('closed');
});

it.each(Object.keys(assistantEntries))('T06 issues a window from the registered %s Agent.md', async entryId => {
  const c = await issue(entryId);
  expect(c.window).toMatchObject({ entryType: 'agent', entryId, projectId: entryId });
  expect((await c.close()).outcome).toBe('closed');
});

it('T06 authenticates simultaneous first issues, scopes, visitor cookies and expired windows', async () => {
  const [a, b] = await Promise.all([issue(), issue()]);
  const cookies = [a.cookie, b.cookie].join('; ');
  expect(a.cookie.split('=')[0]).not.toBe(b.cookie.split('=')[0]);
  expect(data(await (await request(b.body, cookies)).json(), 'issue')).toEqual(b.window);
  const owner = client(a.window, cookies);
  const other = client(b.window, cookies);
  const id = randomUUID();
  await owner.open(id);
  const turn = await send(owner, id);
  turn.delta('private transcript');
  expect(await other.call('list')).toEqual({ sessions: [], count: 0 });
  const denied = [
    await client(a.window, '').post('list'),
    await client(a.window, b.cookie).post('list'),
    await client(a.window, `${a.cookie}x`).post('list'),
    await client({ ...a.window, windowToken: b.window.windowToken }, cookies).post('list'),
    await client({ ...a.window, entryId: 'role', projectId: 'role' }, cookies).post('list'),
    await a.post('status', { target: { ...turn.target, streamId: 'fake' } }),
    await other.post('restore', { sessionId: id }),
    await other.post('stop', { target: turn.target }),
    await other.post('delete', { sessionId: id }),
    await request({ ...a.body, visitorId: 'spoofed' }),
    await request(a.body, cookies, undefined, { origin: 'https://untrusted.test' }),
    await request(a.body, cookies, undefined, { 'sec-fetch-site': 'cross-site' }),
    await request({ ...a.body, version: 0 }),
    await request({ ...a.body, scope: { ...scope, projectId: 'other' } }),
    await request({ ...a.body, scope: { ...scope, entryType: 'skill' } }),
    await a.post('create', { sessionId: randomUUID(), projectName: 'fixture', agentBaseDir: '/forged' }),
  ];
  for (const entryId of ['role', 'project', 'linked', 'linked-file', 'missing', '../fixture', '../agents/fixture']) {
    denied.push(await request({ ...a.body, scope: { ...scope, entryId, projectId: entryId } }));
  }
  for (const response of denied) {
    expect(response.headers.has('set-cookie')).toBe(false);
    const payload = await response.json();
    expect(payload.success).toBe(false);
    expect(JSON.stringify(payload)).not.toMatch(/private|你好|forged|windowToken|fixture|spoofed/);
  }
  expect(turn.abort).not.toHaveBeenCalled();
  const { closeId, revision, executions } = await owner.call('preflight');
  const response = await owner.post('confirm', { closeId, revision, targets: executions.map(assistantTurnRef) });
  expect(data(await response.json(), 'confirm').outcome).toBe('closed');
  expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  expect(await (await a.post('list')).json()).toMatchObject({ error: { code: 'WINDOW_EXPIRED' } });
  expect((await other.call('list')).count).toBe(1);
  expect((await other.close()).outcome).toBe('closed');
});

it('T06 rejects forged document detaches before calling destroy, even with both window cookies', async () => {
  const [a, b] = await Promise.all([issue(), issue()]);
  const cookies = [a.cookie, b.cookie].join('; ');
  const retry = await request(a.body, cookies);
  expect(data(await retry.json(), 'issue')).toEqual(a.window);
  expect(retry.headers.get('set-cookie')?.split(';')[0]).toBe(a.cookie);
  const destroy = vi.spyOn(service, 'destroy');
  const body = { version: 1, window: a.window };
  const forged = (changes: Partial<AssistantWindowIdentityV1>): Promise<Response> =>
    detach({ ...body, window: { ...a.window, ...changes } }, cookies);
  for (const response of await Promise.all([
    detach(body, ''), detach(body, b.cookie), detach(body, `${a.cookie}x`),
    detach(body, b.cookie.replace(b.window.windowId, a.window.windowId)),
    forged({ windowToken: 'forged' }), forged({ windowToken: b.window.windowToken }),
    forged({ windowId: b.window.windowId }), forged({ entryId: 'legacy', projectId: 'legacy' }),
    detach(body, cookies, { origin: 'https://untrusted.test' }),
    detach(body, cookies, { 'sec-fetch-site': 'cross-site' }),
    detach(body, cookies, { origin: '' }),
  ])) {
    expect(response.status).toBe(403);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(await response.text()).not.toMatch(/windowToken|fixture|forged|private/);
  }
  for (const invalid of [
    { ...body, version: 2 }, { ...body, visitorId: 'forged' }, { ...body, sessionId: randomUUID() },
    { ...body, op: 'confirm' }, { ...body, window: scope }, { ...body, window: { ...a.window, windowId: '' } },
  ]) {
    expect((await detach(invalid, cookies)).status).toBe(400);
  }
  expect((await detach(body, cookies, { 'content-type': 'text/plain' })).status).toBe(415);
  expect((await request(body, cookies)).status).toBe(400);
  expect((await a.close()).outcome).toBe('closed');
  expect((await detach(body, cookies)).status).toBe(403);
  expect((await b.close()).outcome).toBe('closed');
  expect(destroy).not.toHaveBeenCalled();
});

it('T06/T13 redacts failed document teardown and permits an authenticated retry', async () => {
  const c = await issue();
  const body = { version: 1, window: c.window };
  vi.spyOn(service, 'destroy').mockRejectedValueOnce(new Error(`private ${c.window.windowToken} ${c.cookie}`));
  const failed = await detach(body, c.cookie);
  expect(failed.status).toBe(500);
  expect(failed.headers.has('set-cookie')).toBe(false);
  const payload = await failed.json();
  expect(payload).toMatchObject({ success: false, error: { code: 'INTERNAL_ERROR' } });
  expect(JSON.stringify(payload)).not.toContain('private');
  expect(JSON.stringify(payload)).not.toContain(c.window.windowToken);
  expect(JSON.stringify(payload)).not.toContain(c.cookie);
  const retry = await detach(body, c.cookie, { origin: '', 'sec-fetch-site': 'same-origin' });
  expect(retry.status).toBe(204);
  expect((await c.post('list')).status).toBe(403);
});

it('T10/T13 document loss saves and releases only that window, including idle sessions and task watchers', async () => {
  const a = await issue(), b = await issue();
  const cookies = [a.cookie, b.cookie].join('; ');
  const idle = randomUUID(), active = randomUUID(), sibling = randomUUID();
  await a.open(idle);
  const completed = await send(a, idle);
  completed.done('保留已保存的回复');
  await drain(completed.reader);
  const watch = (await a.post('task-watch', { sessionId: idle })).body!.getReader();
  expect(await frame(watch)).toMatchObject({ op: 'task-watch' });
  await a.open(active);
  await b.open(sibling);
  const A = await send(a, active), B = await send(b, sibling);
  A.delta('部分回复');
  const destroy = vi.spyOn(service, 'destroy');
  const body = { version: 1, window: a.window };
  const response = await detach(body, cookies);
  expect(response.status).toBe(204);
  expect(await response.text()).toBe('');
  expect(response.headers.has('x-middleware-set-cookie')).toBe(false);
  const cleared = response.headers.get('set-cookie')!;
  expect(cleared.split('=')[0]).toBe(a.cookie.split('=')[0]);
  expect(cleared).toContain('Max-Age=0');
  expect(cleared).toContain('Path=/api/agent/sessions/window');
  expect(cleared).not.toContain(b.window.windowId);
  expect(destroy).toHaveBeenCalledWith(hosts[0], a.window.windowId);
  expect(A.abort).toHaveBeenCalledOnce();
  expect(completed.abort).not.toHaveBeenCalled();
  expect((await drain(A.reader)).at(-1)).toMatchObject({ type: 'settled', data: { state: 'stopped', saved: true } });
  expect(await frame(watch)).toBeNull();
  expect(service.isManaged(active)).toBe(false);
  expect(service.isManaged(idle)).toBe(false);
  expect((await a.post('list')).status).toBe(403);
  const reopened = await issue();
  expect((await reopened.open(idle, true)).messages.map(m => m.content)).toEqual(['你好', '保留已保存的回复']);
  expect((await reopened.open(active, true)).messages).toMatchObject([
    { role: 'user', content: '你好' }, { role: 'assistant', content: '部分回复', stopped: true },
  ]);
  expect((await detach(body, cookies)).status).toBe(403);
  expect(destroy).toHaveBeenCalledOnce();
  expect((await reopened.call('preflight')).executions).toEqual([]);
  expect((await reopened.close()).outcome).toBe('closed');
  expect(B.abort).not.toHaveBeenCalled();
  B.done('继续完成');
  expect((await drain(B.reader)).at(-1)).toMatchObject({ type: 'settled', data: { state: 'completed', saved: true } });
  expect((await b.close()).outcome).toBe('closed');
});

it.each(['cancel', 'disconnect'])('T10 %s interrupts only its original turn, watch cancellation releases only the subscription', async mode => {
  const c = await issue();
  const a = randomUUID(), b = randomUUID();
  await c.open(a);
  const A = await send(c, a);
  const watch = await c.post('task-watch', { sessionId: a });
  const watchReader = watch.body!.getReader();
  expect(await frame(watchReader)).toMatchObject({ op: 'task-watch', data: { sessionId: a } });
  const watchSignal = vi.mocked(service.handle).mock.calls.at(-1)?.[2]?.signal;
  await watchReader.cancel();
  expect(watchSignal?.aborted).toBe(true);
  expect(A.abort).not.toHaveBeenCalled();

  const replay = (await c.post('send', A.body)).body!.getReader();
  expect(await frame(replay)).toMatchObject({ op: 'send', data: A.target });
  expect(await frame(replay)).toBeNull();
  expect(A.prompt).toHaveBeenCalledOnce();
  expect(A.abort).not.toHaveBeenCalled();
  await c.open(b);
  const B = await send(c, b);
  A.delta('已生成');
  A.emit({ type: 'tool_execution_start', toolName: 'ask_user_question', toolCallId: 'ask' });
  if (mode === 'cancel') { await A.reader.cancel(); }
  else {
    globalThis.gc?.();
    A.transport.abort();
  }
  expect(A.abort).toHaveBeenCalledOnce();
  expect(await c.call('stop', { target: A.target })).toMatchObject({ state: 'stopped', saved: true });
  expect(B.abort).not.toHaveBeenCalled();
  B.done('完整回复');
  await drain(B.reader);
  expect((await c.close()).outcome).toBe('closed');
  const reopened = await issue();
  expect((await reopened.open(a, true)).messages).toMatchObject([
    { role: 'user', content: '你好' }, { role: 'assistant', content: '已生成', stopped: true },
  ]);
  expect((await reopened.open(b, true)).messages.map(m => m.content)).toEqual(['你好', '完整回复']);
  expect((await reopened.call('preflight')).executions).toEqual([]);
});

it('T10/T11 cancels, rejects changed targets, preserves natural completion and retries only a failed save', async () => {
  const c = await issue(), sibling = await issue();
  const a = randomUUID(), b = randomUUID(), other = randomUUID();
  await sibling.open(other);
  const C = await send(sibling, other);
  await c.open(a);
  const A = await send(c, a);
  await c.open(b);
  const B = await send(c, b);
  const preview = await c.call('preflight');
  expect(preview.executions.map(assistantTurnRef)).toEqual([A.target, B.target]);
  await c.call('cancel', { closeId: preview.closeId, revision: preview.revision });
  const { closeId, revision } = await c.call('preflight');
  expect((await c.call('confirm', { closeId, revision, targets: [A.target] })).outcome).toBe('reconfirm');
  A.done('自然结束');
  await drain(A.reader);
  expect(A.abort).not.toHaveBeenCalled();
  expect(B.abort).not.toHaveBeenCalled();
  const save = store.saveAssistantTurn.bind(store);
  const writes = vi.spyOn(store, 'saveAssistantTurn').mockImplementationOnce(async (...args: Parameters<typeof save>) => {
    await save(...args);
    throw new Error('private filesystem failure');
  });
  const incomplete = await c.call('confirm', { closeId, revision, targets: [A.target, B.target] });
  expect(incomplete).toMatchObject({ outcome: 'incomplete', results: expect.arrayContaining([
    expect.objectContaining({ sessionId: a, state: 'completed' }),
    expect.objectContaining({ sessionId: b, state: 'save_failed' }),
  ]) });
  expect(JSON.stringify(incomplete)).not.toContain('private');
  expect(service.isManaged(b)).toBe(true);
  expect((await c.call('retry', { closeId, revision })).outcome).toBe('closed');
  expect(writes.mock.calls[0]).toEqual(writes.mock.calls[1]);
  expect((await drain(B.reader)).filter(e => e['type'] === 'settled')).toHaveLength(1);
  expect(C.abort).not.toHaveBeenCalled();
  C.done('继续');
  await drain(C.reader);
  const reopened = await issue();
  expect((await reopened.open(a, true)).messages.map(m => m.content)).toEqual(['你好', '自然结束']);
  expect((await reopened.open(b, true)).messages).toEqual([
    expect.objectContaining({ content: '你好', role: 'user', stopped: true }),
  ]);
  expect((await reopened.call('preflight')).executions).toEqual([]);
});

it('T02/T11 sends the receipt before early events even on synchronous end, drops unaccepted frames', async () => {
  const c = await issue();
  const sessionId = randomUUID();
  await c.open(sessionId);
  const snapshot = await c.call('task-get', { sessionId });
  const base = { version: 1 as const, window: c.window, sessionId, requestId: randomUUID() };
  const invoke = vi.mocked(service.handle);
  const target = { sessionId, requestId: base.requestId, streamId: randomUUID() };
  const identity = { version: 1 as const, windowId: c.window.windowId, ...target };
  const event = { ...identity, type: 'text_delta' as const, data: { delta: '答' } };
  const sendRequest = { ...base, ...target, op: 'send' as const, content: '你好' };
  const transport = new AbortController();
  invoke.mockImplementationOnce(async (_host, _body, options) => {
    options?.onEvent?.(event);
    options?.onEvent?.({ ...event, data: { delta: '案' } });
    options?.onEnd?.();
    options?.onEvent?.({ ...event, data: { delta: 'late' } });
    return assistantWindowSuccess(sendRequest, { ...target, state: 'accepted', kind: 'chat', saved: false });
  });
  const response = await request(sendRequest, c.cookie, transport.signal);
  expect(await drain(response.body!.getReader())).toEqual([
    expect.objectContaining({ success: true, op: 'send' }), event, { ...event, data: { delta: '案' } },
  ]);
  transport.abort();
  expect(invoke.mock.calls.at(-1)?.[2]?.signal?.aborted).toBe(false);

  const watchRequest = { ...base, op: 'task-watch' as const };
  const task = { version: 1 as const, windowId: c.window.windowId, sessionId,
    type: 'agent_task_runtime_state' as const, snapshot };
  invoke.mockImplementationOnce(async (_host, _body, options) => {
    options?.onTask?.(task);
    options?.onEnd?.();
    return assistantWindowSuccess(watchRequest, snapshot);
  });
  const watch = await request(watchRequest, c.cookie);
  expect(await drain(watch.body!.getReader())).toEqual([
    expect.objectContaining({ success: true, op: 'task-watch' }), task,
  ]);
  invoke.mockImplementationOnce(async (_host, _body, options) => {
    options?.onEvent?.(event);
    return assistantWindowFailure('SESSION_BUSY');
  });
  const denied = await request(sendRequest, c.cookie);
  expect(await drain(denied.body!.getReader())).toEqual([expect.objectContaining({ success: false })]);
  invoke.mockRejectedValueOnce(new Error('sensitive'));
  const failed = await request(watchRequest, c.cookie);
  expect(await drain(failed.body!.getReader())).toMatchObject([{ success: false, error: { code: 'INTERNAL_ERROR' } }]);
});

it('T10 delivers a disconnect to Core while the first receipt is still pending', async () => {
  const c = await issue();
  const pending = gate();
  const ended = gate();
  vi.mocked(service.handle).mockImplementationOnce(async (_host, _body, options) => {
    options?.signal?.addEventListener('abort', ended.open);
    await pending.promise;
    options?.onEnd?.();
    return assistantWindowFailure('DISCONNECTED');
  });
  const response = await c.post('send', { sessionId: randomUUID(), streamId: randomUUID(), content: '你好' });
  await response.body!.cancel();
  await ended.promise;
  pending.open();
});

it('T10 streams task progress, pauses before continuation and restores without a model call', async () => {
  const c = await issue();
  const sessionId = randomUUID();
  await c.open(sessionId);
  const agent = agentManager.getAgent(sessionId)!;
  const waiting = gate(), resume = gate(), aborted = gate();
  const prompt = vi.spyOn(agent, 'prompt').mockResolvedValue(undefined);
  vi.spyOn(agent, 'waitForIdle').mockImplementationOnce(async () => { waiting.open(); await resume.promise; });
  vi.spyOn(agent, 'abort').mockImplementation(aborted.open);
  const watch = (await c.post('task-watch', { sessionId })).body!.getReader();
  expect(await frame(watch)).toMatchObject({ op: 'task-watch', data: { execution: { status: 'idle' } } });
  const created = await c.call('task-create', { sessionId, objective: 'test', context: 'private draft' });
  expect(created.execution.status).toBe('running');
  await waiting.promise;
  const closing = c.close();
  await aborted.promise;
  expect(service.isManaged(sessionId)).toBe(true);
  resume.open();
  expect((await closing).outcome).toBe('closed');
  const changes = await drain(watch);
  expect(changes.at(-1)).toMatchObject({
    type: 'agent_task_runtime_state', sessionId, snapshot: { execution: { status: 'paused' } },
  });
  expect(JSON.stringify(changes)).not.toMatch(/private draft|branchEntries|windowToken/);
  expect(prompt).not.toHaveBeenCalled();
  const reopened = await issue();
  await reopened.open(sessionId, true);
  expect((await reopened.call('task-get', { sessionId })).execution).toMatchObject({
    taskId: created.execution.taskId, status: 'paused',
  });
  expect((await reopened.call('preflight')).executions).toEqual([]);
});

it('T11 failed preflight and timeout preserve the window and permit a targeted retry', async () => {
  const c = await issue();
  const id = randomUUID();
  await c.open(id);
  vi.spyOn(agentManager, 'getAgent').mockReturnValueOnce(null);
  expect(await (await c.post('preflight')).json()).toMatchObject({ error: { code: 'RESTORE_FAILED' } });
  const turn = await send(c, id);
  const idle = gate();
  vi.spyOn(turn.agent, 'waitForIdle').mockImplementationOnce(() => idle.promise);
  const { closeId, revision } = await c.call('preflight');
  vi.mocked(service.handle).mockImplementationOnce((host, input, options) => handle(host, input, { ...options, timeoutMs: 1 }));
  const result = await c.call('confirm', { closeId, revision, targets: [turn.target] });
  expect(result).toMatchObject({ outcome: 'incomplete', results: [{ code: 'STOP_TIMEOUT' }] });
  expect(service.isManaged(id)).toBe(true);
  expect(turn.abort).toHaveBeenCalledOnce();
  idle.open();
  expect((await c.call('retry', { closeId, revision })).outcome).toBe('closed');
  expect(service.isManaged(id)).toBe(false);
});

it('T06 prevents legacy access across route bundles, including aggregates and both destroy fallbacks', async () => {
  const c = await issue();
  const sessionId = randomUUID();
  await c.open(sessionId);
  const { projectId } = scope;
  const legacy = await store.createSession({ projectId, projectName: 'legacy', agentType: 'assistant', projectContext: scope });
  vi.resetModules();
  const routes = await import('../route');
  const session = await import('../[sessionId]/route');
  const messages = await import('../[sessionId]/messages/route');
  const summary = await import('../[sessionId]/summary/route');
  const statistics = await import('../[sessionId]/statistics/route');
  const destroy = await import('../destroy/route');
  const direct = await import('../[sessionId]/destroy/route');
  const reloaded = await import('../window/route');
  const server = await import('@originos/core/lib/features/agent/server');
  expect(server.assistantWindowService).toBe(service);
  const list = await reloaded.POST(new NextRequest(endpoint, {
    method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, op: 'list', requestId: randomUUID(), window: c.window }),
  }));
  expect(data(await list.json(), 'list').count).toBe(2);

  const url = `${origin}/api/agent/sessions?projectId=${projectId}&entryType=agent&entryId=${scope.entryId}`;
  const input = (fields = {}) => new NextRequest(url, { method: 'POST', body: JSON.stringify(fields) });
  const params = { params: { sessionId } };
  const remove = vi.spyOn(agentManager, 'finalizeAndRemoveAgent');
  for (const response of await Promise.all([
    routes.POST(input({ projectId, sessionId: sessionId.toUpperCase(), projectName: 'forged' })),
    session.GET(input(), params), session.PUT(input(), params), session.DELETE(input(), params),
    summary.GET(input(), params), statistics.GET(input(), params),
    messages.GET(input(), params), messages.POST(input({ content: 'forged' }), params),
    direct.POST(input(), params), destroy.POST(input({ sessionId })),
    destroy.POST(input({ projectId })), destroy.POST(input({ sessionId: 'alias', projectId })),
  ])) {
    expect(response.status).toBe(409);
    expect(await response.text()).not.toMatch(/fixture|private|forged|windowToken/);
  }
  expect(remove).not.toHaveBeenCalledWith(sessionId);
  const visible = await (await routes.GET(new NextRequest(url))).json();
  expect(visible.data).toMatchObject({ count: 1, sessions: [{ sessionId: legacy.sessionId }] });
  // Legacy global-session pointers may lead to a project containing both kinds of sessions.
  vi.spyOn(server.agentSessionService, 'getSession').mockResolvedValueOnce(legacy);
  const stats = await statistics.GET(input(), { params: { sessionId: legacy.sessionId } });
  expect((await stats.json()).data.totalSessions).toBe(1);
  vi.mocked(server.agentSessionService.getSession).mockResolvedValueOnce(legacy);
  expect((await direct.POST(input(), { params: { sessionId: 'alias' } })).status).toBe(409);
  expect(remove).not.toHaveBeenCalledWith(sessionId);

  const { getGlobalSpawner } = await import('@originos/core/modules/collaboration-runtime/sandbox/agent-spawner');
  const spawner = getGlobalSpawner();
  const kill = vi.spyOn(spawner, 'destroy').mockResolvedValue(undefined);
  vi.spyOn(spawner, 'list').mockReturnValue([{ id: sessionId } as ReturnType<typeof spawner.list>[number]]);
  vi.spyOn(spawner, 'get').mockImplementation(id => spawner.list().find(item => item.id === id));
  vi.spyOn(server.agentSessionService, 'listSessions').mockResolvedValue([{ ...visible.data.sessions[0], sessionId }]);
  vi.stubEnv('USE_COLLABORATION_RUNTIME', 'true');
  try {
    expect((await destroy.POST(input({ projectId, sessionId: 'alias' }))).status).toBe(409);
    expect((await direct.POST(input(), { params: { sessionId: sessionId.slice(0, 8) } })).status).toBe(409);
    expect(kill).not.toHaveBeenCalled();
  } finally {
    vi.stubEnv('USE_COLLABORATION_RUNTIME', 'false');
  }
  expect((await c.close()).outcome).toBe('closed');
  expect((await session.DELETE(input(), params)).status).toBe(200);
});
