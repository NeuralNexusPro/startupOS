import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import type { AssistantMessageEventStream, Context } from '@originos/pi-agent-adapter/ai';
import type { BrowserWindow } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StandaloneDeliverablesQuery, StandaloneItemRecoveryTicket, StandaloneItemSessionReader, StandaloneRunLedger, StandaloneSupplementScope,
} from '@originos/core/modules/collaboration-runtime/facade';
import {
  IPC_CHANNELS as IPC, type StandaloneBatchCommand, type StandaloneBatchResult, type StandaloneDeliverablesReply,
} from '../../ipc-protocol';
import type { DesktopBatchOptions } from '../collaboration-standalone-batch-ipc';
import type { DesktopDeliverablesViewer } from '../collaboration-deliverables-ipc';
import type { DesktopProofStorage } from '../collaboration-standalone-recovery';
import { controlledTools } from './collaboration-batch-tools';
import { createReport, html } from './collaboration-report';

vi.mock('@originos/pi-agent-adapter/ai', async importOriginal => ({
  ...await importOriginal<typeof import('@originos/pi-agent-adapter/ai')>(), getModel: vi.fn(), streamSimple: vi.fn(),
  completeSimple: async () => ({ role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify({ status: 'complete', reason: 'fixture' }) }] }),
}));

const rendererUrl = 'http://127.0.0.1:3111/';
const channel = IPC.COLLAB_STANDALONE_BATCH_DISPATCH;
type Handler<T> = (event: unknown, ...args: unknown[]) => Promise<T>;
const handlers = new Map<string, Handler<unknown>>();
const windows: TestWindow[] = [];
// Simulate the OS credential service only. No in-memory journal survives a service restart.
const storage: DesktopProofStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async text => Buffer.from(Buffer.from(text).toString('base64')),
  decryptStringAsync: async bytes => ({ result: Buffer.from(bytes.toString(), 'base64').toString(), shouldReEncrypt: false }),
};
const capabilities = { supportsForEach: true };
const denied = { status: 'rejected', code: 403 };
const disabled = { status: 'rejected', code: 503 };
const conflict = { status: 'rejected', code: 409 };
const launch = (definitionId = 'flow') => ({
  action: 'launch' as const, definitionId, version: 1, requestId: randomUUID(), message: '处理图纸',
});
const advance = (runId: string, definitionId = 'flow') => ({ action: 'advance' as const, definitionId, runId });
const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
let root: string;
let facade: typeof import('@originos/core/modules/collaboration-runtime/facade');
let feature: typeof import('@originos/core/lib/features/agent-collaboration');
let reader: InstanceType<typeof facade.CollaborationExecutionStore>;
let desktop: Awaited<ReturnType<typeof start>>;
const cleanup: Array<() => Promise<void>> = [];

class TestWindow extends EventEmitter {
  readonly id = windows.push(this);
  destroyed = false;
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: rendererUrl, origin: new URL(rendererUrl).origin, detached: false },
    isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(), send: vi.fn(),
  });
  static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
  static getAllWindows() { return windows.filter(win => !win.destroyed); }
  event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit('closed'); }
  async loadURL(url: string) { this.webContents.mainFrame = { url, origin: new URL(url).origin, detached: false }; }
}

async function start(grant?: DesktopBatchOptions, currentViewer?: DesktopDeliverablesViewer) {
  handlers.clear();
  const { ElectronWindowManager } = await import('../../window-manager');
  const { CollaborationService } = await import('../collaboration-service');
  const manager = new ElectronWindowManager({ rendererUrl });
  const home = new TestWindow();
  manager.setMainWindow(home as unknown as BrowserWindow);
  const service = new CollaborationService(event => manager.isTaskBoardSender(event), { storage, grant, currentViewer });
  const invoke = handlers.get(channel) as Handler<StandaloneBatchResult>;
  const dispatch = (command: unknown, win = home) => invoke(win.event(), command);
  async function board() {
    await handlers.get(IPC.WINDOW_CREATE)!(home.event(), {
      id: randomUUID(), route: '/window', title: '任务看板',
      query: { windowType: 'supervisor-task-board', entryType: 'supervisor-task-board' },
    });
    return windows.at(-1)!;
  }
  return { home, board, service, invoke, dispatch };
}

async function install(count: number, limit: number, lost?: number, overrides: Partial<DesktopBatchOptions> = {}) {
  const tools = await controlledTools(root, count, lost);
  // Installation pins the function identity for both execution and subsequent file reads.
  const authorizeItem = vi.spyOn(tools.dependencies.standaloneItemHost, 'authorize');
  const { agentManager } = await import('@originos/core/lib/features/agent/server');
  vi.spyOn(agentManager, 'getAgent').mockImplementation(tools.getAgent);
  const launches = vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(tools.getOrCreateAgent);
  const capacity = new facade.StandaloneItemCapacity(limit);
  const onError = vi.fn();
  const signals: AbortSignal[] = [];
  const options: DesktopBatchOptions = { root, capabilities, capacity, onError,
    authorizeRun: () => true, isolatedItemTool: tools.isolatedItemTool, ...overrides, dependencies: tools.dependencies,
    onItemStarted: (_: unknown, shutdown: AbortSignal) => { signals.push(shutdown); } };
  const grant = await desktop.service.standaloneBatches.install(options);
  cleanup.push(async () => { tools.finishAll(); await grant.drain(); });
  return { ...tools, authorizeItem, launches, options, grant, signals, capacity, onError };
}

async function executionStore(dependencies?: DesktopBatchOptions['dependencies']) {
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const contracts = new SolutionExecutionContractStore(root);
  return new facade.CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, dependencies);
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-ipc-')));
  vi.stubEnv('DATA_ROOT', root);
  vi.doMock('electron', () => ({
    BrowserWindow: TestWindow, ipcMain: { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  }));
  feature = await import('@originos/core/lib/features/agent-collaboration');
  facade = await import('@originos/core/modules/collaboration-runtime/facade');

  reader = await executionStore();
  const agents = ['dispatcher', 'modeler', 'reporter'];
  for (const id of agents) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\n' + id);
  }
  for (const id of ['flow', 'ordinary', 'review']) {
    await feature.saveAgentCollaboration({
      id, name: '制图', goal: '建模', finalDeliverable: '图纸', status: 'draft',
      deliveries: agents.map((agentId, i) => ({
        id: agentId, title: agentId, artifactName: agentId, agentId, externalInputs: i ? [] : ['图纸'],
        dependsOn: i ? [agents[i - 1]!] : [], requiresHitl: false, artifactPath: 'output/' + agentId + '.json',
        criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
        ...(i === 1 && id !== 'ordinary' ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
        ...(i === 1 && id === 'review' ? { requiresHitl: true, approverName: '审核员' } : {}),
        notificationConnectorIds: [],
      })),
    }, root);
    await feature.publishAgentCollaboration(id, root, new Set(agents), capabilities);
  }
}, 30000);

