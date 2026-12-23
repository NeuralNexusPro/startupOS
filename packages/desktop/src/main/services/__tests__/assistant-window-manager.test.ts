import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantWindowIdentityV1, AssistantWindowResponseV1 } from '@originos/core/lib/integrations/electron';
import { IPC_CHANNELS as IPC } from '../../ipc-protocol';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

const rendererUrl = 'http://localhost:3111/';
const handlers = new Map<string, (event: unknown, request: unknown) => unknown>();
const windows: NativeWindow[] = [];
const dialog = vi.fn<[unknown, MessageBoxOptions], Promise<{ response: number }>>();
const scope = { entryId: 'reader', projectId: 'reader', entryType: 'agent' as const };

class NativeWindow extends EventEmitter {
  readonly id = windows.push(this);
  destroyed = false;
  readonly send = vi.fn((channel: string, event: unknown) => { this.emit(channel, event); });
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: rendererUrl, send: this.send }, send: this.send,
    isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(),
  });
  static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
  event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  async loadURL(url: string) {
    this.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    this.webContents.mainFrame = { url, send: this.send };
    this.webContents.emit('did-navigate', {}, url);
  }
  minimize = vi.fn();
  setProgressBar = vi.fn();
  isDestroyed() { return this.destroyed; }
  close() {
    let prevented = false;
    this.emit('close', { preventDefault() { prevented = true; } });
    if (!prevented) this.destroy();
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.webContents.emit('destroyed');
    this.emit('closed');
  }
}

let root: string;
let manager: import('../../window-manager').ElectronWindowManager;
type Server = typeof import('@originos/core/lib/features/agent/server');
let service: Server['assistantWindowService'];
let agentManager: Server['agentManager'];
let agentSessionService: Server['agentSessionService'];
let setup: () => void;
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'os26-ipc-'));
  vi.stubEnv('DATA_ROOT', root);
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture');
  vi.doMock('electron', () => ({
    BrowserWindow: NativeWindow, ipcMain: { handle: handlers.set.bind(handlers) },
    dialog: { showMessageBox: dialog },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  }));
  const { ElectronWindowManager } = await import('../../window-manager');
  const { AgentSessionService } = await import('../agent-session-service');
  const { MiscService } = await import('../misc-service');
  ({ agentManager, agentSessionService, assistantWindowService: service } = await import('@originos/core/lib/features/agent/server'));
  setup = () => {
    manager = new ElectronWindowManager({ rendererUrl });
    home = new NativeWindow();
    manager.setMainWindow(home as unknown as BrowserWindow);
    new AgentSessionService();
    new MiscService();
  };
}, 30000);
let home: NativeWindow;
const invoke = async (channel: string, event: unknown, input: unknown) => handlers.get(channel)!(event, input);
const request = async (event: unknown, body: object) => await invoke(IPC.AGENT_SESSION_WINDOW, event, {
  version: 1, requestId: randomUUID(), ...body,
}) as AssistantWindowResponseV1;

function config(id: string, overrides = {}) {
  return {
    id, title: '助手', route: '/window',
    query: { ...scope, windowType: 'agent', agentType: 'assistant', agentId: scope.entryId, ...overrides },
  };
}

async function create(id: string, overrides = {}) {
  await invoke(IPC.WINDOW_CREATE, home.event(), config(id, overrides));
  return windows.at(-1)!;
}

function client(win: NativeWindow, window: AssistantWindowIdentityV1) {
  const call = (op: string, fields = {}) => request(win.event(), { window, op, ...fields });
  let sequence = 0;
  const select = (sessionId: string) => call('select', { sessionId, selectionSeq: ++sequence });
  const open = async (sessionId: string, restore = false) => {
    const result = await (restore ? call('restore', { sessionId }) : call('create', { sessionId, projectName: '助手' }));
    expect(result).toMatchObject({ success: true, data: { sessionId } });
    expect(await call('bind', { sessionId })).toMatchObject({ success: true });
    expect(await select(sessionId)).toMatchObject({ success: true });
    return result;
  };
  return { win, window, call, select, open };
}

