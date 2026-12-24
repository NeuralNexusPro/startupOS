import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StandaloneRunLedger } from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS as IPC, type StandaloneBatchResult } from '../../ipc-protocol';
import { controlledTools } from './collaboration-batch-tools';

const rendererUrl = 'http://127.0.0.1:3111/';
const channel = IPC.COLLAB_STANDALONE_BATCH_DISPATCH;
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<StandaloneBatchResult>>();
const windows: TestWindow[] = [];
const capabilities = { supportsForEach: true };
const denied = { status: 'rejected', code: 403 };
const disabled = { status: 'rejected', code: 503 };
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

async function start() {
  handlers.clear();
  const { ElectronWindowManager } = await import('../../window-manager');
  const { CollaborationService } = await import('../collaboration-service');
  const manager = new ElectronWindowManager({ rendererUrl });
  const home = new TestWindow();
  manager.setMainWindow(home as unknown as BrowserWindow);
  const service = new CollaborationService(event => manager.isTaskBoardSender(event));
  const invoke = handlers.get(channel)!;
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

async function install(count: number, limit: number, lost?: number) {
  const tools = await controlledTools(root, count, lost);
  const { agentManager } = await import('@originos/core/lib/features/agent/server');
  vi.spyOn(agentManager, 'getAgent').mockImplementation(tools.getAgent);
  const launches = vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(tools.getOrCreateAgent);
  const capacity = new facade.StandaloneItemCapacity(limit);
  const onError = vi.fn();
  const signals: AbortSignal[] = [];
  const options = { root, capabilities, dependencies: tools.dependencies, capacity, onError,
    onItemStarted: (_: unknown, shutdown: AbortSignal) => { signals.push(shutdown); } };
  const grant = await desktop.service.standaloneBatches.install(options);
  cleanup.push(async () => { tools.finishAll(); await grant.drain(); });
  return { ...tools, launches, options, grant, signals, capacity, onError };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb9-ipc-')));
  vi.stubEnv('DATA_ROOT', root);
  vi.doMock('electron', () => ({
    BrowserWindow: TestWindow, ipcMain: { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  }));
  feature = await import('@originos/core/lib/features/agent-collaboration');
  facade = await import('@originos/core/modules/collaboration-runtime/facade');
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const contracts = new SolutionExecutionContractStore(root);
  reader = new facade.CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root);
  const agents = ['dispatcher', 'modeler', 'reporter'];
  for (const id of agents) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\n' + id);
  }
  for (const id of ['flow', 'ordinary']) {
    await feature.saveAgentCollaboration({
      id, name: '制图', goal: '建模', finalDeliverable: '图纸', status: 'draft',
      deliveries: agents.map((agentId, i) => ({
        id: agentId, title: agentId, artifactName: agentId, agentId, externalInputs: i ? [] : ['图纸'],
        dependsOn: i ? [agents[i - 1]!] : [], requiresHitl: false, artifactPath: 'output/' + agentId + '.json',
        criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
        ...(i === 1 && id === 'flow' ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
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
    const { grant, launches } = await install(2, 2);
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

  it('C5/C7 写账后关停只报告未决，重开不自动派发，篡改逐项节点不能转普通推进', async () => {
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
    const next = await desktop.service.standaloneBatches.install(f.options);
    cleanup.push(next.drain);
    const runId = prepared!.runId;
    const file = path.join(feature.getAgentCollaborationRunDirectory('flow', runId, root), 'ledger.json');
    const original = await readFile(file);
    const invalid = JSON.parse(original.toString()) as { workItems: Array<{ execution?: unknown }> };
    delete invalid.workItems[1]!.execution;
    const changed = JSON.stringify(invalid);
    await writeFile(file, changed);
    expect(await desktop.dispatch(advance(runId))).toEqual({ status: 'rejected', code: 409 });
    expect(await desktop.dispatch(request)).toEqual({ status: 'uncertain' });
    expect(await readFile(file, 'utf8')).toBe(changed);
    expect(f.launches).not.toHaveBeenCalled();
    await writeFile(file, original);
    f.finishAll();
    expect(await desktop.dispatch(request)).toEqual({ status: 'accepted', definitionId: 'flow', runId, definitionVersion: 1 });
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
    f.finishAll();
    await f.grant.drain();
    const done = await facade.findStandaloneBoardRun(reader, request.requestId, root);
    expect(done?.runId).toBe(result.runId);
    expect(rows(done!).every(row => row.status === 'submitted' && row.workerAttempts?.length === 1)).toBe(true);
    expect(f.scans()).toBe(1);
    expect(f.starts).toHaveLength(20);
    expect(new Set(f.starts).size).toBe(20);
    expect(f.peak()).toBe(4);
    expect(f.launches).toHaveBeenCalledTimes(21);
    expect(f.launches.mock.calls.every(([, , config]) => config?.isWindowBound === false)).toBe(true);
    expect(f.onError).not.toHaveBeenCalled();
  }, 30000);

  it('C5/C6 确认退出即停新认领，重开只读核对，显式推进只补待执行项，失联项仍占位', async () => {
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
    const reopened = await desktop.service.standaloneBatches.install(f.options);
    cleanup.push(reopened.drain);
    const file = path.join(feature.getAgentCollaborationRunDirectory('flow', result.runId, root), 'ledger.json');
    const before = await readFile(file);
    expect(await facade.findStandaloneBoardRun(reader, request.requestId, root)).toEqual(paused);
    reopened.setLimit(4);
    await reopened.drain();
    expect(await readFile(file)).toEqual(before);
    expect(f.starts).toHaveLength(2);
    expect(await desktop.dispatch(advance(result.runId))).toEqual(result);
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