beforeEach(async () => { desktop = await start(); });
afterEach(async () => {
  vi.stubEnv('DATA_ROOT', root);
  desktop.service.dispose();
  await Promise.all(cleanup.splice(0).map(release => release()));
  windows.length = 0;
  await rm(path.join(root, 'agent-collaborations', '.board-requests'), { force: true, recursive: true });
  await rm(path.join(root, '.collaboration-completions'), { force: true, recursive: true });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

describe('ACB.9 桌面主进程后台批次', () => {
  it('C5 未接通宿主时拒绝批量，普通发起和推进均交还原入口，只读定位不登记或补写', async () => {
    const { dispatch } = desktop;
    const request = launch();
    const ordinary = launch('ordinary');
    expect(await dispatch(request)).toEqual(disabled);
    expect(await dispatch(ordinary)).toEqual({ status: 'ordinary' });
    for (const item of [request, ordinary]) expect(await feature.readBoardRequestIndex(item.requestId, root)).toBeNull();
    for (const item of [request, ordinary]) {
      const { ledger } = await facade.launchStandaloneBoardRun(reader, item, root, undefined, capabilities);
      const file = path.join(feature.getAgentCollaborationRunDirectory(item.definitionId, ledger.runId, root), 'ledger.json');
      const before = await readFile(file);
      expect(await dispatch(advance(ledger.runId, item.definitionId))).toEqual(item === ordinary ? { status: 'ordinary' } : disabled);
      for (let i = 0; i < 3; i++) expect(await facade.findStandaloneBoardRun(reader, item.requestId, root)).toEqual(ledger);
      expect(await readFile(file)).toEqual(before);
    }
    expect(await dispatch(request)).toEqual({ status: 'uncertain' });
    expect(await dispatch({ ...ordinary, requestId: request.requestId })).toEqual({ status: 'rejected', code: 409 });
    const { grant, launches } = await install(2, 2, undefined, { authorizeRun: () => false });
    expect(await dispatch(ordinary)).toEqual({ status: 'ordinary' });
    expect(await dispatch(advance((await feature.readBoardRequestIndex(ordinary.requestId, root))!.runId, 'ordinary')))
      .toEqual({ status: 'ordinary' });
    await grant.drain();
    expect(launches).not.toHaveBeenCalled();
  });

  it('拒绝未知命令、越权字段、非主框架、导航与跨根授权，旧释放句柄不能关闭新宿主', async () => {
    const { home, service, dispatch, invoke } = desktop;
    const command = launch();
    const { grant, options, launches } = await install(2, 0);
    for (const value of [
      null, {}, { ...command, action: 'execute' }, { ...command, message: ' ' }, { ...command, requestId: 'bad' },
      { ...command, definitionId: '../flow' }, { ...command, userId: 'default' }, { ...command, capacity: 20 },
      { ...command, supportsForEach: true }, { ...advance('run'), sessionId: 'x' }, advance('../run'),
    ]) expect(await dispatch(value)).toEqual({ status: 'rejected', code: 400 });
    expect(await invoke(home.event(), command, {})).toEqual({ status: 'rejected', code: 400 });
    expect(await dispatch(command, new TestWindow())).toEqual(denied);
    expect(await invoke({ ...home.event(), senderFrame: { ...home.event().senderFrame } }, command)).toEqual(denied);
    const pending = dispatch(command);
    await home.loadURL(rendererUrl);
    expect(await pending).toEqual(denied);
    await expect(service.standaloneBatches.install(options)).rejects.toThrow();
    vi.stubEnv('DATA_ROOT', path.join(root, 'other'));
    grant.setLimit(4);
    vi.stubEnv('DATA_ROOT', root);
    expect(await dispatch(command)).toEqual(disabled);
    const foreign = { ...options.dependencies.standaloneBatchHost, userId: 'foreign' };
    await expect(service.standaloneBatches.install({
      ...options, dependencies: { ...options.dependencies, standaloneBatchHost: foreign },
    })).rejects.toThrow();
    await expect(service.standaloneBatches.install({ ...options, capabilities: undefined })).rejects.toThrow();
    const current = await service.standaloneBatches.install(options);
    grant.close();
    grant.setLimit(4);
    expect(options.capacity.available).toBe(0);
    current.setLimit(2);
    expect(options.capacity.available).toBe(2);
    expect(launches).not.toHaveBeenCalled();
    expect(await feature.readBoardRequestIndex(command.requestId, root)).toBeNull();
  });

  it('C5/C7 写账后关停只报告未决，冻结计划损坏时禁止恢复或转普通推进', async () => {
    const f = await install(3, 1);
    const request = launch();
    const create = facade.CollaborationExecutionStore.prototype.createStandaloneRunLedger;
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'createStandaloneRunLedger')
      .mockImplementationOnce(async function (this: typeof reader, ...args: Parameters<typeof create>) {
        const ledger = await create.apply(this, args);
        f.grant.close();
        return ledger;
      });
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    const prepared = await facade.findStandaloneBoardRun(reader, request.requestId, root);
    expect(prepared?.status).toBe('prepared');
    const runId = prepared!.runId;
    const file = path.join(feature.getAgentCollaborationRunDirectory('flow', runId, root), 'ledger.json');
    const original = await readFile(file);
    const invalid = JSON.parse(original.toString()) as { workItems: Array<{ execution?: unknown }> };
    delete invalid.workItems[1]!.execution;
    const changed = JSON.stringify(invalid);
    await writeFile(file, changed);
    await expect(desktop.service.standaloneBatches.install(f.options)).rejects.toThrow();
    expect(await desktop.dispatch(advance(runId))).toEqual({ status: 'rejected', code: 409 });
    expect(await desktop.dispatch(retryTask(prepared!))).toEqual(conflict);
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    expect(await readFile(file, 'utf8')).toBe(changed);
    expect(f.launches).not.toHaveBeenCalled();
    await writeFile(file, original);
    const next = await desktop.service.standaloneBatches.install(f.options);
    cleanup.push(next.drain);
    f.finishAll();
    // Without a recorded dispatcher, a new registration has no proof of the original launch identity.
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    expect(await desktop.dispatch(advance(runId))).toEqual(denied);
    await next.drain();
    expect(await readFile(file)).toEqual(original);
    expect(f.scans()).toBe(0);
    expect(await desktop.dispatch(launch())).toMatchObject({ status: 'accepted' });
    await next.drain();
    expect(f.starts).toEqual([1, 2, 3]);
    expect(f.scans()).toBe(1);
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('C1/C4/C5 关闭所有看板后继续从 2 扩至 4，先结束第 2 项补入第 5 项，重复命令仅执行一次', async () => {
    const { home, board, dispatch } = desktop;
    const win = await board();
    const f = await install(20, 2);
    const request = launch();
    const result = await dispatch(request, win);
    expect(result).toEqual({ status: 'accepted', definitionId: 'flow', runId: 'run-board-' + request.requestId, definitionVersion: 1 });
    if (result.status !== 'accepted') throw new Error('未受理');
    const command = advance(result.runId);
    await vi.waitFor(() => expect(f.active).toEqual(new Set([1, 2])));
    expect(await Promise.all([dispatch(command, win), dispatch(request), dispatch(command)])).toEqual([result, result, result]);
    expect(await dispatch({ ...request, message: '替换原请求' })).toEqual({ status: 'rejected', code: 409 });
    win.close();
    home.close();
    expect(await dispatch(command, win)).toEqual(denied);
    f.grant.setLimit(4);
    f.grant.setLimit(4);
    await vi.waitFor(() => expect(f.active).toEqual(new Set([1, 2, 3, 4])));
    f.finish(2);
    await vi.waitFor(() => expect(f.active).toEqual(new Set([1, 3, 4, 5])));
    for (let i = 3; i <= 20; i++) f.finish(i);
    await vi.waitFor(async () => {
      const current = await reader.inspectStandaloneRun('flow', result.runId);
      expect(rows(current).filter(row => row.status === 'submitted')).toHaveLength(19);
    }, { timeout: 10000 });
    expect(f.launches.mock.calls.some(([, agent]) => agent === 'reporter')).toBe(false);
    f.finish(1);
    await f.grant.drain();
    const done = await facade.findStandaloneBoardRun(reader, request.requestId, root);
    if (!done) throw new Error('未找到已受理的批次');
    expect(done.runId).toBe(result.runId);
    expect(done.status).toBe('completed');
    expect(done.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'completed']);
    expect(done.workItems.every(item => item.machineReceipt?.status === 'accepted')).toBe(true);
    expect(done.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    expect(done.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(rows(done).every(row => row.status === 'submitted' && row.workerAttempts?.length === 1)).toBe(true);
    const summary = done.workItems[2]!;
    expect(summary.workerAttempts).toHaveLength(1);
    expect(summary.workerAttempts![0]!.confirmedAt).toBeTruthy();
    expect(summary.workerReceipt?.sessionId).toBe(summary.workerAttempts![0]!.expectedSessionId);
    const run = feature.getAgentCollaborationRunDirectory('flow', done.runId, root);
    const report = JSON.parse(await readFile(path.join(run, 'artifacts', summary.artifactPath!), 'utf8')) as {
      items: Array<{ itemId: string; evidenceHash: string }>;
    };
    expect(report.items.map(item => [item.itemId, item.evidenceHash])).toEqual(rows(done).map(row =>
      [row.itemId, row.workerAttempts![0]!.submission!.receipt.evidenceHash]));
    const projection = await facade.readSupervisorTaskBoard(root, undefined, command);
    expect(projection.standaloneRuns![0]!.tasks.filter(task => task.acceptance)).toHaveLength(0);
    const reopened = await restart(f.options);
    const store = await executionStore(f.dependencies);
    const { itemId, workItemId, workerAttempts } = rows(done)[1]!;
    const { attemptId, submission } = workerAttempts![0]!;
    const exported = await store.readStandaloneItemFile({
      definitionId: 'flow', runId: done.runId, itemId, workItemId, attemptId,
    }, submission!.receipt.outputs[0]!.ref, async data => Buffer.concat(await Array.fromAsync(data)));
    expect(exported.toString()).toBe('2');
    expect(await desktop.dispatch(command, await desktop.board())).toEqual(result);
    await reopened.drain();
    expect(await reader.inspectStandaloneRun('flow', done.runId)).toEqual(done);
    expect(f.scans()).toBe(1);
    expect(f.starts).toHaveLength(20);
    expect(new Set(f.starts).size).toBe(20);
    expect(f.peak()).toBe(4);
    expect(f.launches.mock.calls.map(([, agent]) => agent)).toEqual([
      'dispatcher', ...Array<string>(20).fill('modeler'), 'reporter',
    ]);
    expect(f.launches.mock.calls.at(-1)![0]).toBe(summary.workerReceipt?.sessionId);
    expect(f.launches.mock.calls.every(([, , config]) => config?.isWindowBound === false)).toBe(true);
    expect(f.onError).not.toHaveBeenCalled();
  }, 30000);

  it('C5/C6 确认退出即停新认领，未授权重开只读，受信恢复只补待执行项，失联项仍占位', async () => {
    const { createAssistantExitHandler } = await import('../assistant-window-close');
    const f = await install(5, 2, 1);
    const request = launch();
    const result = await desktop.dispatch(request);
    if (result.status !== 'accepted') throw new Error('未受理');
    await vi.waitFor(() => expect(f.active.size).toBe(2));
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const exit = createAssistantExitHandler(confirm, async () => desktop.service.dispose(), vi.fn());
    expect(await exit.requestExit()).toBe(false);
    expect(f.signals.every(signal => !signal.aborted)).toBe(true);
    expect(await Promise.all([exit.requestExit(), exit.requestExit()])).toEqual([true, true]);
    expect(handlers.has(channel)).toBe(false);
    expect(f.signals).toHaveLength(2);
    expect(f.signals.every(signal => signal.aborted)).toBe(true);
    f.finishAll();
    await f.grant.drain();
    expect(f.starts).toHaveLength(2);
    expect(f.capacity.available).toBe(1);
    const paused = await reader.inspectStandaloneRun('flow', result.runId);
    expect(rows(paused).map(row => row.status)).toEqual(['unknown', 'submitted', 'pending', 'pending', 'pending']);
    desktop = await start();
    const file = path.join(feature.getAgentCollaborationRunDirectory('flow', result.runId, root), 'ledger.json');
    const before = await readFile(file);
    expect(await facade.findStandaloneBoardRun(reader, request.requestId, root)).toEqual(paused);
    expect(await readFile(file)).toEqual(before);
    expect(f.starts).toHaveLength(2);
    const reopened = await desktop.service.standaloneBatches.install(f.options);
    cleanup.push(reopened.drain);
    reopened.setLimit(4);
    await reopened.drain();
    const done = await reader.inspectStandaloneRun('flow', result.runId);
    expect(rows(done).map(row => row.status)).toEqual(['unknown', 'submitted', 'submitted', 'submitted', 'submitted']);
    expect(rows(done).every(row => row.workerAttempts?.length === 1)).toBe(true);
    expect(f.starts).toHaveLength(5);
    expect(f.scans()).toBe(1);
    expect(f.capacity.available).toBe(3);
    expect(f.onError).not.toHaveBeenCalled();
  }, 30000);
});

async function saveDraft(id: string, source = 'flow') {
  const original = await feature.getPublishedAgentCollaboration(source, 1, root);
  if (!original) throw new Error('缺少测试定义');
  return feature.saveAgentCollaboration({ ...original, id, status: 'draft' }, root);
}

async function availability(supported: boolean) {
  expect(await desktop.dispatch({ action: 'capabilities' })).toEqual({ status: 'capabilities', supportsForEach: supported });
  const reply = await desktop.dispatch({ action: 'launchable' });
  if (reply.status !== 'launchable') throw new Error('未返回可发起版本');
  const ids = reply.data.map(item => item.id);
  expect(ids).toContain('ordinary');
  expect(ids.includes('flow')).toBe(supported);
  return reply.data;
}

it('ACB.11-C7 / ACB.7-C6 主进程验证调用方、隔离、恢复、撤权和数据根，关闭时保留普通协作', async () => {
  const { dispatch, service, home, invoke } = desktop;
  const id = 'secure';
  const publish = { action: 'publish', id };
  const query = { action: 'capabilities' };
  const unsupported = { status: 'invalid', issues: [{ path: 'deliveries[1].execution.mode', message: expect.any(String) }] };
  await saveDraft(id);
  await availability(false);
  expect(await dispatch(publish)).toEqual(unsupported);
  for (const command of [query, publish, { action: 'launchable' }]) {
    expect(await dispatch({ ...command, supportsForEach: true })).toEqual({ status: 'rejected', code: 400 });
    expect(await dispatch({ ...command, capabilities, root })).toEqual({ status: 'rejected', code: 400 });
    expect(await dispatch(command, new TestWindow())).toEqual(denied);
    expect(await invoke({ ...home.event(), senderFrame: { ...home.event().senderFrame } }, command)).toEqual(denied);
  }
  await saveDraft('single', 'ordinary');
  expect(await dispatch({ action: 'publish', id: 'single' })).toMatchObject({ status: 'published', data: { id: 'single' } });
  expect(await dispatch(launch('single'))).toEqual({ status: 'ordinary' });
  let authorized = true;
  const f = await install(1, 1, undefined, { authorizeRun: () => authorized });
  await availability(true);
  authorized = false;
  await availability(false);
  expect(await dispatch(publish)).toEqual(unsupported);
  expect(await dispatch(launch())).toEqual(denied);
  authorized = true;
  const safety = vi.spyOn(storage, 'isAsyncEncryptionAvailable').mockResolvedValue(false);
  await availability(false);
  expect(await dispatch(launch())).toEqual(disabled);
  expect(await dispatch(publish)).toEqual(unsupported);
  safety.mockResolvedValue(true);
  const switched = dispatch(publish);
  vi.stubEnv('DATA_ROOT', path.join(root, 'other'));
  expect(await switched).toEqual(denied);
  vi.stubEnv('DATA_ROOT', root);
  const pending = dispatch(publish);
  await home.loadURL(rendererUrl);
  expect(await pending).toEqual(denied);
  f.grant.close();
  await availability(false);
  expect(await dispatch(publish)).toEqual(unsupported);
  for (const isolatedItemTool of [undefined, () => undefined]) {
    await expect(service.standaloneBatches.install({ ...f.options, isolatedItemTool })).rejects.toThrow();
  }
  safety.mockResolvedValue(false);
  await expect(service.standaloneBatches.install(f.options)).rejects.toThrow('安全存储');
  await availability(false);
  expect(await feature.getPublishedAgentCollaboration(id, 1, root)).toBeNull();
  expect(f.launches).not.toHaveBeenCalled();
});

async function submitRequest(definitionId = 'flow') {
  const result = await desktop.dispatch(launch(definitionId));
  if (result.status !== 'accepted') throw new Error('批次未受理');
  return {
    result,
    read: () => reader.inspectStandaloneRun(result.definitionId, result.runId),
    disk: () => readFile(path.join(feature.getAgentCollaborationRunDirectory(definitionId, result.runId, root), 'ledger.json')),
  };
}

function retryTask(ledger: StandaloneRunLedger, index = 2) {
  const item = ledger.workItems[index]!;
  return { action: 'retryTask', definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: item.id,
    operationId: randomUUID(), expectedRunRevision: ledger.revision, expectedWorkItemRevision: item.revision,
  } satisfies StandaloneBatchCommand;
}

function cancel(ledger: StandaloneRunLedger) {
  return { action: 'cancel', definitionId: ledger.scope.definitionId, runId: ledger.runId,
    operationId: randomUUID(), expectedRunRevision: ledger.revision };
}

function reconcile(ledger: StandaloneRunLedger, index = 0) {
  const row = rows(ledger)[index]!;
  return { action: 'reconcile', definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: row.workItemId,
    itemId: row.itemId, attemptId: row.workerAttempts!.at(-1)!.attemptId,
    operationId: randomUUID(), expectedItemRevision: row.revision };
}

async function restart(options: DesktopBatchOptions) {
  desktop.service.dispose();
  desktop = await start(options);
  const grant = await desktop.service.batchStartup!;
  cleanup.push(grant.drain);
  return grant;
}

describe('ACB.11 桌面单项补料、重试与历史', () => {
  const reference = 'authorized-dimensions';
  const note = '厚度为三毫米';
  const extra = Buffer.from('thickness=3');
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const history = (ledger: StandaloneRunLedger, index = 0) => {
    const { definitionId, runId, workItemId, itemId } = reconcile(ledger, index);
    return { definitionId, runId, workItemId, itemId, action: 'itemHistory' } satisfies StandaloneBatchCommand;
  };
  async function waiting(count: 1 | 20 = 1) {
    const f = await install(count, 4);
    const index = count === 1 ? 0 : 2;
    f.nextIssue.set(index + 1, 'needs_input');
    if (count > 1) {
      f.nextIssue.set(7, 'failed');
      await saveDraft('joint');
      await availability(true);
      expect(await desktop.dispatch({ action: 'publish', id: 'joint' })).toMatchObject({
        status: 'published', data: { id: 'joint', status: 'published', version: 1 },
      });
      expect(await availability(true)).toContainEqual(expect.objectContaining({ id: 'joint', version: 1 }));
    }
    const run = await submitRequest(count > 1 ? 'joint' : 'flow');
    if (count > 1) await vi.waitFor(() => expect(f.active.size).toBe(4));
    f.finishAll();
    await f.grant.drain();
    const before = await run.read();
    const row = rows(before)[index]!;
    expect(row.status).toBe('needs_input');
    const supply = { ...reconcile(before, index), action: 'supplementItem', reference, note } satisfies StandaloneBatchCommand;
    const { definitionId, runId, workItemId, itemId } = supply;
    const scope: StandaloneSupplementScope = { definitionId, runId, workItemId, itemId, userId: 'default', reference,
      manifestDigest: before.workItems[1]!.batch!.manifestDigest, inputRef: row.inputRef, digest: row.digest };
    const file = { scope, inputRoot: f.inputRoot, relativePath: 'dimensions.txt', inputBytes: extra.length, digest: sha(extra) };
    await writeFile(path.join(f.inputRoot, file.relativePath), extra);
    const authorizeSupplement = vi.fn(async (request: StandaloneSupplementScope, signal: AbortSignal) =>
      !signal.aborted && request.reference === reference ? file : null);
    const options = { ...f.options, capacity: new facade.StandaloneItemCapacity(4), dependencies: {
      ...f.dependencies, standaloneItemHost: { ...f.dependencies.standaloneItemHost, authorizeSupplement },
    } };
    return { f, run, before, supply, file, authorizeSupplement, options };
  }

  it('C1/C2/C7 三节点发布发起，重建宿主后同号补料与双窗口重试各一次，原十八项不变、一次汇总、零审批', async () => {
    const { f, run, before, supply, options, authorizeSupplement, file } = await waiting(20);
    const grant = await restart(options);
    await grant.drain();
    expect(await run.read()).toEqual(before);
    const retry = { ...reconcile(before, 6), action: 'retryItem' } satisfies StandaloneBatchCommand;
    const { dispatch } = desktop;
    const win = await desktop.board();
    const prior = rows(before);
    expect(prior.filter(row => row.status === 'submitted')).toHaveLength(18);
    const safety = vi.spyOn(storage, 'isAsyncEncryptionAvailable').mockResolvedValue(false);
    expect(await dispatch(supply)).toEqual(disabled);
    expect(await dispatch(retry, win)).toEqual(disabled);
    expect(await run.read()).toEqual(before);
    expect(await dispatch(history(before, 2))).toMatchObject({
      status: 'available', resumeAction: 'supplementItem', attempts: [{ reason: '缺少尺寸' }],
    });
    expect(await dispatch(history(before, 6), win)).toMatchObject({ status: 'available', resumeAction: 'retryItem' });
    safety.mockRestore();
    const receipts = await Promise.all([dispatch(supply, win), dispatch(supply)]);
    const { definitionId, runId, workItemId, itemId } = supply;
    const queued = { definitionId, runId, workItemId, itemId, status: 'queued',
      revision: before.revision + 1, itemRevision: supply.expectedItemRevision + 1 };
    expect(receipts).toEqual([queued, queued]);
    await grant.drain();
    const supplied = rows(await run.read());
    expect(supplied.filter(row => row.status === 'submitted')).toHaveLength(19);
    expect(supplied.filter((_, i) => i !== 2)).toEqual(prior.filter((_, i) => i !== 2));
    expect(authorizeSupplement.mock.calls.length).toBeGreaterThan(1);
    for (const [scope] of authorizeSupplement.mock.calls) expect(scope).toEqual(file.scope);
    expect(supplied[2]!.workerAttempts![1]!.submission?.receipt).toMatchObject({
      source: { itemId, workItemId, digest: prior[2]!.digest, inputRef: prior[2]!.inputRef,
        supplement: { reference, note, digest: file.digest } },
      outputs: [{ digest: sha(Buffer.concat([Buffer.from('3'), extra])) }],
    });
    expect(await dispatch({ ...supply, note: '另一份说明' })).toEqual(conflict);
    const other = { ...retry, operationId: randomUUID() };
    const results = await Promise.all([dispatch(retry), dispatch(other, win)]);
    expect(results).toContainEqual(conflict);
    const winner = results.findIndex(result => result.status === 'queued');
    expect(winner).toBeGreaterThanOrEqual(0);
    await grant.drain();
    const done = await run.read();
    const saved = await run.disk();
    expect(done.status).toBe('completed');
    expect(rows(done).filter((_, i) => i !== 6)).toEqual(supplied.filter((_, i) => i !== 6));
    for (const index of [2, 6]) {
      const attempts = rows(done)[index]!.workerAttempts!;
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toEqual(prior[index]!.workerAttempts![0]);
      const result = await dispatch(history(done, index));
      expect(result).toMatchObject({ status: 'available', itemStatus: 'submitted', attempts: [
        { attemptId: attempts[0]!.attemptId, resumedBy: index === 2 ? 'supplementItem' : 'retryItem' },
        { attemptId: attempts[1]!.attemptId, status: 'submitted', confirmed: true },
      ] });
      expect(JSON.stringify(result)).not.toMatch(/acb-|sessionId|inputRoot|dimensions|厚度|thickness|\.dwg|\.txt/i);
    }
    expect(await dispatch(winner === 0 ? retry : other)).toEqual(results[winner]);
    expect(await dispatch(supply)).toEqual(queued);
    expect(await dispatch({ ...retry, operationId: randomUUID() })).toEqual(conflict);
    expect(await dispatch({ ...reconcile(done, 6), action: 'retryItem' })).toEqual(conflict);
    await grant.drain();
    expect(await run.disk()).toEqual(saved);
    expect(f.starts).toHaveLength(22);
    expect(f.starts.slice(20)).toEqual([3, 7]);
    expect(f.launches.mock.calls.filter(([, agent]) => agent === 'reporter')).toHaveLength(1);
    expect(done.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'completed']);
    expect(done.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    expect(done.operations.filter(op => op.kind === 'decision')).toHaveLength(0);
    const board = await facade.readSupervisorTaskBoard(root, undefined, { definitionId, runId });
    expect(board.standaloneRuns![0]!.tasks.filter(task => task.acceptance)).toHaveLength(0);
    const store = await executionStore(options.dependencies);
    for (const row of rows(done)) {
      const { attemptId, submission } = row.workerAttempts!.at(-1)!;
      const bytes = await store.readStandaloneItemFile({
        definitionId, runId, itemId: row.itemId, workItemId, attemptId,
      }, submission!.receipt.outputs[0]!.ref, async data => Buffer.concat(await Array.fromAsync(data)));
      expect(bytes.toString()).toBe(row.inputRef + (row.ordinal === 3 ? extra.toString() : ''));
    }
    expect(new Set(rows(done).flatMap(row => row.workerAttempts!.map(a => a.expectedSessionId))).size).toBe(22);
    expect(f.peak()).toBe(4);
    expect(f.scans()).toBe(1);
    expect(f.onError).not.toHaveBeenCalled();
  }, 30000);

  it('C5 拒绝伪造参数、越权窗口、错误运行和旧尝试，未登记执行宿主时仅可读历史', async () => {
    const { f, run, before, supply, options, authorizeSupplement } = await waiting();
    const query = history(before);
    const saved = await run.disk();
    const resume = vi.spyOn(facade.StandaloneBoardHost.prototype, 'resumeItem');
    const invalid = { status: 'rejected', code: 400 };
    for (const extra of [
      { userId: 'default' }, { root }, { sessionId: 'private' }, { access: {} }, { grant: {} }, { receipt: {} },
      { inputRef: 'new' }, { digest: 'a'.repeat(64) }, { inputRoot: root }, { ownerId: 'host' }, { claimOperationId: 'old' },
    ]) {
      expect(await desktop.dispatch({ ...supply, ...extra })).toEqual(invalid);
      expect(await desktop.dispatch({ ...query, ...extra })).toEqual(invalid);
    }
    for (const command of [
      { ...query, attemptId: 'old' }, { ...query, itemId: '../bad' }, { ...supply, reference: '../bad' },
      { ...supply, note: '/private/file' }, { ...supply, expectedItemRevision: -1 }, { ...supply, operationId: '' },
      { ...supply, action: 'retryItem' }, { ...supply, reference: undefined, note: ' ' },
    ]) expect(await desktop.dispatch(command)).toEqual(invalid);
    const { invoke, home } = desktop;
    expect(await invoke(home.event(), supply, {})).toEqual(invalid);
    for (const command of [supply, query]) {
      expect(await desktop.dispatch(command, new TestWindow())).toEqual(denied);
      expect(await invoke({ ...home.event(), senderFrame: { ...home.event().senderFrame } }, command)).toEqual(denied);
      const win = await desktop.board();
      const pending = desktop.dispatch(command, win);
      await win.loadURL(rendererUrl);
      expect(await pending).toEqual(denied);
    }
    expect(await desktop.dispatch({ ...supply, workItemId: before.workItems[0]!.id })).toEqual(denied);
    expect(await desktop.dispatch({ ...supply, attemptId: 'old' })).toEqual(conflict);
    expect(await desktop.dispatch({ ...query, workItemId: 'other' })).toEqual({ status: 'unavailable' });
    const { ledger } = await facade.launchStandaloneBoardRun(reader, launch('ordinary'), root);
    const ordinary = advance(ledger.runId, 'ordinary');
    expect(await desktop.dispatch(ordinary)).toEqual({ status: 'ordinary' });
    expect(await desktop.dispatch({ ...supply, definitionId: 'ordinary', runId: ledger.runId })).toEqual(denied);
    expect(await desktop.dispatch({ ...query, definitionId: 'ordinary', runId: ledger.runId })).toEqual({ status: 'unavailable' });
    const reading = desktop.dispatch(query);
    vi.stubEnv('DATA_ROOT', path.join(root, 'other'));
    expect(await reading).toEqual(denied);
    vi.stubEnv('DATA_ROOT', root);
    expect(await desktop.dispatch(query)).toMatchObject({ status: 'available' });
    const switched = desktop.dispatch(supply);
    vi.stubEnv('DATA_ROOT', path.join(root, 'other'));
    expect(await switched).toEqual(denied);
    vi.stubEnv('DATA_ROOT', root);
    expect(await desktop.dispatch(supply)).toEqual(disabled);
    expect(await desktop.dispatch(query)).toMatchObject({ status: 'available', itemStatus: 'needs_input' });
    await restart({ ...options, authorizeRun: target => target.runId !== supply.runId });
    expect(await desktop.dispatch(supply)).toEqual(denied);
    expect(await desktop.dispatch(query)).toEqual(denied);
    expect(authorizeSupplement).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(await run.disk()).toEqual(saved);
    expect(f.starts).toEqual([1]);
  });

  it('C1/C5 等待名额时附件撤权恢复原问题，取消后即使重新授权也不能再补料', async () => {
    const { f, run, before, supply, options, authorizeSupplement, file } = await waiting();
    options.capacity.setLimit(0);
    const grant = await restart(options);
    expect(await desktop.dispatch(supply)).toMatchObject({ status: 'queued' });
    await grant.drain();
    authorizeSupplement.mockResolvedValue(null);
    grant.setLimit(1);
    await grant.drain();
    const restored = await run.read();
    const revision = rows(before)[0]!.revision + 2;
    expect(rows(restored)).toEqual([{ ...rows(before)[0], revision }]);
    expect(restored.operations.at(-1)!.kind).toBe('item-resume-revoked');
    expect(await desktop.dispatch(cancel(restored))).toEqual(run.result);
    const saved = await run.disk();
    authorizeSupplement.mockResolvedValue(file);
    expect(await desktop.dispatch({ ...supply, expectedItemRevision: revision, operationId: randomUUID() })).toEqual(conflict);
    await grant.drain();
    expect(await run.disk()).toEqual(saved);
    expect(f.starts).toEqual([1]);
  });

  it('C2 首次尝试的迟到成功不能覆盖重试结果，旧版本和旧尝试均不得排队', async () => {
    const f = await install(1, 1);
    const submit = facade.CollaborationExecutionStore.prototype.submitStandaloneItemResult;
    let late: (() => Promise<StandaloneRunLedger>) | undefined;
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'submitStandaloneItemResult')
      .mockImplementationOnce(async function (this: typeof reader, claim, result) {
        late = () => submit.call(this, claim, result);
        return this.recordStandaloneItemIssue(claim, { status: 'failed', stopped: true, reason: '导入失败' });
      });
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const first = await run.read();
    const retry = { ...reconcile(first), action: 'retryItem' };
    f.nextIssue.set(1, 'failed');
    expect(await desktop.dispatch(retry)).toMatchObject({ status: 'queued' });
    await f.grant.drain();
    const second = await run.read();
    const current = { ...reconcile(second), action: 'retryItem' };
    expect(await desktop.dispatch({ ...current, attemptId: retry.attemptId })).toEqual(conflict);
    expect(await desktop.dispatch({ ...current, expectedItemRevision: retry.expectedItemRevision })).toEqual(conflict);
    expect(await desktop.dispatch(current)).toMatchObject({ status: 'queued' });
    await f.grant.drain();
    const saved = await run.disk();
    await expect(late!()).rejects.toThrow();
    expect(await run.disk()).toEqual(saved);
    expect(await desktop.dispatch(history(first))).toMatchObject({
      itemStatus: 'submitted', attempts: [{ status: 'failed' }, { status: 'failed' }, { status: 'submitted' }],
    });
    expect(f.starts).toEqual([1, 1, 1]);
  });

  it('C5 执行中和状态未知时禁止重试，只有受信核对确认退出后才可重新排队', async () => {
    const f = await install(1, 1, 1);
    const run = await submitRequest();
    await vi.waitFor(() => expect(f.active.size).toBe(1));
    expect(await desktop.dispatch({ ...reconcile(await run.read()), action: 'retryItem' })).toEqual(conflict);
    f.finishAll();
    await f.grant.drain();
    let exited = false;
    const grant = await restart({ ...f.options, dependencies: { ...f.dependencies,
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) => exited
        ? { attempt, ownerId, state: 'exited', proofDigest: 'a'.repeat(64) }
        : { attempt, ownerId, state: 'unknown' },
    } });
    await grant.drain();
    const unknown = await run.read();
    const saved = await run.disk();
    const retry = { ...reconcile(unknown), action: 'retryItem' };
    const result = await desktop.dispatch(history(unknown));
    expect(result).toMatchObject({ status: 'available', itemStatus: 'unknown' });
    expect(result).not.toHaveProperty('resumeAction');
    expect(await desktop.dispatch(retry)).toEqual(conflict);
    expect(await run.disk()).toEqual(saved);
    expect(f.capacity.available).toBe(0);
    exited = true;
    expect(await desktop.dispatch(reconcile(unknown))).toEqual(run.result);
    await grant.drain();
    expect(await desktop.dispatch(history(unknown))).toMatchObject({ itemStatus: 'failed', resumeAction: 'retryItem' });
    expect(await desktop.dispatch(retry)).toEqual(conflict);
    grant.setLimit(0);
    expect(await desktop.dispatch({ ...reconcile(await run.read()), action: 'retryItem' })).toMatchObject({ status: 'queued' });
    await grant.drain();
    expect(f.starts).toEqual([1]);
  });

  it('C1/C5 资料缺授权、原图变更、授权绑定不符或授权期间撤权均不得入账', async () => {
    const { f, run, supply, options, authorizeSupplement, file } = await waiting();
    const saved = await run.disk();
    expect(await desktop.dispatch(supply)).toEqual(denied);
    let allowed = true;
    const grant = await restart({ ...options, authorizeRun: () => allowed });
    await grant.drain();
    expect(await desktop.dispatch({ ...supply, expectedItemRevision: 0 })).toEqual(conflict);
    expect(await desktop.dispatch({ ...supply, reference: 'unauthorized' })).toEqual(denied);
    expect(await desktop.dispatch({ ...supply, reference: file.scope.inputRef })).toEqual(denied);
    authorizeSupplement.mockResolvedValueOnce({ ...file, scope: { ...file.scope, digest: 'a'.repeat(64) } });
    expect(await desktop.dispatch(supply)).toEqual(denied);
    const original = path.join(f.inputRoot, '1.dwg');
    await writeFile(original, '2');
    expect(await desktop.dispatch(supply)).toEqual(denied);
    await writeFile(original, '1');
    authorizeSupplement.mockResolvedValueOnce(file).mockImplementationOnce(async () => {
      allowed = false;
      return file;
    });
    expect(await desktop.dispatch(supply)).toEqual(denied);
    allowed = true;
    authorizeSupplement.mockImplementationOnce(async () => {
      grant.close();
      return file;
    });
    expect(await desktop.dispatch(supply)).toEqual(denied);
    expect(authorizeSupplement.mock.calls.at(-1)![1].aborted).toBe(true);
    expect(await desktop.dispatch(supply)).toEqual(disabled);
    expect(await run.disk()).toEqual(saved);
    expect(f.starts).toEqual([1]);
  });

  it('C5 单项已受理后关窗只返回未决，历史读取不触发再次派发，取消后不能重试', async () => {
    const { f, run, before } = await waiting();
    const win = await desktop.board();
    const retry = { ...reconcile(before), action: 'retryItem' };
    expect(await desktop.dispatch(retry)).toEqual(conflict);
    f.grant.setLimit(0);
    const resume = facade.StandaloneBoardHost.prototype.resumeItem;
    const calls = vi.spyOn(facade.StandaloneBoardHost.prototype, 'resumeItem').mockImplementationOnce(async function (
      this: InstanceType<typeof facade.StandaloneBoardHost>, access, request,
    ) {
      const receipt = await resume.call(this, access, request);
      win.close();
      return receipt;
    });
    const command = { ...reconcile(before), action: 'supplementItem', note };
    expect(await desktop.dispatch(command, win)).toEqual({ status: 'uncertain' });
    await f.grant.drain();
    const queued = await run.read();
    const saved = await run.disk();
    for (let i = 0; i < 2; i++) {
      expect(await desktop.dispatch(history(before))).toMatchObject({ status: 'available', itemStatus: 'pending' });
    }
    expect(calls).toHaveBeenCalledOnce();
    expect(calls).toHaveBeenCalledWith({ userId: 'default', definitionId: 'flow', runId: before.runId }, command);
    expect(await run.disk()).toEqual(saved);
    expect(await desktop.dispatch(cancel(queued))).toEqual(run.result);
    expect(await desktop.dispatch({ ...retry, expectedItemRevision: rows(queued)[0]!.revision })).toEqual(conflict);
    expect(await desktop.dispatch(history(before))).toMatchObject({ stopped: true });
    f.grant.setLimit(1);
    await f.grant.drain();
    expect(f.starts).toEqual([1]);
  });
});

describe('ACB.10 桌面正式汇总', () => {
  async function failedSummary(overrides?: Partial<DesktopBatchOptions>) {
    const f = await install(2, 2, undefined, overrides);
    f.omitNextReport();
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const failed = await run.read();
    expect(failed.workItems[2]).toMatchObject({ status: 'revision', machineReceipt: { status: 'rework' } });
    return { f, run, failed, command: retryTask(failed) };
  }

  it('分发失败通过同一条任务命令重试一次，不需要集合交接凭证', async () => {
    const f = await install(1, 1);
    f.launches.mockRejectedValueOnce(new Error('助手暂时无法启动'));
    const run = await submitRequest();
    await f.grant.drain();
    const failed = await run.read();
    expect(failed.workItems[0]!.status).toBe('revision');
    const command = retryTask(failed, 0);
    expect(await desktop.dispatch(command)).toEqual(run.result);
    expect(await desktop.dispatch(command)).toEqual(run.result);
    const done = await run.read();
    expect(done.workItems[0]!.status).toBe('completed');
    expect(done.workItems[0]!.workerAttempts).toHaveLength(2);
    expect(f.scans()).toBe(1);
    expect(f.starts).toEqual([]);
  });

  it('C7 重启、查看、推进都不重跑，两个窗口重试及原操作重放只增加一次汇总', async () => {
    const { f, run, failed, command } = await failedSummary();
    const grant = await restart(f.options);
    const win = await desktop.board();
    expect(await desktop.dispatch(advance(command.runId))).toEqual(run.result);
    await grant.drain();
    expect(await run.read()).toEqual(failed);
    const { dispatch } = desktop;
    for (const invalid of [
      retryTask(failed, 0), retryTask(failed, 1), { ...command, workItemId: 'other:reporter' },
      { ...command, definitionId: 'ordinary' }, { ...command, expectedRunRevision: failed.revision - 1 },
      { ...command, expectedWorkItemRevision: command.expectedWorkItemRevision - 1 },
      { ...command, operationId: failed.workItems[2]!.claimOperationId },
    ]) expect(await dispatch(invalid)).toEqual(conflict);
    expect(await run.read()).toEqual(failed);
    expect(await Promise.all([dispatch(command), dispatch(command, win)])).toEqual([run.result, run.result]);
    await grant.drain();
    const done = await run.read();
    expect(done.status).toBe('completed');
    expect(done.workItems.slice(0, 2)).toEqual(failed.workItems.slice(0, 2));
    expect(done.workItems[2]!.workerAttempts).toHaveLength(2);
    expect(done.operations.filter(op => op.operationId === command.operationId)).toMatchObject([
      { kind: 'claim', workItemId: command.workItemId },
    ]);
    const saved = await run.disk();
    expect(await dispatch(command)).toEqual(run.result);
    expect(await dispatch({ ...command, expectedRunRevision: done.revision })).toEqual(conflict);
    expect(await dispatch({ ...command, expectedWorkItemRevision: done.workItems[2]!.revision })).toEqual(conflict);
    expect(await dispatch(retryTask(done))).toEqual(conflict);
    expect(await run.disk()).toEqual(saved);
    expect(f.launches.mock.calls.map(([, agent]) => agent)).toEqual([
      'dispatcher', 'modeler', 'modeler', 'reporter', 'reporter',
    ]);
    expect(f.scans()).toBe(1);
    expect(f.starts).toHaveLength(2);
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('C7 伪造字段、非看板、导航、撤权或宿主缺失均不得执行或回退，提交后关窗只报告未决', async () => {
    let allowed = true;
    const { f, run, command } = await failedSummary({ authorizeRun: () => allowed });
    const saved = await run.disk();
    const { dispatch, invoke, home } = desktop;
    const retry = facade.StandaloneBoardHost.prototype.retryTask;
    const calls = vi.spyOn(facade.StandaloneBoardHost.prototype, 'retryTask');
    for (const invalid of [
      { ...command, action: 'retry' }, { ...command, operationId: '../bad' }, { ...command, expectedRunRevision: -1 },
      { ...command, expectedWorkItemRevision: 0.5 }, { ...command, expectedWorkItemRevision: undefined },
      { ...command, itemId: 'item' }, { ...command, decision: 'approve' }, { ...command, userId: 'default' },
      { ...command, claimOperationId: 'old' }, { ...command, receipt: {} },
    ]) expect(await dispatch(invalid)).toEqual({ status: 'rejected', code: 400 });
    expect(await dispatch(command, new TestWindow())).toEqual(denied);
    expect(await invoke({ ...home.event(), senderFrame: { ...home.event().senderFrame } }, command)).toEqual(denied);
    const navigating = await desktop.board();
    const pending = dispatch(command, navigating);
    await navigating.loadURL(rendererUrl);
    expect(await pending).toEqual(denied);
    allowed = false;
    expect(await dispatch(command)).toEqual(denied);
    f.grant.close();
    expect(await dispatch(command)).toEqual(disabled);
    expect(calls).not.toHaveBeenCalled();
    expect(await run.disk()).toEqual(saved);
    allowed = true;
    const grant = await restart(f.options);
    await grant.drain();
    const win = await desktop.board();
    calls.mockImplementationOnce(async function (this: InstanceType<typeof facade.StandaloneBoardHost>, request) {
      const ledger = await retry.call(this, request);
      win.close();
      return ledger;
    });
    expect(await desktop.dispatch(command, win)).toEqual({ status: 'uncertain' });
    expect(calls).toHaveBeenCalledOnce();
    const done = await run.read();
    expect(done.status).toBe('completed');
    expect(done.workItems[2]!.workerAttempts).toHaveLength(2);
    expect(f.starts).toHaveLength(2);
  });

  it('C7 取消先于重试认领落账时不能误报受理或补发汇总', async () => {
    const { f, run, command, failed } = await failedSummary();
    const proto = facade.CollaborationExecutionStore.prototype;
    const inspect = proto.inspectStandaloneRunForExecution;
    vi.spyOn(proto, 'inspectStandaloneRunForExecution').mockImplementationOnce(async function (
      this: typeof reader, ...args: Parameters<typeof inspect>
    ) {
      const snapshot = await inspect.apply(this, args);
      await desktop.dispatch(cancel(snapshot.ledger));
      return snapshot;
    });
    expect(await desktop.dispatch(command)).toEqual({ status: 'uncertain' });
    const stopped = await run.read();
    expect(stopped.stopRequestedAt).toBeTruthy();
    expect(stopped.workItems).toEqual(failed.workItems);
    expect(await desktop.dispatch(command)).toEqual(conflict);
    expect(f.launches.mock.calls.filter(([, agent]) => agent === 'reporter')).toHaveLength(1);
  });

  it.each(['board', 'prepared'])('C7 仅核验通过的普通运行 %s 允许原入口重试，过期版本、错误定位和旧操作号不能回退', async source => {
    const definitionId = 'ordinary';
    const prepared = source === 'board'
      ? (await facade.launchStandaloneBoardRun(reader, launch(definitionId), root)).ledger
      : await reader.createStandaloneRunLedger(definitionId, (await feature.prepareAgentCollaborationRun(definitionId, 1, root)).runId);
    const { runId } = prepared;
    const target = { definitionId, runId, workItemId: prepared.workItems[0]!.id };
    const claim = await reader.claimStandaloneWorkItem({ ...target, operationId: 'first', payloadHash: 'first',
      expectedRunRevision: 0, expectedWorkItemRevision: 0 });
    const failed = await reader.recordStandaloneWorkerFailure({ ...target, operationId: 'failure',
      claimOperationId: 'first', reason: '未能生成文件', expectedRunRevision: claim.revision,
      expectedWorkItemRevision: claim.workItems[0]!.revision });
    const command = retryTask(failed, 0);
    const { dispatch } = desktop;
    expect(await dispatch(command)).toEqual({ status: 'ordinary' });
    expect(await dispatch({ ...command, runId: 'missing' })).toEqual(conflict);
    expect(await dispatch({ ...command, workItemId: 'missing' })).toEqual(conflict);
    expect(await dispatch({ ...command, expectedRunRevision: 0 })).toEqual(conflict);
    expect(await dispatch({ ...command, operationId: 'first' })).toEqual(conflict);
    expect(await reader.inspectStandaloneRun(definitionId, runId)).toEqual(failed);
  });

  it('C8 汇总重试不能绕过已有审批，旧版本和旧摘要均被拒绝，批准后重复推进仅汇总一次', async () => {
    const f = await install(2, 2);
    f.finishAll();
    const run = await submitRequest('review');
    await f.grant.drain();
    const waiting = await run.read();
    const parent = waiting.workItems[1]!;
    expect(parent.status).toBe('waiting_hitl');
    expect(await desktop.dispatch(retryTask(waiting))).toEqual(conflict);
    expect(await desktop.dispatch(retryTask(waiting, 1))).toEqual(conflict);
    const store = await executionStore(f.dependencies);
    const decision = {
      definitionId: 'review', runId: waiting.runId, workItemId: parent.id, operationId: randomUUID(),
      decision: 'approve' as const, approverName: '审核员', expectedRunRevision: waiting.revision,
      expectedWorkItemRevision: parent.revision,
      payloadHash: facade.standaloneBatchDecisionPayloadHash({ decision: 'approve' }, parent.workerReceipt!.evidenceHash),
    };
    await expect(store.decideStandaloneDelivery({ ...decision, expectedWorkItemRevision: parent.revision - 1 }))
      .rejects.toThrow('版本');
    await expect(store.decideStandaloneDelivery({ ...decision, payloadHash: 'stale' })).rejects.toThrow('证据');
    expect(await run.read()).toEqual(waiting);
    expect(f.launches.mock.calls.some(([, agent]) => agent === 'reporter')).toBe(false);
    const { approverName, payloadHash, ...snapshot } = decision;
    const approve = { ...snapshot, action: 'decide' };
    expect(await desktop.dispatch({ ...approve, approverName, payloadHash })).toEqual({ status: 'rejected', code: 400 });
    expect(await desktop.dispatch({ ...approve, expectedWorkItemRevision: parent.revision - 1 })).toEqual(conflict);
    expect(await desktop.dispatch(approve)).toEqual(run.result);
    expect(f.launches.mock.calls.some(([, agent]) => agent === 'reporter')).toBe(false);
    const proceed = advance(waiting.runId, 'review');
    expect(await Promise.all([desktop.dispatch(proceed), desktop.dispatch(proceed)])).toEqual([run.result, run.result]);
    await f.grant.drain();
    expect((await run.read()).status).toBe('completed');
    expect(f.launches.mock.calls.filter(([, agent]) => agent === 'reporter')).toHaveLength(1);
  });
});

describe('ACB.11 桌面受信恢复', () => {
  it.each(['before', 'after'])('C4 写入 %s 中断，重建主进程和容量两次，原文件仅接纳一次', async phase => {
    const f = await install(1, 1);
    const submit = facade.CollaborationExecutionStore.prototype.submitStandaloneItemResult;
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'submitStandaloneItemResult')
      .mockImplementationOnce(async function (this: typeof reader, ...args: Parameters<typeof submit>) {
        if (phase === 'after') await submit.apply(this, args);
        throw new Error('中断模拟');
      });
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    expect(f.onError).toHaveBeenCalledOnce();
    const first = rows(await run.read())[0]!;
    expect(first.status).toBe(phase === 'before' ? 'running' : 'submitted');
    const attempt = first.workerAttempts![0]!;
    const folder = path.join(root, '.collaboration-completions');
    const files = await readdir(folder);
    expect(files).toHaveLength(1);
    expect(await readFile(path.join(folder, files[0]!), 'utf8')).not.toContain(attempt.expectedSessionId);
    const clock = () => new Date(Date.parse(attempt.leaseExpiresAt) + 1);
    const lookup = vi.spyOn(storage, 'decryptStringAsync');
    let accepted: Buffer | undefined;
    for (let i = 0; i < 2; i++) {
      const capacity = new facade.StandaloneItemCapacity(1);
      const grant = await restart({ ...f.options, capacity, dependencies: { ...f.dependencies, clock } });
      await grant.drain();
      const current = await run.read();
      expect(rows(current)[0]!.workerAttempts).toHaveLength(1);
      expect(rows(current)[0]!.workerAttempts![0]!.submission?.receipt.outputs[0]?.digest).toBe(first.digest);
      expect(current.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
      expect(capacity.available).toBe(1);
      if (accepted) expect(await run.disk()).toEqual(accepted);
      accepted = await run.disk();
    }
    expect(lookup).toHaveBeenCalledTimes(phase === 'before' ? 1 : 0);
    expect(f.starts).toEqual([1]);
    expect(f.scans()).toBe(1);
  });

  it('C4 持久回执损坏时保留原名额，不能用其他退出报告覆盖，修复后才可接纳', async () => {
    const f = await install(1, 1);
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'submitStandaloneItemResult')
      .mockRejectedValueOnce(new Error('写入中断'));
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const bytes = await run.disk();
    const attempt = rows(await run.read())[0]!.workerAttempts![0]!;
    const folder = path.join(root, '.collaboration-completions');
    const file = path.join(folder, (await readdir(folder))[0]!);
    const original = await readFile(file);
    await writeFile(file, 'damaged');
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      ({ attempt, ownerId, state: 'exited' as const, proofDigest: 'a'.repeat(64) }));
    const capacity = new facade.StandaloneItemCapacity(1);
    const clock = () => new Date(Date.parse(attempt.leaseExpiresAt) + 1);
    const options = { ...f.options, capacity, dependencies: { ...f.dependencies, clock, inspectStandaloneItemRecovery: inspect } };
    await (await restart(options)).drain();
    expect(await run.disk()).toEqual(bytes);
    expect(capacity.available).toBe(0);
    await writeFile(file, original);
    await (await restart(options)).drain();
    expect(rows(await run.read())[0]!.status).toBe('submitted');
    expect(capacity.available).toBe(1);
    expect(inspect).not.toHaveBeenCalled();
    expect(f.starts).toEqual([1]);
  });

  it('C4/C5 认领未派发时只凭受信证明续排，过期、旧版本或旧尝试不能获得执行权', async () => {
    const f = await install(1, 1);
    const claim = facade.CollaborationExecutionStore.prototype.claimStandaloneItems;
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'claimStandaloneItems')
      .mockImplementationOnce(async function (this: typeof reader, ...args: Parameters<typeof claim>) {
        const result = await claim.apply(this, args);
        f.grant.close();
        return result;
      });
    const run = await submitRequest();
    await f.grant.drain();
    const saved = await run.read();
    const attempt = rows(saved)[0]!.workerAttempts![0]!;
    expect(attempt.confirmedAt).toBeUndefined();
    const capacity = new facade.StandaloneItemCapacity(1);
    const clock = () => new Date(Date.parse(attempt.leaseExpiresAt) + 1);
    let verified = false;
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      verified ? { attempt, ownerId, state: 'not_dispatched' as const, proofDigest: 'a'.repeat(64) }
        : { attempt, ownerId, state: 'unknown' as const });
    const grant = await restart({ ...f.options, capacity,
      dependencies: { ...f.dependencies, clock, inspectStandaloneItemRecovery: inspect } });
    await grant.drain();
    const pending = await run.read();
    expect(rows(pending)[0]!.status).toBe('unknown');
    expect(capacity.available).toBe(0);
    expect(f.starts).toEqual([]);
    const bytes = await run.disk();
    const rejected = { status: 'rejected', code: 409 };
    expect(await desktop.dispatch(reconcile(saved))).toEqual(rejected);
    const command = reconcile(pending);
    expect(await desktop.dispatch({ ...command, attemptId: 'attempt-stale' })).toEqual(rejected);
    expect(await desktop.dispatch({ ...command, claimOperationId: attempt.claimOperationId })).toEqual({ status: 'rejected', code: 400 });
    expect(await run.disk()).toEqual(bytes);
    verified = true;
    f.finishAll();
    expect(await desktop.dispatch(command)).toEqual(run.result);
    await grant.drain();
    const done = rows(await run.read())[0]!;
    expect(done.status).toBe('submitted');
    expect(done.workerAttempts).toHaveLength(2);
    expect(done.workerAttempts![0]).not.toHaveProperty('submission');
    expect(await desktop.dispatch(command)).toEqual(run.result);
    expect(await desktop.dispatch({ ...command, operationId: randomUUID() })).toEqual(rejected);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(f.starts).toEqual([1]);
    expect(f.scans()).toBe(1);
  });

  it('C6 先写停止，再按原派发请求中止，断线和重复命令不能提前释放或接纳迟到结果', async () => {
    const observed: Array<string | undefined> = [];
    const win = await desktop.board();
    const stop = vi.fn(async (ticket: StandaloneItemRecoveryTicket) => {
      const ledger = await reader.inspectStandaloneRun(ticket.attempt.definitionId, ticket.attempt.runId);
      observed.push(ledger.stopRequestedAt);
      win.close();
      throw new Error('拒绝停止');
    });
    const f = await install(3, 1, undefined, { requestItemStop: stop });
    const run = await submitRequest();
    await vi.waitFor(() => expect(f.active.has(1)).toBe(true));
    f.finish(1);
    await vi.waitFor(() => expect(f.active.has(2)).toBe(true));
    const before = await run.read();
    const active = rows(before)[1]!.workerAttempts![0]!;
    const command = cancel(before);
    expect(await desktop.dispatch({ ...command, expectedRunRevision: 0 })).toEqual({ status: 'rejected', code: 409 });
    expect(stop).not.toHaveBeenCalled();
    expect(await desktop.dispatch(command, win)).toEqual({ status: 'uncertain' });
    expect(observed).toEqual([(await run.read()).stopRequestedAt]);
    expect(observed[0]).toBeTruthy();
    const bytes = await run.disk();
    expect(await desktop.dispatch(command)).toEqual(run.result);
    expect(await run.disk()).toEqual(bytes);
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.calls[0]![0]).toMatchObject({ ownerId: active.ownerId, attempt: {
      claimOperationId: active.claimOperationId, attemptId: active.attemptId, sessionId: active.expectedSessionId,
    }, stopRequestedAt: (await run.read()).stopRequestedAt });
    f.finishAll();
    await f.grant.drain();
    expect(f.capacity.available).toBe(0);
    const stopped = await run.read();
    expect(rows(stopped).map(r => r.status)).toEqual(['submitted', 'unknown', 'pending']);
    expect(rows(stopped)[0]!.workerAttempts).toEqual(rows(before)[0]!.workerAttempts);
    expect(rows(stopped)[1]!.workerAttempts![0]!.submission).toBeUndefined();
    expect(f.starts).toEqual([1, 2]);
    const capacity = new facade.StandaloneItemCapacity(1);
    const grant = await restart({ ...f.options, capacity });
    await grant.drain();
    expect(capacity.available).toBe(0);
    expect(stop).toHaveBeenCalledTimes(2);
    const confirmed = await restart({ ...f.options, capacity, dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        ({ attempt, ownerId, state: 'exited', proofDigest: 'a'.repeat(64) }),
    } });
    await confirmed.drain();
    expect(rows(await run.read()).map(r => r.status)).toEqual(['submitted', 'canceled', 'pending']);
    expect(capacity.available).toBe(1);
    expect(f.starts).toEqual([1, 2]);
  });
});