async function issue(win: NativeWindow) {
  const issued = await request(win.event(), { op: 'issue', scope });
  if (!issued.success || issued.op !== 'issue') throw new Error('Expected a registered assistant');
  return client(win, issued.data);
}

async function run(c: ReturnType<typeof client>, sessionId: string) {
  const agent = agentManager.getAgent(sessionId)!;
  const entered = gate(), finish = gate(), settled = gate();
  const prompt = vi.spyOn(agent, 'prompt').mockImplementation(async () => { entered.open(); await finish.promise; });
  const abort = vi.spyOn(agent, 'abort').mockImplementation(finish.open);
  const subscribe = vi.spyOn(agent, 'subscribe');
  const target = { requestId: randomUUID(), streamId: randomUUID(), sessionId };
  const body = { ...target, content: '你好' };
  c.win.on(IPC.AGENT_EVENT, (event: { type: string; requestId: string }) => {
    if (event.type === 'settled' && event.requestId === target.requestId) settled.open();
  });
  expect(await c.call('send', body)).toMatchObject({ success: true, data: target });
  await entered.promise;
  const receive = subscribe.mock.calls.at(-1)![0];
  const delta = (text: string) => receive({ type: 'text_delta', delta: text } as never);
  return { target, body, delta, finish: finish.open, prompt, abort, settled: settled.promise };
}

beforeEach(async () => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No network in desktop fixtures'));
  for (const id of ['reader', 'expert']) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), `---\nagentType: ${id === 'reader' ? 'assistant' : 'role-agent'}\n---\nfixture`);
  }
  dialog.mockResolvedValue({ response: 0 });
  setup();
});