describe('ACB.11 启动与命令隔离', () => {
  it('C4 启动先核对全部运行，关窗不打断恢复，重入与 IPC 不能提前补位', async () => {
    const f = await install(1, 1, 1);
    f.finishAll();
    const first = await submitRequest();
    await f.grant.drain();
    const second = await submitRequest();
    await f.grant.drain();
    expect(rows(await first.read())[0]!.status).toBe('unknown');
    expect(rows(await second.read())[0]!.status).toBe('pending');
    const capacity = new facade.StandaloneItemCapacity(1);
    const proto = facade.StandaloneBoardHost.prototype;
    const proceed = vi.spyOn(proto, 'advance');
    const recover = proto.recover;
    const gate = Promise.withResolvers<void>();
    const recovering = vi.spyOn(proto, 'recover').mockImplementation(async function (
      this: InstanceType<typeof facade.StandaloneBoardHost>, request,
    ) {
      if (recovering.mock.calls.length === 2) await gate.promise;
      return recover.call(this, request);
    });
    desktop.service.dispose();
    const options = { ...f.options, capacity };
    desktop = await start(options);
    try {
      await vi.waitFor(() => expect(recovering).toHaveBeenCalledTimes(2));
      await availability(false);
      await expect(desktop.service.standaloneBatches.install(options)).rejects.toThrow();
      const fresh = launch();
      expect(await desktop.dispatch(fresh)).toEqual(disabled);
      expect(await feature.readBoardRequestIndex(fresh.requestId, root)).toBeNull();
      expect(await desktop.dispatch(advance(second.result.runId))).toEqual(disabled);
      expect(await desktop.dispatch(cancel(await second.read()))).toEqual(disabled);
      expect(await desktop.dispatch({ ...reconcile(await first.read()), action: 'retryItem' })).toEqual(disabled);
      expect(proceed).not.toHaveBeenCalled();
      desktop.home.close();
    } finally { gate.resolve(); }
    const grant = await desktop.service.batchStartup!;
    await grant.drain();
    expect(proceed).toHaveBeenCalledTimes(2);
    expect(capacity.available).toBe(0);
    expect(f.starts).toEqual([1]);
    expect(rows(await second.read())[0]!.status).toBe('pending');
    grant.setLimit(2);
    await grant.drain();
    expect(f.starts).toEqual([1, 1]);
    expect(rows(await second.read())[0]!.status).toBe('unknown');
  });

  it('C4 有效租约先占位，到期才核对原会话与回执，关闭旧宿主取消其延时任务', async () => {
    const f = await install(1, 1);
    vi.spyOn(facade.CollaborationExecutionStore.prototype, 'submitStandaloneItemResult')
      .mockRejectedValueOnce(new Error('写入中断'));
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const first = rows(await run.read())[0]!.workerAttempts![0]!;
    const deadline = Date.parse(first.leaseExpiresAt);
    let now = deadline - 100;
    const options = { ...f.options, dependencies: { ...f.dependencies, clock: () => new Date(now) } };
    const lookup = vi.spyOn(storage, 'decryptStringAsync');
    const old = await restart(options);
    await old.drain();
    old.close();
    const capacity = new facade.StandaloneItemCapacity(1);
    const grant = await restart({ ...options, capacity });
    await grant.drain();
    expect(lookup).not.toHaveBeenCalled();
    expect(capacity.available).toBe(0);
    now = deadline;
    await vi.waitFor(() => expect(capacity.available).toBe(1));
    await grant.drain();
    expect(rows(await run.read())[0]!.status).toBe('submitted');
    expect(lookup).toHaveBeenCalledOnce();
    expect(f.starts).toEqual([1]);
  });

  it('C5 主进程授权缺失或撤销、旧凭据、未知命令、跨窗口、导航与跨根均不写入', async () => {
    const f = await install(1, 1, 1);
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const pending = await run.read();
    const check = reconcile(pending);
    const stop = cancel(pending);
    const bytes = await run.disk();
    const recover = vi.spyOn(facade.StandaloneBoardHost.prototype, 'recover');
    desktop.service.dispose();
    desktop = await start();
    expect(desktop.service.batchStartup).toBeUndefined();
    expect(await desktop.dispatch(check)).toEqual(disabled);
    expect(await desktop.dispatch(stop)).toEqual(disabled);
    vi.spyOn(storage, 'isAsyncEncryptionAvailable').mockResolvedValueOnce(false);
    await expect(desktop.service.standaloneBatches.install(f.options)).rejects.toThrow();
    const authorizer = vi.fn(() => false);
    const capacity = new facade.StandaloneItemCapacity(1);
    const grant = await desktop.service.standaloneBatches.install({ ...f.options, capacity, authorizeRun: authorizer });
    expect(recover).not.toHaveBeenCalled();
    expect(capacity.available).toBe(0);
    expect(await desktop.dispatch(check)).toEqual(denied);
    expect(await desktop.dispatch(stop)).toEqual(denied);
    expect(await desktop.dispatch(advance(run.result.runId))).toEqual(denied);
    authorizer.mockReturnValue(true);
    const invalid = { status: 'rejected', code: 400 };
    for (const command of [
      { ...stop, action: 'recover' }, { ...stop, action: 'retry' }, { ...stop, action: 'renew' },
      { ...stop, userId: 'default' }, { ...stop, root }, { ...stop, expectedRunRevision: -1 },
      { ...stop, operationId: '../private' }, { ...stop, expectedRunRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...check, attemptId: '../bad' }, { ...check, expectedItemRevision: 1.5 }, { ...check, claimOperationId: 'old' },
      { ...check, sessionId: 'acb-private' }, { ...check, ownerId: 'host' }, { ...check, receipt: {} },
      { ...check, observation: { state: 'exited' } }, { ...check, action: 'recover' },
    ]) expect(await desktop.dispatch(command)).toEqual(invalid);
    const { home, invoke } = desktop;
    expect(await invoke(home.event(), check, {})).toEqual(invalid);
    expect(await desktop.dispatch(stop, new TestWindow())).toEqual(denied);
    expect(await invoke({ ...home.event(), senderFrame: { ...home.event().senderFrame } }, check)).toEqual(denied);
    const win = await desktop.board();
    const navigating = desktop.dispatch(check, win);
    await win.loadURL(rendererUrl);
    expect(await navigating).toEqual(denied);
    const switched = desktop.dispatch(stop);
    vi.stubEnv('DATA_ROOT', path.join(root, 'other'));
    expect(await switched).toEqual(denied);
    vi.stubEnv('DATA_ROOT', root);
    expect(await desktop.dispatch(check)).toEqual(disabled);
    await grant.drain();
    expect(await run.disk()).toEqual(bytes);
    expect(f.starts).toEqual([1]);
  });

  it('C4/C5 旧持有人回执不能释放容量，中途关闭宿主不继续恢复', async () => {
    const f = await install(2, 1, 1);
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const bytes = await run.disk();
    const capacity = new facade.StandaloneItemCapacity(2);
    const grant = await restart({ ...f.options, capacity, dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ attempt }) =>
        ({ attempt, ownerId: 'wrong', state: 'exited', proofDigest: 'b'.repeat(64) }),
    } });
    await grant.drain();
    expect(capacity.available).toBe(1);
    expect(f.onError).toHaveBeenCalledOnce();
    expect(await run.disk()).toEqual(bytes);
    const gate = Promise.withResolvers<void>();
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) => {
      await gate.promise;
      return { attempt, ownerId, state: 'exited' as const, proofDigest: 'a'.repeat(64) };
    });
    desktop.service.dispose();
    desktop = await start({ ...f.options, capacity, dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: inspect } });
    try {
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      desktop.service.dispose();
      desktop.service.dispose();
    } finally { gate.resolve(); }
    await expect(desktop.service.batchStartup).rejects.toThrow();
    expect(handlers.has(channel)).toBe(false);
    expect(await run.disk()).toEqual(bytes);
    expect(capacity.available).toBe(1);
  });
});

describe('ACB.8 原生逐项会话桌面宿主', () => {
  async function sessionOptions() {
    const f = await controlledTools(root, 1);
    const data = Buffer.from('1');
    const result: StandaloneItemSessionReader = async ({ attempt, calls, input }) => {
      const call = calls.at(-1)!;
      if (call.toolName !== 'save_note' || call.isError) return null;
      expect(call.details).toEqual({ ok: true, value: '1' });
      const source = { toolName: call.toolName, callId: call.callId, inputDigest: input.digest, buildId: 'edition-1' };
      return { attempt, stopped: true, source, expectedFiles: ['item.txt'],
        files: [{ ...source, displayName: 'item.txt', bytes: 1, digest: input.digest, async *read() { yield data; } }] };
    };
    const sessionReader = vi.fn(result);
    let authorized = true;
    const options: DesktopBatchOptions = {
      root, capabilities, capacity: new facade.StandaloneItemCapacity(1), onError: vi.fn(),
      authorizeRun: () => authorized, sessionReader,
      dependencies: {
        standaloneBatchHost: { ...f.dependencies.standaloneBatchHost, executionTool: {
          name: 'drawings', label: 'dispatch', description: 'dispatch', parameters: Type.Object({}), execute: f.isolatedItemTool,
        } },
        standaloneItemHost: {
          userId: 'default', toolName: 'note-reader', executionMode: 'agent-session-v1',
          isSessionReader: fn => fn === sessionReader, readSessionResult: sessionReader,
          authorize: f.dependencies.standaloneItemHost.authorize, authorizeSupplement: async () => null,
        },
      },
    };
    return { options, sessionReader, setAllowed(value: boolean) { authorized = value; } };
  }

  it('C7 登记独立校验读取器，拒绝替换、混装、撤权和跨根请求', async () => {
    const { options, setAllowed } = await sessionOptions();
    const installHost = desktop.service.standaloneBatches.install.bind(desktop.service.standaloneBatches);
    for (const patch of [{ sessionReader: undefined }, { sessionReader: vi.fn() }, { isolatedItemTool: vi.fn() }]) {
      await expect(installHost({ ...options, ...patch })).rejects.toThrow();
    }
    const grant = await installHost(options);
    cleanup.push(grant.drain);
    await availability(true);
    setAllowed(false);
    await availability(false);
    expect(await desktop.dispatch(launch())).toEqual(denied);
    setAllowed(true);
    Object.assign(options.dependencies.standaloneItemHost, { readSessionResult: vi.fn() });
    await availability(false);
    expect(await desktop.dispatch(launch())).toEqual(disabled);
    expect(await desktop.dispatch(launch('ordinary'))).toEqual({ status: 'ordinary' });
  });

  it('C9 在不同授权模式重启时保留旧占用，不登记、推进或重投旧运行', async () => {
    const legacy = await install(2, 1, 1);
    legacy.finishAll();
    const request = launch();
    const result = await desktop.dispatch(request);
    if (result.status !== 'accepted') throw new Error('未受理');
    await legacy.grant.drain();
    const original = await reader.inspectStandaloneRun('flow', result.runId);
    expect(rows(original).map(row => row.status)).toEqual(['unknown', 'pending']);
    const { options, sessionReader } = await sessionOptions();
    const recover = vi.spyOn(facade.StandaloneBoardHost.prototype, 'recover');
    const grant = await restart(options);
    await grant.drain();
    expect(recover).not.toHaveBeenCalled();
    expect(options.capacity.available).toBe(0);
    expect(await desktop.dispatch(advance(result.runId))).toEqual(denied);
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    expect(await reader.inspectStandaloneRun('flow', result.runId)).toEqual(original);
    expect(sessionReader).not.toHaveBeenCalled();
    expect(legacy.starts).toEqual([1]);
  });

  it.each(['interrupt', 'unknown'])('C8/C9 仅活跃项能续答一次，重启后只核对原会话和完成证明 %s', async phase => {
    const { options, sessionReader, setAllowed } = await sessionOptions();
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const { getModel, streamSimple } = await import('@originos/pi-agent-adapter/ai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-fixture');
    vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
    const calls: string[] = [];
    vi.mocked(streamSimple).mockImplementation((model, context) => {
      const prior = context.messages.filter(message => message.role === 'toolResult');
      const dispatcher = context.tools?.some(tool => tool.name === 'drawings');
      const next = dispatcher ? (prior.length ? undefined : 'drawings') : ['inspect_note', 'ask_user_question', 'save_note'][prior.length];
      if (next) calls.push(next);
      const call = { type: 'toolCall', id: 'native-' + prior.length, name: next, arguments: next === 'ask_user_question'
        ? { question: '继续吗？', options: [{ label: '好', description: '继续' }], multiSelect: false } : {} };
      const message = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        stopReason: next ? 'toolUse' : 'stop', content: next ? [call] : [{ type: 'text', text: '已完成' }],
        usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
        result: async () => message } as unknown as AssistantMessageEventStream;
    });
    const base = path.join(root, 'agents/modeler');
    await mkdir(path.join(base, 'runtime'), { recursive: true });
    await writeFile(path.join(base, 'Tool.md'), '---\nruntimeModule: runtime/native.cjs\nallowedTools: [inspect_note,save_note]\n---\n');
    await writeFile(path.join(base, 'runtime/native.cjs'), `
      const fs = require('node:fs/promises'), path = require('node:path');
      exports.createTools = async ({agentBaseDir}) => ['inspect_note','save_note'].map(name => ({
        name,label:name,description:name,category:'system',enabled:true,parameters:{type:'object',properties:{}},
        async execute() { return {content:[], details:{ok:true, value:await fs.readFile(path.join(agentBaseDir,'1.dwg'),'utf8')}}; }
      }));`);
    const grant = await desktop.service.standaloneBatches.install(options);
    cleanup.push(async () => {
      await grant.drain();
      agentManager.destroyAll();
      for (const [request] of sessionReader.mock.calls) {
        await rm(request.dataRoot, { recursive: true, force: true });
      }
      await rm(path.join(base, 'Tool.md'), { force: true });
      await rm(path.join(base, 'runtime'), { recursive: true, force: true });
    });
    if (phase === 'interrupt') {
      vi.spyOn(facade.CollaborationExecutionStore.prototype, 'submitStandaloneItemResult')
        .mockRejectedValueOnce(new Error('模拟持久化完成证明后断开'));
    } else sessionReader.mockResolvedValue(null);
    const run = await submitRequest('review');
    await vi.waitFor(() => expect(calls).toEqual(['drawings', 'inspect_note', 'ask_user_question']), { timeout: 5000 });
    const row = rows(await run.read())[0]!;
    const { itemId, workItemId } = row;
    const attempt = row.workerAttempts![0]!;
    const locator = { definitionId: 'review', runId: run.result.runId, workItemId, itemId, attemptId: attempt.attemptId };
    const query = { action: 'itemQuestion', ...locator };
    const answer = { action: 'answerItemQuestion', ...locator, questionId: 'native-1', answer: '好' };
    const unavailable = { status: 'unavailable' };
    await vi.waitFor(async () => expect(await desktop.dispatch(query)).toMatchObject({
      status: 'available', ...locator, questionId: 'native-1', question: '继续吗？',
    }));
    expect(JSON.stringify(await desktop.dispatch(query))).not.toContain(attempt.expectedSessionId);
    expect(options.capacity.available).toBe(0);
    expect(await desktop.dispatch(answer, new TestWindow())).toEqual(denied);
    for (const patch of [{ attemptId: 'old' }, { userId: 'default' }, { answer: '' }, { sessionId: attempt.expectedSessionId },
      { questionId: 'other' }, { runId: 'other' }, { reader: 'other' }]) {
      expect(await desktop.dispatch({ ...answer, ...patch })).toEqual(unavailable);
    }
    setAllowed(false);
    expect(await desktop.dispatch(query)).toEqual(unavailable);
    expect(await desktop.dispatch(answer)).toEqual(unavailable);
    setAllowed(true);
    const replies = await Promise.all([desktop.dispatch(answer), desktop.dispatch(answer)]);
    expect(replies).toContainEqual({ status: 'accepted', ...locator, questionId: answer.questionId });
    expect(replies).toContainEqual(unavailable);
    await grant.drain();
    expect(sessionReader).toHaveBeenCalledOnce();
    expect(await desktop.dispatch(query)).toEqual(unavailable);
    const expiry = Date.parse(attempt.leaseExpiresAt) + 1;
    for (let i = 0; i < 2; i++) {
      const capacity = new facade.StandaloneItemCapacity(1);
      const reopened = await restart({ ...options, capacity, dependencies: { ...options.dependencies, clock: () => new Date(expiry) } });
      await reopened.drain();
      const current = rows(await run.read())[0]!;
      expect(current.workerAttempts).toHaveLength(1);
      if (phase === 'interrupt') {
        expect(current.workerAttempts![0]!.submission?.receipt).toMatchObject({ schemaVersion: 2,
          source: { toolName: 'note-reader', toolCallId: 'native-2', sessionResult: { toolName: 'save_note' } } });
        expect(capacity.available).toBe(1);
      } else {
        expect(current.status).toBe('unknown');
        expect(capacity.available).toBe(0);
      }
      expect(await desktop.dispatch(answer)).toEqual(unavailable);
      expect(calls).toEqual(['drawings', 'inspect_note', 'ask_user_question', 'save_note']);
    }
  }, 20000);
});