afterEach(async () => {
  for (const window of windows.splice(0)) window.destroy();
  await vi.waitFor(() => expect(service.prepareNativeClose().previews).toHaveLength(0));
  agentManager.destroyAll();
  await rm(path.join(root, 'projects'), { recursive: true, force: true });
  handlers.clear();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('OS.26 native window IPC with the Core registry', () => {
  it('T06 binds the opening entry and document, rejecting unregistered frames, roles and stale capabilities', async () => {
    const first = await create('one');
    const c = await issue(first);
    const second = await create('two', { agentType: 'unknown' });
    const other = await issue(second);
    const stale = first.event();
    const issueRequest = { op: 'issue', scope };
    for (const event of [home.event(), { ...stale, senderFrame: null }, { ...stale, senderFrame: { ...stale.senderFrame } },
      (await create('expert', { agentId: 'expert', entryId: 'expert', projectId: 'expert' })).event(),
      (await create('role', { windowType: 'role-agent', entryType: 'role-agent' })).event(),
      (await create('mismatch', { projectId: 'other' })).event()]) {
      expect(await request(event, issueRequest)).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    }
    await expect(invoke(IPC.WINDOW_CREATE, second.event(), config('forged'))).rejects.toThrow();
    expect(await request(first.event(), { ...issueRequest, scope: { ...scope, projectId: 'other' } }))
      .toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    expect(await other.call('list', { window: c.window })).toMatchObject({ error: { code: 'OWNERSHIP_MISMATCH' } });
    await invoke(IPC.WINDOW_CLOSE, second.event(), 'one');
    expect(first.destroyed).toBe(false);
    await first.loadURL(first.webContents.mainFrame.url);
    expect(await request(stale, issueRequest)).toMatchObject({ success: false });
    expect(await c.call('list')).toMatchObject({ error: { code: 'WINDOW_EXPIRED' } });
    expect((await issue(first)).window.windowId).not.toBe(c.window.windowId);
    first.webContents.mainFrame.url = 'https://other.invalid/window';
    expect(await request(first.event(), issueRequest)).toMatchObject({ success: false });
  });

  it('T05 routes batches and stop receipts by turn while another window continues', async () => {
    const a = await issue(await create('one')), b = await issue(await create('two'));
    await a.open('a');
    const first = await run(a, 'a');
    await b.open('b');
    const other = await run(b, 'b');
    expect(await a.call('send', first.body)).toMatchObject({ success: true });
    expect(first.prompt).toHaveBeenCalledOnce();
    expect(await a.call('send', { ...first.body, requestId: 'another', streamId: 'another-stream' })).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    first.delta('第一');
    first.delta('段');
    other.delta('乙');
    expect(await b.call('stop', { target: first.target })).toMatchObject({ success: false });
    expect(await a.call('stop', { target: first.target })).toMatchObject({ data: { saved: true, state: 'stopped' } });
    expect(a.win.send).toHaveBeenCalledWith(IPC.AGENT_EVENT, expect.objectContaining({
      ...first.target, windowId: a.window.windowId, type: 'batch_events', events: [{ type: 'text_delta', data: { delta: '段' } }],
    }));
    expect(JSON.stringify(b.win.send.mock.calls)).not.toContain('第一');
    expect(JSON.stringify(a.win.send.mock.calls)).not.toContain('乙');
    const before = a.win.send.mock.calls.length;
    first.delta('迟到');
    expect(a.win.send.mock.calls).toHaveLength(before);
    const next = await run(a, 'a');
    first.delta('迟到');
    expect(await a.call('stop', { target: first.target })).toMatchObject({ data: { state: 'stopped' } });
    expect(next.abort).not.toHaveBeenCalled();
    expect(JSON.stringify(a.win.send.mock.calls)).not.toContain('迟到');
    next.finish();
    await next.settled;
    expect(await a.call('stop', { target: { ...first.target, streamId: 'forged' } })).toMatchObject({ error: { code: 'STALE_EXECUTION' } });
    expect(other.abort).not.toHaveBeenCalled();
    other.finish();
    await other.settled;
  });
});

describe('OS.26 native close and exit', () => {
  it('T09 coalesces IPC, keyboard and native close, retains two background streams on Esc and keeps the Dock', async () => {
    const c = await issue(await create('one'));
    await c.open('a');
    const a = await run(c, 'a');
    await c.open('b');
    const b = await run(c, 'b');
    await c.open('idle');
    manager.minimizeWindow('one');
    expect(c.win.minimize).toHaveBeenCalledOnce();
    expect(dialog).not.toHaveBeenCalled();
    const answer = gate();
    dialog.mockImplementationOnce(async () => { await answer.promise; return { response: 0 }; });
    const preventDefault = vi.fn();
    c.win.webContents.emit('before-input-event', { preventDefault }, { type: 'keyDown', key: 'w', meta: true, control: true });
    c.win.close();
    await invoke(IPC.WINDOW_CLOSE, home.event(), 'one');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dialog).toHaveBeenCalledOnce();
    expect(dialog.mock.calls[0]?.[1]).toMatchObject({
      message: '还有 2 个会话正在运行', buttons: ['取消', '停止并关闭'], defaultId: 0, cancelId: 0,
      detail: expect.stringMatching(/reader \(1\)[\s\S]*reader \(2\)/),
    });
    expect(await c.call('create', { sessionId: 'new', projectName: '助手' })).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    expect(await c.call('preflight')).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    a.delta('取消期间');
    answer.open();
    await vi.waitFor(async () => expect(await c.select('idle')).toMatchObject({ success: true }));
    expect(c.win.destroyed).toBe(false);
    expect(home.send).not.toHaveBeenCalled();
    expect(a.abort).not.toHaveBeenCalled();
    expect(b.abort).not.toHaveBeenCalled();
    a.finish();
    b.finish();
    await Promise.all([a.settled, b.settled]);
    await invoke(IPC.WINDOW_CLOSE, c.win.event(), 'one');
    await vi.waitFor(() => expect(c.win.destroyed).toBe(true));
    expect(dialog).toHaveBeenCalledOnce();
    expect(home.send).toHaveBeenCalledOnce();
    expect(home.send).toHaveBeenCalledWith(IPC.WINDOW_CLOSED, 'one');
  });

  it('T10 waits for both receipts before native close, leaving the other window alive; reopens without prompting', async () => {
    const c = await issue(await create('one')), other = await issue(await create('two'));
    await c.open('a');
    const a = await run(c, 'a');
    a.delta('已生成部分');
    await c.open('b');
    await run(c, 'b');
    await other.open('c');
    const ongoing = await run(other, 'c');
    const save = agentSessionService.saveAssistantTurn.bind(agentSessionService);
    const saving = gate(), allowWrite = gate();
    vi.spyOn(agentSessionService, 'saveAssistantTurn').mockImplementation(async (...args: Parameters<typeof save>) => {
      if (args[0].sessionId === 'a') { saving.open(); await allowWrite.promise; }
      return save(...args);
    });
    dialog.mockResolvedValueOnce({ response: 1 });
    c.win.close();
    await saving.promise;
    expect(c.win.setProgressBar).toHaveBeenLastCalledWith(2);
    expect(c.win.destroyed).toBe(false);
    expect(home.send).not.toHaveBeenCalled();
    expect(service.isManaged('a')).toBe(true);
    allowWrite.open();
    await vi.waitFor(() => expect(c.win.destroyed).toBe(true));
    expect(home.send).toHaveBeenCalledWith(IPC.WINDOW_CLOSED, 'one');
    expect(c.win.setProgressBar).toHaveBeenLastCalledWith(-1);
    expect(ongoing.abort).not.toHaveBeenCalled();
    expect(service.isManaged('c')).toBe(true);
    const reopened = await issue(await create('one'));
    expect(await reopened.open('a', true)).toMatchObject({ data: { messages: [
      { role: 'user' }, { role: 'assistant', content: '已生成部分', stopped: true },
    ] } });
    expect(await reopened.open('b', true)).toMatchObject({ data: { messages: [{ role: 'user', stopped: true }] } });
    expect(await reopened.call('preflight')).toMatchObject({ data: { executions: [] } });
    expect(await c.call('list')).toMatchObject({ success: false });
    ongoing.finish();
    await ongoing.settled;
  });

  it('T11 leaves the window open on unknown status and prevents duplicate renderer and native prompts', async () => {
    const c = await issue(await create('one'));
    await c.open('a');
    const preflight = vi.spyOn(service, 'prepareNativeClose').mockImplementationOnce(() => { throw new Error('private'); });
    c.win.close();
    expect(dialog.mock.calls[0]?.[1].message).toContain('无法确认运行状态');
    expect(JSON.stringify(dialog.mock.calls[0]?.[1])).not.toContain('private');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(c.win.destroyed).toBe(false);
    const preview = await c.call('preflight');
    if (!preview.success || preview.op !== 'preflight') throw new Error('Expected preview');
    c.win.close();
    expect(preflight).toHaveBeenCalledOnce();
    expect(await manager.confirmAssistantExit()).toBe(false);
    const { closeId, revision } = preview.data;
    expect(await c.call('confirm', { closeId, revision, targets: [] })).toMatchObject({ data: { outcome: 'closed' } });
    expect(await request(c.win.event(), { op: 'issue', scope })).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    c.win.close();
    expect(c.win.destroyed).toBe(true);
    expect(preflight).toHaveBeenCalledOnce();
    expect(dialog).toHaveBeenCalledOnce();
  });

  it('T11 retains natural completion during confirmation and retries only an unacknowledged final write', async () => {
    const c = await issue(await create('one'));
    await c.open('a');
    const a = await run(c, 'a');
    await c.open('b');
    const b = await run(c, 'b');
    const answer = gate(), retry = gate(), failed = gate();
    dialog.mockImplementationOnce(async () => { await answer.promise; return { response: 1 }; })
      .mockImplementationOnce(async () => { failed.open(); await retry.promise; return { response: 1 }; });
    c.win.close();
    a.delta('自然完成');
    a.finish();
    await a.settled;
    b.delta('半句');
    const save = agentSessionService.saveAssistantTurn.bind(agentSessionService);
    const writes = vi.spyOn(agentSessionService, 'saveAssistantTurn').mockImplementationOnce(async (...args: Parameters<typeof save>) => {
      await save(...args);
      throw new Error('private');
    });
    answer.open();
    await failed.promise;
    expect(a.abort).not.toHaveBeenCalled();
    expect(c.win.destroyed).toBe(false);
    expect(home.send).not.toHaveBeenCalled();
    expect(dialog.mock.calls[1]?.[1]).toMatchObject({
      detail: expect.stringMatching(/已完成[\s\S]*保存失败/), buttons: ['返回窗口', '重试'], cancelId: 0,
    });
    retry.open();
    await vi.waitFor(() => expect(c.win.destroyed).toBe(true));
    expect(writes.mock.calls).toHaveLength(2);
    expect(writes.mock.calls[0]).toEqual(writes.mock.calls[1]);
    expect((await agentSessionService.getSession('b', 'reader'))?.messages.map(item => item.content)).toEqual(['你好', '半句']);
    expect((await agentSessionService.getSession('a', 'reader'))?.messages.at(-1)?.metadata?.['assistantTurnState']).toBe('completed');
  });

  it('T12 cancels globally, blocks new windows and issuance, then confirms once before the actual close', async () => {
    const one = await issue(await create('one')), two = await issue(await create('two'));
    const pending = await create('pending');
    await one.open('a');
    const a = await run(one, 'a');
    await two.open('b');
    const b = await run(two, 'b');
    const answer = gate();
    dialog.mockImplementationOnce(async () => { await answer.promise; return { response: 0 }; });
    const { createAssistantExitHandler } = await import('../assistant-window-close');
    const cleaned = gate(), shutdown = gate();
    const quit = vi.fn();
    const cleanup = vi.fn(async () => {
      expect(service.isManaged('a')).toBe(false);
      expect(service.isManaged('b')).toBe(false);
      manager.closeAllWindows();
      cleaned.open();
      await shutdown.promise;
    });
    const exit = createAssistantExitHandler(() => manager.confirmAssistantExit(), cleanup, quit);
    const event = { preventDefault: vi.fn() };
    exit.beforeQuit(event);
    exit.beforeQuit(event);
    const firstRequest = exit.requestExit();
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    one.win.close();
    await expect(create('new')).rejects.toThrow();
    expect(await request(pending.event(), { op: 'issue', scope })).toMatchObject({ error: { code: 'WINDOW_CLOSING' } });
    expect(dialog).toHaveBeenCalledOnce();
    expect(dialog.mock.calls[0]?.[1]).toMatchObject({ message: '还有 2 个会话正在运行', detail: expect.stringMatching(/窗口 1[\s\S]*窗口 2/) });
    answer.open();
    expect(await firstRequest).toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(a.abort).not.toHaveBeenCalled();
    expect(b.abort).not.toHaveBeenCalled();
    expect(home.send).not.toHaveBeenCalled();
    await issue(pending);
    dialog.mockResolvedValueOnce({ response: 1 });
    exit.beforeQuit(event);
    await cleaned.promise;
    exit.beforeQuit(event);
    expect(quit).not.toHaveBeenCalled();
    expect(dialog).toHaveBeenCalledTimes(2);
    expect(home.send).toHaveBeenCalledTimes(3);
    shutdown.open();
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
    exit.beforeQuit(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(4);
    expect(cleanup).toHaveBeenCalledOnce();
  });
});

describe('OS.26 exclusive session access', () => {
  it('T06 filters old lists and blocks every targeted legacy command, including project fallback and launcher', async () => {
    const c = await issue(await create('one'));
    const other = await issue(await create('two'));
    await c.open('owned');
    const body = { version: 1, ...scope, sessionId: 'owned', projectName: '助手', content: 'private' };
    for (const channel of [
      IPC.AGENT_SESSION_CREATE, IPC.AGENT_SESSION_GET, IPC.AGENT_SESSION_UPDATE, IPC.AGENT_SESSION_DELETE,
      IPC.AGENT_SESSION_STATISTICS, IPC.AGENT_SESSION_SUMMARY, IPC.AGENT_SESSION_MESSAGE, IPC.AGENT_SESSION_MESSAGE_STREAM,
      IPC.AGENT_SESSION_BIND_WINDOW, IPC.AGENT_SESSION_ABORT, IPC.AGENT_SESSION_DESTROY, IPC.LAUNCH,
      IPC.AGENT_TASK_GET, IPC.AGENT_TASK_CREATE, IPC.AGENT_TASK_CONTROL,
    ]) {
      const response = await invoke(channel, other.win.event(), body);
      expect(response, channel).toMatchObject({ success: false, error: { code: 'OWNERSHIP_MISMATCH' } });
      expect(JSON.stringify(response)).not.toContain('private');
    }
    expect(await invoke(IPC.AGENT_SESSION_LIST, other.win.event(), scope)).toMatchObject({ data: { sessions: [], count: 0 } });
    expect(await invoke(IPC.AGENT_SESSION_DESTROY, other.win.event(), { projectId: 'reader' }))
      .toMatchObject({ data: { agentDestroyed: false } });
    expect(await invoke(IPC.AGENT_SESSION_DESTROY, other.win.event(), { sessionId: 'OWNED' })).toMatchObject({ success: false });
    expect(await other.call('list')).toMatchObject({ data: { sessions: [] } });
    expect(await other.call('restore', { sessionId: 'owned' })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    expect(await c.select('owned')).toMatchObject({ success: true });
  });

  it('T06 acquires before the first await and releases on failure, including queued task commands', async () => {
    const c = await issue(await create('one'));
    for (const channel of [IPC.AGENT_SESSION_GET, IPC.AGENT_TASK_GET]) {
      const waiting = gate();
      vi.spyOn(agentSessionService, 'getSession').mockImplementationOnce(async () => { await waiting.promise; return null; });
      const legacy = invoke(channel, home.event(), { version: 1, sessionId: 'pending', ...scope });
      expect(await c.call('restore', { sessionId: 'pending' })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
      waiting.open();
      expect(await legacy).toMatchObject({ success: false });
      expect(await c.call('restore', { sessionId: 'pending' })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    await c.open('pending');
  });

  it('T06 holds a legacy stream reservation past the started acknowledgement until reply persistence', async () => {
    const c = await issue(await create('one'));
    await c.open('s');
    await c.call('release', { sessionId: 's' });
    const pending = gate();
    const original = agentManager.getOrRestoreAgentRuntime.bind(agentManager);
    vi.spyOn(agentManager, 'getOrRestoreAgentRuntime').mockImplementationOnce(async (session: Parameters<typeof original>[0]) => {
      const agent = await original(session);
      vi.spyOn(agent, 'prompt').mockImplementation(async () => { await pending.promise; });
      return agent;
    });
    const release = gate();
    const released = vi.fn();
    const reserve = service.acquireLegacy.bind(service);
    const acquire = vi.spyOn(service, 'acquireLegacy').mockImplementationOnce((id: string) => {
      const done = reserve(id);
      return () => { done?.(); released(); release.open(); };
    });
    const started = await invoke(IPC.AGENT_SESSION_MESSAGE_STREAM, home.event(), {
      sessionId: 's', ...scope, streamId: 'old-stream', content: '消息',
    });
    expect(started).toMatchObject({ data: { started: true } });
    expect(acquire).toHaveBeenCalledWith('s');
    expect(released).not.toHaveBeenCalled();
    expect(await c.call('restore', { sessionId: 's' })).toMatchObject({ error: { code: 'WINDOW_CONFLICT' } });
    pending.open();
    await release.promise;
    expect(released).toHaveBeenCalledOnce();
    await agentManager.finalizeAndRemoveAgent('s');
    await c.open('s', true);
  });

  it('T05/T10 delivers one task subscription to its owner and pauses the actual task on close', async () => {
    const c = await issue(await create('one')), other = await issue(await create('two'));
    await c.open('job');
    const agent = agentManager.getAgent('job')!;
    const started = gate(), pending = gate();
    vi.spyOn(agent, 'prompt').mockImplementation(async () => { started.open(); await pending.promise; });
    vi.spyOn(agent, 'abort').mockImplementation(pending.open);
    for (let i = 0; i < 2; i++) expect(await c.call('task-watch', { sessionId: 'job' })).toMatchObject({ success: true });
    expect(await other.call('task-watch', { sessionId: 'job' })).toMatchObject({ success: false });
    expect(await c.call('task-create', { sessionId: 'job', objective: '生成任务' })).toMatchObject({ success: true });
    await started.promise;
    expect(await c.call('send', { sessionId: 'job', streamId: 's', content: '并发' })).toMatchObject({ success: false });
    dialog.mockResolvedValueOnce({ response: 1 });
    c.win.close();
    await vi.waitFor(() => expect(c.win.destroyed).toBe(true));
    const states = c.win.send.mock.calls.filter(([channel]) => channel === IPC.AGENT_TASK_EVENT).map(([, state]) => state);
    expect(states.at(-1)).toMatchObject({
      windowId: c.window.windowId, sessionId: 'job', snapshot: { execution: { status: 'paused' } },
    });
    expect(other.win.send).not.toHaveBeenCalled();
    expect((await agentSessionService.getSession('job', 'reader'))?.taskRuntime?.execution.status).toBe('paused');
  });

  it('T10 tears down a crashed document once and never delivers its late event to a replacement', async () => {
    const c = await issue(await create('one'));
    await c.open('old');
    const turn = await run(c, 'old');
    turn.delta('已收');
    const dispose = vi.spyOn(service, 'destroy');
    c.win.webContents.emit('render-process-gone');
    c.win.destroy();
    expect(dispose).toHaveBeenCalledOnce();
    await dispose.mock.results[0]!.value;
    const replacement = await issue(await create('one'));
    turn.delta('迟到');
    expect(replacement.win.send).not.toHaveBeenCalled();
    expect(await replacement.call('list', { window: c.window })).toMatchObject({ success: false });
    expect((await agentSessionService.getSession('old', 'reader'))?.messages.at(-1)?.metadata?.['assistantTurnState']).toBe('stopped');
  });
});

it('T11 obtains a fresh preview before accepting a changed target set, and unlocks on cancellation', async () => {
  const c = await issue(await create('one'));
  await c.open('a');
  const a = await run(c, 'a');
  const prepare = service.prepareNativeClose.bind(service);
  const initial = prepare();
  const item = initial.previews[0]!;
  const firstFinish = vi.fn(async () => {
    await initial.finish('cancel');
    const changed = prepare().previews[0]!;
    return [{ windowId: changed.windowId, result: { outcome: 'reconfirm' as const, preview: changed.preview } }];
  });
  vi.spyOn(service, 'prepareNativeClose').mockReturnValueOnce({
    previews: [{ ...item, preview: { ...item.preview, executions: item.preview.executions.map(
      row => ({ ...row, streamId: 'previous', title: '旧轮次' }),
    ) } }],
    finish: firstFinish,
  });
  dialog.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
  c.win.close();
  await vi.waitFor(() => expect(dialog).toHaveBeenCalledTimes(2));
  expect(firstFinish).toHaveBeenCalledWith('confirm');
  expect(dialog.mock.calls[0]?.[1].detail).toContain('旧轮次');
  expect(dialog.mock.calls[1]?.[1].detail).toContain('reader');
  expect(c.win.destroyed).toBe(false);
  expect(a.abort).not.toHaveBeenCalled();
  expect(await c.select('a')).toMatchObject({ success: true });
  a.finish();
  await a.settled;
});

function failFirstReleaseOfB() {
  const prepare = agentManager.prepareAssistantRelease.bind(agentManager);
  const attempts: string[] = [];
  vi.spyOn(agentManager, 'prepareAssistantRelease').mockImplementation(async (id, agent) => {
    const first = !attempts.includes(id);
    attempts.push(id);
    if (id === 'b' && first) return false;
    return prepare(id, agent);
  });
  return attempts;
}

it('T12 keeps every window and Dock entry until the unsuccessful release alone has been retried', async () => {
  const a = await issue(await create('one')), b = await issue(await create('two'));
  await a.open('a');
  await b.open('b');
  const attempts = failFirstReleaseOfB();
  const failed = gate(), retry = gate();
  dialog.mockImplementationOnce(async () => { failed.open(); await retry.promise; return { response: 1 }; });
  const quit = manager.confirmAssistantExit();
  await Promise.race([failed.promise, quit]);
  expect(a.win.destroyed || b.win.destroyed).toBe(false);
  expect(home.send).not.toHaveBeenCalled();
  expect(dialog.mock.calls[0]?.[1]).toMatchObject({ detail: expect.stringContaining('释放会话失败') });
  expect(attempts.sort()).toEqual(['a', 'b']);
  expect(service.isManaged('a') && service.isManaged('b')).toBe(true);
  retry.open();
  expect(await quit).toBe(true);
  expect(attempts.sort()).toEqual(['a', 'b', 'b']);
  expect(service.isManaged('a') || service.isManaged('b')).toBe(false);
  manager.closeAllWindows();
  expect(a.win.destroyed && b.win.destroyed).toBe(true);
  expect(home.send).toHaveBeenCalledTimes(2);
  expect(home.send).toHaveBeenCalledWith(IPC.WINDOW_CLOSED, 'one');
  expect(home.send).toHaveBeenCalledWith(IPC.WINDOW_CLOSED, 'two');
  expect(dialog).toHaveBeenCalledOnce();
});

it('T12 returns both windows to their original sessions and receipts after a partial quit failure', async () => {
  const a = await issue(await create('one')), b = await issue(await create('two'));
  await a.open('a');
  await b.open('b');
  const first = await run(a, 'a'), second = await run(b, 'b');
  first.delta('甲');
  second.delta('乙');
  const attempts = failFirstReleaseOfB();
  const remove = vi.spyOn(agentManager, 'removeAgent');
  dialog.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
  const { createAssistantExitHandler } = await import('../assistant-window-close');
  const cleanup = vi.fn(async () => { manager.closeAllWindows(); });
  const quit = vi.fn();
  const exit = createAssistantExitHandler(() => manager.confirmAssistantExit(), cleanup, quit);
  exit.beforeQuit({ preventDefault: vi.fn() });
  expect(await exit.requestExit()).toBe(false);
  expect(dialog).toHaveBeenCalledTimes(2);
  expect(dialog.mock.calls[0]?.[1]).toMatchObject({ message: '还有 2 个会话正在运行' });
  expect(dialog.mock.calls[1]?.[1]).toMatchObject({
    detail: expect.stringContaining('释放会话失败'), buttons: ['返回窗口', '重试'], cancelId: 0, defaultId: 0,
  });
  expect(attempts.sort()).toEqual(['a', 'b']);
  expect(cleanup).not.toHaveBeenCalled();
  expect(quit).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(home.send).not.toHaveBeenCalled();

  for (const [c, turn, partial] of [[a, first, '甲'], [b, second, '乙']] as const) {
    const { target } = turn;
    const { sessionId } = target;
    const receipt = { ...target, state: 'stopped', saved: true };
    expect(c.win.destroyed).toBe(false);
    expect(service.isManaged(sessionId)).toBe(true);
    expect(turn.abort).toHaveBeenCalledOnce();
    expect(await c.select(sessionId)).toMatchObject({ success: true, data: { sessionId, execution: receipt } });
    expect(await c.call('send', turn.body)).toMatchObject({ success: true, data: receipt });
    expect(turn.prompt).toHaveBeenCalledOnce();

    const next = await run(c, sessionId);
    expect(await c.call('stop', { target })).toMatchObject({ success: true, data: receipt });
    expect(await c.call('status', { target: next.target })).toMatchObject({ data: { ...next.target, saved: false } });
    next.delta('继续');
    next.finish();
    await next.settled;
    expect(await c.call('status', { target: next.target })).toMatchObject({ data: { state: 'completed', saved: true } });
    expect((await agentSessionService.getSession(sessionId, 'reader'))?.messages.map(item => item.content))
      .toEqual(['你好', partial, '你好', '继续']);
  }
  expect(home.send).not.toHaveBeenCalled();
});