describe('ACB.10-C9/C10 看板交付物只读 IPC', () => {
  const unavailable = { status: 'unavailable' };
  const report = (approverName?: string) => createReport(root, approverName);
  const list = (query: StandaloneDeliverablesQuery) => ({ action: 'list', query });
  const invoke = (event: unknown, ...args: unknown[]) =>
    (handlers.get(IPC.COLLAB_DELIVERABLES_READ) as Handler<StandaloneDeliverablesReply>)(event, ...args);
  const read = (command: unknown) => invoke(desktop.home.event(), command);
  async function select(query: StandaloneDeliverablesQuery) {
    const view = await read(list(query));
    if (!('files' in view) || !view.files[0]) throw new Error('交付物清单不可用');
    const file = view.files[0];
    return { file, command: { action: 'file', query: { ...query, ref: file.ref, purpose: 'preview' } } };
  }

  it('普通文件只返回清单和选中的原始字节，待审文件独立核对本机审批人，读取不批准', async () => {
    for (const reviewer of [undefined, '用户']) {
      const run = await report(reviewer);
      const before = await run.disk();
      if (reviewer) {
        expect(await read(list(run.query))).toEqual(unavailable);
        desktop.service.dispose();
        desktop = await start(undefined, () => ({ userId: 'default', approverName: reviewer }));
      }
      const { file, command } = await select(run.query);
      expect(file).toMatchObject({ displayName: 'report.html', artifactDisplay: 'html', state: reviewer ? 'pending_hitl' : 'accepted' });
      expect(JSON.stringify(file)).not.toMatch(/artifactPath|sessionId|evidence|<!doctype/i);
      for (const purpose of ['preview', 'download']) {
        const result = await invoke((await desktop.board()).event(), { ...command, query: { ...command.query, purpose } });
        expect(result).toEqual({ status: 'available', file, bytes: new Uint8Array(Buffer.from(html)) });
      }
      expect(await run.disk()).toEqual(before);
    }
    const denied = await report('其他审批人');
    expect(await read(list(denied.query))).toEqual(unavailable);
    expect(await read({ action: 'list', query: { ...denied.query, approverName: '其他审批人' } })).toEqual(unavailable);
  });

  it('查看授权限定具体运行、工作项与用途，不能以预览授权下载', async () => {
    const run = await report('审核员');
    const other = await report('审核员');
    desktop.service.dispose();
    desktop = await start(undefined, target => {
      if (target.runId !== run.query.runId || target.workItemId !== run.query.workItemId
        || target.purpose === 'download') return undefined;
      return { userId: 'default', approverName: '审核员' };
    });
    const { command } = await select(run.query);
    expect(await read(command)).toMatchObject({ status: 'available' });
    expect(await read({ ...command, query: { ...command.query, purpose: 'download' } })).toEqual(unavailable);
    expect(await read(list(other.query))).toEqual(unavailable);
  });

  it('拒绝额外字段、跨运行、任意路径、伪造窗口和子框架，导航、过期和同长换件后扣留原文件', async () => {
    const run = await report();
    const other = await report();
    const { command, file } = await select(run.query);
    const event = desktop.home.event();
    for (const sender of [new TestWindow().event(), { ...event, senderFrame: null },
      { ...event, senderFrame: { ...event.senderFrame } }]) {
      expect(await invoke(sender, list(run.query))).toEqual(unavailable);
      expect(await invoke(sender, command)).toEqual(unavailable);
    }
    expect(await invoke(event, command, {})).toEqual(unavailable);
    const { query } = command;
    for (const invalid of [
      null, {}, { action: 'advance', query: run.query }, { ...command, path: run.file }, list(query),
      ...[{ userId: 'default' }, { sessionId: 'private' }, { path: run.file }, { observerWorkItemId: 'x' },
        { url: 'file:///' }, { runId: '../outside' }, { ref: run.file }, { purpose: 'execute' }, other.query]
        .map(extra => ({ ...command, query: { ...query, ...extra } })),
    ]) expect(await read(invalid)).toEqual(unavailable);
    const navigating = read(command);
    await desktop.home.loadURL(rendererUrl);
    expect(await navigating).toEqual(unavailable);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(file.expiresAt);
    expect(await read(command)).toEqual(unavailable);
    clock.mockRestore();
    await writeFile(run.file, html.replace('本轮', '旧版'));
    expect(await read(command)).toEqual(unavailable);
    expect(await read(list(run.query))).toEqual(unavailable);
  });

  it('Core 读完后切换访问者、撤销审批资格、过期、撤销运行绑定、换根或关停，均不能返回旧响应', async () => {
    const viewer = { userId: 'default', approverName: '审核员' };
    desktop.service.dispose();
    desktop = await start(undefined, () => viewer);
    const original = facade.readStandaloneDeliverableFile;
    for (const change of ['user', 'reviewer', 'expiry', 'binding', 'root', 'dispose']) {
      const run = await report('审核员');
      const { command, file } = await select(run.query);
      let verified = false;
      vi.spyOn(facade, 'readStandaloneDeliverableFile').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        verified = result.status === 'available';
        if (change === 'user') viewer.userId = 'foreign';
        if (change === 'reviewer') viewer.approverName = '其他用户';
        if (change === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(file.expiresAt);
        if (change === 'binding') await rm(path.join(run.folder, 'binding.json'));
        if (change === 'root') vi.stubEnv('DATA_ROOT', path.join(root, 'switched'));
        if (change === 'dispose') desktop.service.dispose();
        return result;
      });
      expect(await read(command)).toEqual(unavailable);
      expect(verified).toBe(true);
      viewer.userId = 'default';
      viewer.approverName = '审核员';
      if (change === 'expiry') vi.mocked(Date.now).mockRestore();
      vi.stubEnv('DATA_ROOT', root);
    }
    expect(handlers.has(IPC.COLLAB_DELIVERABLES_READ)).toBe(false);
  });

  it('第 2 项先交付即可直接从原行下载，查看不提前发起汇总，也不接受观察节点代查', async () => {
    const f = await install(2, 2);
    const run = await submitRequest();
    f.finish(2);
    await vi.waitFor(async () => expect(rows(await run.read())[1]?.status).toBe('submitted'));
    const ledger = await run.read();
    const { workItemId, itemId } = rows(ledger)[1]!;
    const row = { definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId, itemId };
    const observerWorkItemId = ledger.workItems[2]!.id;
    const before = await run.disk();
    const { file, command } = await select(row);
    expect(await read({ action: 'file', query: { ...command.query, purpose: 'download' } }))
      .toEqual({ status: 'available', file, bytes: new Uint8Array([50]) });
    expect(await read(list({ ...row, workItemId: observerWorkItemId }))).toEqual(unavailable);
    expect(await read({ action: 'list', query: { ...row, observerWorkItemId } })).toEqual(unavailable);
    expect(await read(list({ ...row, itemId: rows(ledger)[0]!.itemId }))).toEqual(unavailable);
    expect(await run.disk()).toEqual(before);
    expect(f.launches.mock.calls.some(([, agent]) => agent === 'reporter')).toBe(false);
    f.finish(1);
    await f.grant.drain();
  });

  it('逐项直接用批量宿主核权，无观察者也能查看，返回前撤销文件或运行授权不交付、不再派发', async () => {
    let allowed = true;
    const f = await install(2, 2, undefined, { authorizeRun: () => allowed });
    f.finishAll();
    const run = await submitRequest();
    await f.grant.drain();
    const ledger = await run.read();
    const { runId, scope: { definitionId } } = ledger;
    const { workItemId, itemId } = rows(ledger)[0]!;
    const row = { definitionId, runId, workItemId, itemId };
    const summary = { definitionId, runId, workItemId: ledger.workItems[2]!.id };
    const before = await run.disk();
    const launches = f.launches.mock.calls.length;
    const advance = vi.spyOn(facade.StandaloneBoardHost.prototype, 'advance');
    const authorize = f.authorizeItem.mockClear();
    const { file, command } = await select(row);
    expect(file).toMatchObject({ displayName: 'model.glb', state: 'candidate' });
    expect(await read(command)).toEqual({ status: 'available', file, bytes: new Uint8Array([49]) });
    const report = await select(summary);
    expect(await read(report.command)).toEqual({ status: 'unsupported' });
    const download = { ...report.command, query: { ...report.command.query, purpose: 'download' } };
    expect(await read(download)).toMatchObject({ status: 'available', file: report.file });
    const original = facade.readStandaloneDeliverableFile;
    for (const change of ['file', 'run', 'close']) {
      let verified = false;
      vi.spyOn(facade, 'readStandaloneDeliverableFile').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        verified = result.status === 'available';
        if (change === 'file') authorize.mockResolvedValueOnce(null);
        if (change === 'run') allowed = false;
        if (change === 'close') f.grant.close();
        return result;
      });
      expect(await read(change === 'run' ? download : command)).toEqual(unavailable);
      expect(verified).toBe(true);
      if (change !== 'file') {
        expect(await read(list(row))).toEqual(unavailable);
        expect(await read(list(summary))).toEqual(unavailable);
      }
      allowed = true;
    }
    expect(authorize.mock.calls.every(([, purpose]) => purpose === 'read')).toBe(true);
    expect(await run.disk()).toEqual(before);
    expect(f.launches).toHaveBeenCalledTimes(launches);
    expect(advance).not.toHaveBeenCalled();
  });
});

describe('ACB8-T4 主进程自动安装', () => {
  async function localOptions(confirmDirectory = vi.fn(async () => true)) {
    const { createLocalBatchHost } = await import('../local-batch-host');
    const options = await createLocalBatchHost({ root, storage, confirmDirectory });
    if (!options) throw new Error('未创建本机宿主');
    return options;
  }

  async function publishNotes(id: string, downstream: boolean, grouped?: { artifactPath: string; requiresHitl: boolean }) {
    const agentId = 'writer';
    const base = path.join(root, 'agents', agentId);
    await mkdir(base, { recursive: true });
    await writeFile(path.join(base, 'Agent.md'), '---\nagentType: assistant\n---\n校对文稿');
    const deliveries = [grouped ? 'group' : 'list', 'edit', ...(downstream ? ['review'] : [])];
    await feature.saveAgentCollaboration({
      id, name: id, goal: '校对', status: 'draft', finalDeliverable: '文稿',
      deliveries: deliveries.map((name, i) => ({
        id: name, agentId: i === 0 && grouped ? 'dispatcher' : agentId, title: name, artifactName: name,
        externalInputs: i ? [] : ['文档'], dependsOn: i ? [deliveries[i - 1]!] : [],
        notificationConnectorIds: [],
        ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: downstream || grouped ? 2 : 1 } } : {}),
        ...(i === 2 ? {
          requiresHitl: true, approverName: '编辑',
          criteria: [{ id: 'check', check: 'human' as const, description: '复核集合' }],
        } : {
          artifactPath: i ? 'output/notes.md' : grouped?.artifactPath ?? 'output/list.json',
          ...(i === 0 && grouped?.requiresHitl ? { requiresHitl: true, approverName: '编辑' } : { requiresHitl: false }),
          criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '核验文件' }],
        }),
      })),
    }, root);
    expect(await desktop.dispatch({ action: 'publish', id })).toMatchObject({ status: 'published', data: { id, version: 1 } });
    expect(await readdir(base)).not.toContain('Tool.md');
    return base;
  }

  async function documents() {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'notes-')));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    for (const name of ['A', 'B']) {
      await mkdir(path.join(directory, name));
      await writeFile(path.join(directory, name, 'memo.txt'), '原文' + name);
    }
    return directory;
  }

  type ToolReply = Extract<Context['messages'][number], { role: 'toolResult' }>;
  // Stub only the model stream. Pi executes the real tools in each session.
  async function noteStream(select: (context: Context, prior: ToolReply[]) => { name: string; arguments: object } | undefined) {
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const { getModel, streamSimple } = await import('@originos/pi-agent-adapter/ai');
    cleanup.push(async () => { agentManager.destroyAll(); });
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-fixture');
    vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
    return vi.mocked(streamSimple).mockImplementation((model, context) => {
      const prior = context.messages.filter(message => message.role === 'toolResult');
      const next = select(context, prior);
      const message = {
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
        stopReason: next ? 'toolUse' : 'stop', content: next
          ? [{ type: 'toolCall', id: 'notes-' + prior.length, ...next }]
          : [{ type: 'text', text: '已核对' }],
        usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      return {
        async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
        result: async () => message,
      } as unknown as AssistantMessageEventStream;
    });
  }

  async function noteModel({ stopAfterFirstRead = false } = {}) {
    const calls: string[] = [];
    const collections: unknown[] = [];
    const results: unknown[] = [];
    const items: { prompt: string; tools: Set<string> }[] = [];
    await noteStream((context, prior) => {
      const tools = new Set(context.tools?.map(tool => tool.name));
      const input = JSON.stringify(prior[0]?.content ?? '').includes('原文B') ? 'B' : 'A';
      const filePath = 'output/notes.md';
      const manifest = 'submit_flow_manifest_v1';
      const collection = 'read_batch_collection';
      const workItemId = /run-board-[0-9a-f-]+:edit/.exec(JSON.stringify(context.messages))?.[0];
      const script = tools.has(manifest) ? [{ name: manifest, arguments: {} }]
        : tools.has(collection) ? [{ name: collection, arguments: { workItemId, offset: 0 } }]
        : [
          { name: 'read_file', arguments: { filePath: 'memo.txt' } },
          { name: 'write_file', arguments: { filePath, content: input + ' 初稿' } },
          { name: 'edit_file', arguments: { filePath, oldString: '初稿', newString: '终稿' } },
        ];
      const previous = prior.at(-1);
      const stop = stopAfterFirstRead && previous?.toolName === 'read_file';
      if (stop) stopAfterFirstRead = false;
      const next = stop ? undefined : script[prior.length];
      if (next?.name === 'read_file') items.push({ prompt: JSON.stringify([context.systemPrompt, context.messages]), tools });
      if (previous?.toolName.endsWith('_file')) results.push(previous.details);
      if (prior[0]?.toolName === collection) collections.push(prior[0].details);
      if (next) calls.push(next.name);
      return next;
    });
    return { calls, results, collections, items };
  }

  async function runNotes(id: string, message: string, prepare?: (base: string) => Promise<void>) {
    const options = await localOptions();
    const grant = await restart(options);
    const base = await publishNotes(id, false);
    await prepare?.(base);
    const request = { ...launch(id), message };
    expect(await desktop.dispatch(request)).toMatchObject({ status: 'accepted' });
    await grant.drain();
    const read = () => reader.inspectStandaloneRun(id, 'run-board-' + request.requestId);
    return { ledger: await read(), capacity: options.capacity, read };
  }

  const editCalls = ['read_file', 'write_file', 'edit_file'];

  it('F3 专用发起命令拒绝非法、跨目标和混合来源，不预留请求或派发', async () => {
    const confirmDirectory = vi.fn(async () => false);
    const grant = await restart(await localOptions(confirmDirectory));
    const { calls } = await noteModel();
    const stage = (definitionId: string) => feature.stageBoardAttachment({
      definitionId, version: 1, name: 'memo.txt', bytes: Buffer.from('原文'),
    }, root);
    const file = await stage('flow');
    const other = await stage('ordinary');
    const request = { ...launch(), attachments: [file] };
    expect(await desktop.dispatch(request, new TestWindow())).toEqual(denied);
    expect(await desktop.dispatch({ ...launch('ordinary'), attachments: [other] })).toEqual({ status: 'ordinary' });
    for (const patch of [
      { attachments: [] }, { attachments: [{ ...file, path: root }] }, { attachments: [{ ...file, name: '../memo.txt' }] },
      { attachments: [{ ...file, size: 32 * 1024 * 1024 + 1 }] }, { attachments: [{ ...file, sha256: 'bad' }] },
      { attachments: Array.from({ length: 101 }, () => ({ ...file, id: randomUUID() })) },
      { message: '请处理\n输入目录：“' + root + '”' }, { message: '批次号：bm-0123456789abcdef01234567' },
    ]) {
      expect(await desktop.dispatch({ ...request, ...patch })).toEqual({ status: 'rejected', code: 400 });
    }
    for (const invalid of [other, { ...file, id: randomUUID() }, { ...file, sha256: 'f'.repeat(64) }]) {
      const reply = await desktop.dispatch({ ...request, attachments: [invalid] });
      expect([{ status: 'rejected', code: 400 }, conflict]).toContainEqual(reply);
      expect(await feature.readBoardRequestIndex(request.requestId, root)).toBeNull();
    }
    await grant.drain();
    expect(calls).toEqual([]);
    expect(confirmDirectory).not.toHaveBeenCalled();
  }, 30000);

  it('F3 预留后中断保留未决状态，缺失绑定时也先按完整摘要拒绝换件', async () => {
    const { grant, launches } = await install(1, 0);
    const file = await feature.stageBoardAttachment({
      definitionId: 'flow', version: 1, name: 'memo.txt', bytes: Buffer.from('原文'),
    }, root);
    const request = { ...launch(), attachments: [file] };
    const create = vi.spyOn(facade.CollaborationExecutionStore.prototype, 'createStandaloneRunLedger')
      .mockRejectedValueOnce(new TypeError('模拟请求已预留但账本尚未建立'));
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    const index = await feature.readBoardRequestIndex(request.requestId, root);
    expect(index?.digest).toBe(feature.boardRequestDigest(request));
    await rm(path.join(feature.getAgentCollaborationRunDirectory('flow', index!.runId, root), 'binding.json'));
    expect(await desktop.dispatch({ ...request, attachments: [{ ...file, id: randomUUID() }] })).toEqual(conflict);
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    await grant.drain();
    expect(create).toHaveBeenCalledOnce();
    expect(launches).not.toHaveBeenCalled();
    expect(await feature.readBoardRequestIndex(request.requestId, root)).toEqual(index);
  });

  it('F3/F4 看板发起后同名附件按序进入独立会话，重启重放核对完整摘要且不重复执行', async () => {
    const definitionId = 'attached-notes';
    const confirmDirectory = vi.fn(async () => false);
    const grant = await restart(await localOptions(confirmDirectory));
    const { calls, results } = await noteModel();
    await publishNotes(definitionId, false);
    const stage = (text: string) => feature.stageBoardAttachment({
      definitionId, version: 1, name: 'memo.txt', bytes: Buffer.from(text),
    }, root);
    const attachments = [await stage('原文B'), await stage('原文A')];
    const request = { ...launch(definitionId), message: '校对 2 份附件', attachments } satisfies StandaloneBatchCommand;
    const runId = 'run-board-' + request.requestId;
    const accepted = await desktop.dispatch(request);
    expect(accepted).toEqual({ status: 'accepted', definitionId, runId, definitionVersion: 1 });
    await grant.drain();
    const { ledger, binding } = await reader.inspectStandaloneRunWithBinding(definitionId, runId);
    expect(binding.boardRequest?.attachments).toEqual(attachments);
    expect(ledger.status).toBe('completed');
    expect(rows(ledger).map(row => row.digest)).toEqual(attachments.map(file => file.sha256));
    expect(calls).toEqual(['submit_flow_manifest_v1', ...editCalls, ...editCalls]);
    for (const [index, letter] of ['B', 'A'].entries()) {
      expect(results[index * editCalls.length]).toMatchObject({ success: true, content: expect.stringContaining('原文' + letter) });
      expect(rows(ledger)[index]!.workerAttempts![0]!.submission!.receipt.outputs[0]!.digest)
        .toBe(createHash('sha256').update(letter + ' 终稿').digest('hex'));
    }
    const fresh = await restart(await localOptions(confirmDirectory));
    expect(await desktop.dispatch(request)).toEqual(accepted);
    const replacement = await stage('原文B');
    for (const changed of [undefined, [...attachments].reverse(), [replacement, attachments[1]!], [attachments[0]!]]) {
      expect(await desktop.dispatch({ ...request, attachments: changed })).toEqual(conflict);
    }
    await fresh.drain();
    expect(calls).toEqual(['submit_flow_manifest_v1', ...editCalls, ...editCalls]);
    expect(await reader.inspectStandaloneRun(definitionId, runId)).toEqual(ledger);
    expect(confirmDirectory).not.toHaveBeenCalled();
  }, 30000);

  async function downloadNote(query: StandaloneDeliverablesQuery) {
    const read = (command: unknown) =>
      (handlers.get(IPC.COLLAB_DELIVERABLES_READ) as Handler<StandaloneDeliverablesReply>)(desktop.home.event(), command);
    const list = await read({ action: 'list', query });
    if (list.status === 'unavailable') return list;
    if (!('files' in list)) throw new Error('缺少交付');
    expect(list.files[0]!.displayName).toBe('notes.md');
    return read({ action: 'file', query: { ...query, ref: list.files[0]!.ref, purpose: 'download' } });
  }

  async function groupedNotes(definitionId: string, requiresHitl: boolean, pdf?: Buffer) {
    const confirmDirectory = vi.fn(async () => false);
    const grant = await restart(await localOptions(confirmDirectory));
    const artifactPath = '资料-${index}/';
    await publishNotes(definitionId, false, { artifactPath, requiresHitl });
    const file = await feature.stageBoardAttachment({
      definitionId, version: 1, name: pdf ? '原件.pdf' : '原件.txt', bytes: pdf ?? Buffer.from('仅供整理的原稿'),
    }, root);
    const request = { ...launch(definitionId), message: '按主题整理并校对', attachments: [file] } satisfies StandaloneBatchCommand;
    const runId = 'run-board-' + request.requestId;
    const run = feature.getAgentCollaborationRunDirectory(definitionId, runId, root);
    const original = path.join(run, 'inputs', feature.boardAttachmentFileName(file));
    const sessions: { prompt: string; tools: string[]; replies: ToolReply[] }[] = [];
    const write = (filePath: string, content: string) => ({ name: 'write_file', arguments: { filePath, content } });
    const read = (filePath: string) => ({ name: 'read_file', arguments: { filePath } });
    let directory = '';
    const model = await noteStream((context, prior) => {
      // The session context may itself be a user message before the actual task.
      const messages = context.messages.filter(m => m.role === 'user');
      const content = messages.at(-1)?.content;
      const task = typeof content === 'string' ? content : content?.find(part => part.type === 'text')?.text ?? '';
      const tools = context.tools?.map(tool => tool.name) ?? [];
      const source = tools.includes('read_board_attachment');
      if (source) directory = /^本轮交付根目录：(.+)$/m.exec(task)?.[1] ?? '';
      const sibling = task.includes('side.txt') ? '资料-10' : '资料-002';
      const edited = prior.slice(0, 2).flatMap(reply => {
        const result: unknown = reply.details;
        return result && typeof result === 'object' && 'content' in result && typeof result.content === 'string'
          ? [result.content.replace(/^\d+\t/, '')] : [];
      }).join('\n');
      const script = source ? [
        { name: 'read_board_attachment', arguments: { number: 1 } },
        write('资料-10/memo.txt', '第十组正文'), write('资料-002/memo.txt', '第二组正文'),
        pdf ? { name: 'copy_board_attachment', arguments: { number: 1, relativePath: '资料-002/side.pdf' } }
          : write('资料-002/side.txt', '第二组补充'),
      ] : [
        read('memo.txt'), read('side.txt'), read(path.join(directory, sibling, 'memo.txt')), read(original),
        write('output/notes.md', edited),
      ];
      const next = script[prior.length];
      if (!next) sessions.push({ prompt: JSON.stringify([context.systemPrompt, messages]), tools, replies: prior });
      return next;
    });
    const accepted = await desktop.dispatch(request);
    expect(accepted).toEqual({ status: 'accepted', definitionId, runId, definitionVersion: 1 });
    await grant.drain();
    const { ledger, binding } = await reader.inspectStandaloneRunWithBinding(definitionId, runId);
    expect(binding.boardRequest?.attachments).toEqual([file]);
    expect(ledger.workItems[0]?.status, ledger.workItems[0]?.failureReason).toBe(requiresHitl ? 'waiting_hitl' : 'completed');
    const source = sessions[0]!;
    expect(source.prompt).toContain(artifactPath);
    expect(source.prompt).toContain(request.message);
    expect(source.tools).not.toContain('submit_flow_manifest_v1');
    expect(source.replies.map(reply => reply.toolName)).toEqual([
      'read_board_attachment', 'write_file', 'write_file', pdf ? 'copy_board_attachment' : 'write_file',
    ]);
    expect(JSON.stringify(source.replies[0]?.content)).toContain(pdf?.toString('base64') ?? '仅供整理的原稿');
    expect(directory.startsWith(path.join(run, 'artifacts') + path.sep)).toBe(true);
    if (requiresHitl) {
      expect(ledger.workItems[1]!.batch).toBeUndefined();
      expect(sessions).toHaveLength(1);
    }
    const approve = {
      action: 'decide', decision: 'approve', definitionId, runId, workItemId: ledger.workItems[0]!.id,
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: ledger.workItems[0]!.revision, operationId: randomUUID(),
    } satisfies StandaloneBatchCommand;
    return { request, accepted, runId, run, ledger, approve, directory, sessions, model, confirmDirectory, grant };
  }

  it.each([false, true])('ACB8-T5 C14/C15 一份原稿按编号交接两组，独立会话只读本组，重启不扩项或重跑（审批 %s）', async review => {
    const definitionId = review ? 'review-groups' : 'groups';
    const f = await groupedNotes(definitionId, review);
    const { runId, directory, request, accepted, confirmDirectory } = f;
    await mkdir(path.join(directory, '资料-3'));
    await writeFile(path.join(directory, '资料-3/memo.txt'), '迟到的新组');
    await writeFile(path.join(directory, '资料-10/side.txt'), '迟到的补充');
    if (review) {
      const pending = await restart(await localOptions(confirmDirectory));
      await pending.drain();
      expect(await reader.inspectStandaloneRun(definitionId, runId)).toEqual(f.ledger);
      expect(await desktop.dispatch(f.approve)).toEqual(accepted);
      expect(await desktop.dispatch(advance(runId, definitionId))).toEqual(accepted);
      await pending.drain();
    }
    const ledger = await reader.inspectStandaloneRun(definitionId, runId);
    expect(ledger.status).toBe('completed');
    expect(ledger.workItems.map(item => item.assignedAgentId)).toEqual(['dispatcher', 'writer']);
    expect(ledger.workItems[1]!.execution).toEqual({ mode: 'forEach', maxConcurrency: 2 });
    expect(rows(ledger)).toMatchObject([
      { ordinal: 1, displayName: '资料-002', status: 'submitted' }, { ordinal: 2, displayName: '资料-10', status: 'submitted' },
    ]);
    expect(f.sessions).toHaveLength(3);
    const count = f.model.mock.calls.length;
    const fresh = await restart(await localOptions(confirmDirectory));
    expect(await desktop.dispatch(request)).toEqual(accepted);
    await fresh.drain();
    expect(await reader.inspectStandaloneRun(definitionId, runId)).toEqual(ledger);
    const sessionIds = new Set<string>();
    for (const [i, row] of rows(ledger).entries()) {
      const memo = i ? '第十组正文' : '第二组正文';
      const session = f.sessions.slice(1).find(s => s.prompt.includes('side.txt') === (i === 0))!;
      expect(session.prompt).toContain('memo.txt');
      expect(session.prompt).not.toMatch(/原件\.txt|仅供整理的原稿/);
      expect(session.prompt).not.toContain(i ? '资料-002' : '资料-10');
      expect(session.tools).not.toContain('read_board_attachment');
      expect(session.tools).not.toContain('copy_board_attachment');
      expect(session.replies.map(reply => reply.details)).toMatchObject([
        { success: true, content: expect.stringContaining(memo) },
        i ? { success: false } : { success: true, content: expect.stringContaining('第二组补充') },
        { success: false, error: 'Invalid item path' }, { success: false, error: 'Invalid item path' }, { success: true },
      ]);
      expect(row.workerAttempts).toHaveLength(1);
      const receipt = row.workerAttempts![0]!.submission!.receipt;
      expect(receipt.source).toMatchObject({ executionMode: 'agent-session-v1', sessionResult: { toolName: 'write_file' } });
      sessionIds.add(receipt.source.sessionId);
      const file = await downloadNote({ definitionId, runId, itemId: row.itemId, workItemId: row.workItemId });
      const edited = memo + (i ? '' : '\n第二组补充');
      expect(file).toMatchObject({ status: 'available', bytes: new Uint8Array(Buffer.from(edited)) });
    }
    expect(sessionIds.size).toBe(2);
    expect(f.model).toHaveBeenCalledTimes(count);
    expect(confirmDirectory).not.toHaveBeenCalled();
  }, 30000);

  it('ACB8-T5 C15 重启后删除一组的补充文件，另一组仍可下载已交付的文稿且不重跑', async () => {
    const definitionId = 'missing-group-member';
    const { ledger, runId, directory, model, confirmDirectory } = await groupedNotes(definitionId, false);
    expect(ledger.status).toBe('completed');
    const [group002, group10] = rows(ledger).map(({ workItemId, itemId }) => ({ definitionId, runId, workItemId, itemId }));
    const calls = model.mock.calls.length;
    const fresh = await restart(await localOptions(confirmDirectory));
    await fresh.drain();
    const note = (text: string) => ({ status: 'available', bytes: new Uint8Array(Buffer.from(text)) });
    expect(await downloadNote(group002!)).toMatchObject(note('第二组正文\n第二组补充'));
    expect(await downloadNote(group10!)).toMatchObject(note('第十组正文'));

    await rm(path.join(directory, '资料-002/side.txt'));
    expect(await downloadNote(group002!)).toEqual({ status: 'unavailable' });
    const remaining = await downloadNote(group10!);
    await fresh.drain();
    expect(model).toHaveBeenCalledTimes(calls);
    expect(remaining).toMatchObject(note('第十组正文'));
  }, 30000);

  it('ACB8-T5 C15 二进制附件原样交付，审批前同长替换非首件后拒绝拆项', async () => {
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 128])]);
    const f = await groupedNotes('replaced-group', true, pdf);
    const target = path.join(f.directory, '资料-002/side.pdf');
    expect(await readFile(target)).toEqual(pdf);
    await writeFile(target, Buffer.alloc(pdf.length));
    expect(await desktop.dispatch(f.approve)).toEqual(conflict);
    await f.grant.drain();
    expect(JSON.parse(await readFile(path.join(f.run, 'ledger.json'), 'utf8'))).toEqual(f.ledger);
    expect(f.sessions).toHaveLength(1);
    expect(f.confirmDirectory).not.toHaveBeenCalled();
  }, 30000);

  it('C10/C12 首项只读后正常结束可重试，自动补位，重启后仅重试首项', async () => {
    const { calls, results } = await noteModel({ stopAfterFirstRead: true });
    const { ledger, capacity, read } = await runNotes('notes-retry', await documents());
    expect(ledger.workItems[1]!.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
    expect(results[0]).toMatchObject({ success: true, content: expect.stringContaining('原文A') });
    expect.soft(rows(ledger).map(row => row.status)).toEqual(['failed', 'submitted']);
    expect(capacity.available).toBe(8);
    const beforeRestart = ['submit_flow_manifest_v1', 'read_file', ...editCalls];
    expect(calls).toEqual(beforeRestart);

    const options = await localOptions();
    const fresh = await restart(options);
    await fresh.drain();
    expect(await read()).toEqual(ledger);
    expect(calls).toEqual(beforeRestart);
    expect(options.capacity.available).toBe(8);
    const retry = { ...reconcile(ledger), action: 'retryItem' } satisfies StandaloneBatchCommand;
    const { definitionId, runId, workItemId, itemId } = retry;
    expect(await desktop.dispatch({ action: 'itemHistory', definitionId, runId, workItemId, itemId }))
      .toMatchObject({ status: 'available', resumeAction: 'retryItem' });
    expect(await desktop.dispatch(retry)).toMatchObject({ status: 'queued', itemId });
    await fresh.drain();
    const done = await read();
    expect(done.status).toBe('completed');
    expect(rows(done)[0]!.workerAttempts).toHaveLength(2);
    expect(rows(done)[1]).toEqual(rows(ledger)[1]);
    expect(calls).toEqual([...beforeRestart, ...editCalls]);
    expect(options.capacity.available).toBe(8);
  }, 30000);

  it('C11 两个子项均收到含斜杠的单次要求，不接收本次输入目录', async () => {
    const { items } = await noteModel();
    const directory = await documents();
    const lines = ['保留原有编号', '请按 A/B 分组，速度统一为 km/h'];
    const { ledger } = await runNotes('notes-instructions', [directory, ...lines].join('\n'));
    expect(ledger.status).toBe('completed');
    expect(items).toHaveLength(2);
    for (const { prompt } of items) {
      expect(prompt).not.toContain(directory);
      for (const line of lines) expect.soft(prompt).toContain(line);
    }
  }, 30000);

  it('C10/C11 未调用已允许的私有工具时，逐项提交真实编辑的终稿并释放容量', async () => {
    const { calls, results, items } = await noteModel();
    const { ledger, capacity } = await runNotes('notes-private', await documents(), async base => {
      const config = path.join(base, 'Tool.md');
      const entry = path.join(base, 'units.cjs');
      cleanup.push(() => rm(config, { force: true }), () => rm(entry, { force: true }));
      await writeFile(config, '---\nruntimeModule: units.cjs\nallowedTools: [lookup_units]\n---\n');
      await writeFile(entry, `
        exports.createTools = async () => [{
          name: 'lookup_units', label: '单位', description: '查询速度单位', category: 'system', enabled: true,
          parameters: { type: 'object', properties: {} },
          async execute() { return { content: [{ type: 'text', text: 'km/h' }], details: {} }; }
        }];`);
    });
    expect(items[0]?.tools.has('lookup_units')).toBe(true);
    expect(calls).not.toContain('lookup_units');
    expect(calls.slice(1, 4)).toEqual(editCalls);
    expect(results.slice(0, 3)).toMatchObject([{ success: true }, { success: true }, { success: true }]);
    expect.soft(rows(ledger).map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(capacity.available).toBe(8);
    expect(ledger.status).toBe('completed');
    for (const [index, row] of rows(ledger).entries()) {
      const digest = createHash('sha256').update((index ? 'B' : 'A') + ' 终稿').digest('hex');
      expect(row.workerAttempts![0]!.submission?.receipt).toMatchObject({
        source: { sessionResult: { toolName: 'edit_file' } }, outputs: [{ displayName: 'notes.md', digest }],
      });
    }
  }, 30000);

  it('C10/C11 同一服务发布两个流程，复用无私有工具助手，逐项真实编辑并交付给看板和普通下游', async () => {
    const confirmDirectory = vi.fn(async () => true);
    const options = await localOptions(confirmDirectory);
    const { calls, results, collections } = await noteModel();
    const available: number[] = [];
    const grant = await restart({ ...options, onItemStarted() { available.push(options.capacity.available); } });
    await availability(true);
    expect(await desktop.dispatch(launch('ordinary'))).toEqual({ status: 'ordinary' });
    const message = await documents();
    const request = { ...launch('notes'), message };
    const next = { ...launch('with-review'), message };
    await publishNotes('notes', false);
    expect(confirmDirectory).not.toHaveBeenCalled();
    const accepted = await desktop.dispatch(request);
    expect(accepted.status).toBe('accepted');
    await grant.drain();
    const done = await reader.inspectStandaloneRun('notes', 'run-board-' + request.requestId);
    expect(done.workItems.map(step => step.status), JSON.stringify({ calls, results })).toEqual(['completed', 'completed']);
    expect(done.workItems[1]!.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
    expect(confirmDirectory).toHaveBeenCalledWith(message, expect.objectContaining({
      definitionId: 'notes', runId: done.runId, dispatchAgentId: 'writer', itemAgentIds: ['writer'], maxDepth: 1,
    }));
    expect(rows(done)).toHaveLength(2);
    for (const [index, row] of rows(done).entries()) {
      const receipt = row.workerAttempts![0]!.submission!.receipt;
      expect(receipt.source).toMatchObject({ toolName: 'flow_item_session_v1', sessionResult: { toolName: 'edit_file' } });
      const file = await downloadNote({ definitionId: 'notes', runId: done.runId, itemId: row.itemId, workItemId: row.workItemId });
      expect(file).toMatchObject({ status: 'available', bytes: new Uint8Array(Buffer.from((index ? 'B' : 'A') + ' 终稿')) });
    }
    await publishNotes('with-review', true);
    expect(await desktop.dispatch(next)).toMatchObject({ status: 'accepted' });
    await grant.drain();
    const review = await reader.inspectStandaloneRun('with-review', 'run-board-' + next.requestId);
    expect(review.workItems.map(item => item.status), JSON.stringify({ calls, results }))
      .toEqual(['completed', 'completed', 'waiting_hitl']);
    expect(review.workItems[1]!.execution).toEqual({ mode: 'forEach', maxConcurrency: 2 });
    expect(collections).toEqual([expect.objectContaining({ workItemId: review.workItems[1]!.id, total: 2 })]);
    expect(available).toEqual([7, 7, 6, 6]);
    expect(options.capacity.available).toBe(8);
    expect(calls.filter(name => name === 'edit_file')).toHaveLength(4);
    const prior = [...calls];
    const fresh = await restart(await localOptions(confirmDirectory));
    await fresh.drain();
    expect(await desktop.dispatch(request)).toEqual(accepted);
    await fresh.drain();
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(prior);
    expect(await reader.inspectStandaloneRun('notes', done.runId)).toEqual(done);
  }, 30000);

  it('C10/C11 无安全存储关闭批量，拒绝目录不读取资料，拒绝伪造授权和非看板调用', async () => {
    const unavailable = vi.spyOn(storage, 'isAsyncEncryptionAvailable').mockResolvedValue(false);
    const { createLocalBatchHost } = await import('../local-batch-host');
    const confirmDirectory = vi.fn(async () => false);
    expect(await createLocalBatchHost({ root, storage, confirmDirectory })).toBeUndefined();
    await availability(false);
    expect(await desktop.dispatch(launch('ordinary'))).toEqual({ status: 'ordinary' });
    expect(await desktop.dispatch(launch())).toEqual(disabled);
    unavailable.mockRestore();
    const { calls } = await noteModel();
    const grant = await restart(await localOptions(confirmDirectory));
    await publishNotes('refuse', false);
    const command = { ...launch('refuse'), message: await documents() };
    expect(await desktop.dispatch(command, new TestWindow())).toEqual(denied);
    expect(await desktop.dispatch({ ...command, module: 'runtime/private.cjs' })).toEqual({ status: 'rejected', code: 400 });
    expect(await feature.readBoardRequestIndex(command.requestId, root)).toBeNull();
    expect(await desktop.dispatch(command)).toMatchObject({ status: 'accepted' });
    await grant.drain();
    expect(confirmDirectory).toHaveBeenCalledOnce();
    expect(calls).toEqual(['submit_flow_manifest_v1']);
    const rejected = await reader.inspectStandaloneRun('refuse', 'run-board-' + command.requestId);
    expect(rejected.workItems[1]!.batch).toBeUndefined();
    expect(rejected.workItems[0]!.status).toBe('revision');
  });

  async function claimDispatcher(dependencies: DesktopBatchOptions['dependencies'], request: ReturnType<typeof launch>) {
    const owner = await executionStore(dependencies);
    const { ledger } = await facade.launchStandaloneBoardRun(owner, request, root, undefined, capabilities);
    return owner.claimStandaloneWorkItem({
      definitionId: request.definitionId, runId: ledger.runId, workItemId: ledger.workItems[0]!.id,
      operationId: randomUUID(), payloadHash: 'claim', expectedRunRevision: 0, expectedWorkItemRevision: 0,
    });
  }

  it('C12 不接管其他用户的分发认领，账本缺失绑定时关闭批量并保留普通流程', async () => {
    const { dependencies } = await controlledTools(root, 0);
    const ledger = await claimDispatcher({
      standaloneBatchHost: { ...dependencies.standaloneBatchHost, userId: 'other' },
      standaloneItemHost: { ...dependencies.standaloneItemHost, userId: 'other' },
    }, launch());
    const options = await localOptions();
    const batches = desktop.service.standaloneBatches;
    await expect(batches.install(options)).rejects.toThrow('不属于当前用户');
    expect(await reader.inspectStandaloneRun('flow', ledger.runId)).toEqual(ledger);
    await rm(path.join(feature.getAgentCollaborationRunDirectory('flow', ledger.runId, root), 'binding.json'));
    await expect(batches.install(options)).rejects.toThrow('缺少看板绑定');
    await availability(false);
    expect(await desktop.dispatch(launch('ordinary'))).toEqual({ status: 'ordinary' });
  });

  it('C12 异名清单和旧尝试先按本机用户只读核验，保留未决占用，不接管历史或缺失账本的请求', async () => {
    const legacy = await install(2, 1, 1);
    legacy.finishAll();
    const old = launch();
    const accepted = await desktop.dispatch(old);
    if (accepted.status !== 'accepted') throw new Error('未发起旧流程');
    await legacy.grant.drain();
    const original = await reader.inspectStandaloneRun('flow', accepted.runId);
    expect(rows(original).map(row => row.status)).toEqual(['unknown', 'pending']);
    const pending = launch();
    expect(await desktop.dispatch(pending)).toMatchObject({ status: 'accepted' });
    await legacy.grant.drain();
    const queued = await reader.inspectStandaloneRun('flow', 'run-board-' + pending.requestId);
    expect(rows(queued).every(row => !row.workerAttempts)).toBe(true);
    // A claim alone already records the old owner, before there is a manifest or even a session.
    const claimed = launch();
    const reserved = await claimDispatcher(legacy.dependencies, claimed);
    expect(reserved.operations[0]!.batchOwner?.toolName).toBe('drawings');
    const interrupted = launch();
    const { ledger } = await facade.launchStandaloneBoardRun(reader, interrupted, root, undefined, capabilities);
    const file = path.join(feature.getAgentCollaborationRunDirectory('flow', ledger.runId, root), 'ledger.json');
    await rm(file);
    const recover = vi.spyOn(facade.StandaloneBoardHost.prototype, 'recover');
    const relaunch = vi.spyOn(facade.StandaloneBoardHost.prototype, 'launch');
    const confirmDirectory = vi.fn(async () => false);
    const options = await localOptions(confirmDirectory);
    const grant = await restart(options);
    await availability(true);
    expect(options.capacity.available).toBe(7);
    for (const request of [old, pending, claimed, interrupted]) expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    for (const previous of [original, queued, reserved]) {
      expect(await desktop.dispatch(advance(previous.runId))).toEqual(denied);
      expect(await desktop.dispatch(cancel(previous))).toEqual(denied);
      expect(await reader.inspectStandaloneRun('flow', previous.runId)).toEqual(previous);
    }
    const { definitionId, runId, workItemId, itemId } = reconcile(original);
    expect(await desktop.dispatch({ action: 'itemHistory', definitionId, runId, workItemId, itemId }))
      .toMatchObject({ status: 'available', executorMismatch: true, attempts: [{ status: 'unknown' }] });
    expect(await desktop.dispatch(reconcile(original))).toEqual(denied);
    await grant.drain();
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(recover).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(confirmDirectory).not.toHaveBeenCalled();
    expect(legacy.starts).toEqual([1]);
  });
});
