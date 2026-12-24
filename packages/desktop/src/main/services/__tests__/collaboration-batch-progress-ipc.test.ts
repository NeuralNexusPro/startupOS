import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StandaloneBatchCandidateQuery, StandaloneItemAccess } from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS as IPC, type StandaloneBatchProgressReply } from '../../ipc-protocol';
import type { DesktopBatchProgressRegistration, StandaloneBatchProgressIpc } from '../collaboration-batch-progress-ipc';
import { controlledTools } from './collaboration-batch-tools';

const rendererUrl = 'http://127.0.0.1:3111/';
const channel = IPC.COLLAB_BATCH_PROGRESS_READ;
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<StandaloneBatchProgressReply>>();
const windows: TestWindow[] = [];
const denied = { status: 'unavailable' };
const definitionId = 'flow';
const agentId = 'reporter';
const viewer = '<html>Test agent</html>';
const capabilities = { supportsForEach: true };
let root: string;
let page: string;
let file: string;
let home: TestWindow;
let ipc: StandaloneBatchProgressIpc;
let options: DesktopBatchProgressRegistration;
let query: Pick<StandaloneBatchCandidateQuery, 'definitionId' | 'runId' | 'workItemId' | 'observerWorkItemId'>;
let foreign: typeof query;
let access: StandaloneItemAccess;

class TestWindow extends EventEmitter {
  readonly id = windows.push(this);
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: rendererUrl, origin: new URL(rendererUrl).origin, detached: false },
    isDestroyed: () => false, setWindowOpenHandler: vi.fn(),
  });
  static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
  event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  isDestroyed() { return false; }
  async loadURL(url: string) { this.webContents.mainFrame = { url, origin: new URL(url).origin, detached: false }; }
}

const progress = () => ({ action: 'progress', query });
const read = (command: unknown, event: unknown = home.event()) => handlers.get(channel)!(event, command);
async function select(index = 0): Promise<StandaloneBatchCandidateQuery> {
  const result = await read(progress());
  if (!('items' in result)) throw new Error('应能查看测试清单');
  const row = result.items[index]!;
  return { ...query, batchKey: result.batchKey, itemId: row.itemId, itemRevision: row.revision,
    attemptId: row.attemptId!, ref: row.artifactRefs[0]! };
}
async function grant(candidate: StandaloneBatchCandidateQuery) {
  const result = await read({ action: 'grant', query: candidate });
  if (!('ticket' in result)) throw new Error('应能签发测试票据');
  return { cmd: { action: 'file', ticket: result.ticket }, expiresAt: result.expiresAt };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb10-ipc-')));
  vi.stubEnv('DATA_ROOT', root);
  vi.doMock('electron', () => ({
    BrowserWindow: TestWindow, ipcMain: { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  }));
  const feature = await import('@originos/core/lib/features/agent-collaboration');
  const { StandaloneBoardHost } = await import('@originos/core/modules/collaboration-runtime/facade');
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const { agentManager } = await import('@originos/core/lib/features/agent/server');
  const agents = ['dispatcher', 'modeler', agentId];
  for (const id of agents) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\n' + id);
  }
  page = path.join(root, 'agents', agentId, 'viewer', 'index.html');
  await mkdir(path.dirname(page));
  await writeFile(page, viewer);
  await feature.saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '建模', finalDeliverable: '图纸', status: 'draft',
    deliveries: agents.map((agentId, i) => ({
      id: agentId, title: agentId, artifactName: agentId, agentId, externalInputs: i ? [] : ['图纸'],
      dependsOn: i ? [agents[i - 1]!] : [], requiresHitl: false, artifactPath: 'output/' + agentId + '.json',
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 2 } } : {}),
      notificationConnectorIds: [],
    })),
  }, root);
  await feature.publishAgentCollaboration(definitionId, root, new Set(agents), capabilities);
  const tools = await controlledTools(root, 2);
  vi.spyOn(agentManager, 'getAgent').mockImplementation(tools.getAgent);
  vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(tools.getOrCreateAgent);
  tools.finishAll();
  const contracts = new SolutionExecutionContractStore(root);
  const onError = vi.fn();
  const host = new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, { root, capabilities, dependencies: tools.dependencies, onError });
  async function run() {
    const { ledger } = await host.launch({ requestId: randomUUID(), version: 1, message: 'PRIVATE_TASK', definitionId });
    await host.drain();
    expect(onError).not.toHaveBeenCalled();
    return { definitionId, runId: ledger.runId, workItemId: ledger.workItems[1]!.id, observerWorkItemId: ledger.workItems[2]!.id };
  }
  try {
    query = await run();
    foreign = await run();
  } finally {
    host.close();
  }
  file = path.join(feature.getAgentCollaborationRunDirectory(definitionId, query.runId, root), 'ledger.json');
  access = tools.dependencies.standaloneItemHost;
}, 30000);

beforeEach(async () => {
  const { ElectronWindowManager } = await import('../../window-manager');
  const { StandaloneBatchProgressIpc } = await import('../collaboration-batch-progress-ipc');
  const manager = new ElectronWindowManager({ rendererUrl });
  home = new TestWindow();
  manager.setMainWindow(home as unknown as BrowserWindow);
  ipc = new StandaloneBatchProgressIpc(event => manager.isTaskBoardSender(event));
  options = {
    scope: { ...query, definitionVersion: 1, userId: 'default', agentId, agentType: 'assistant' },
    capability: 'batch-progress', pageId: 'trusted-report', viewerSha256: createHash('sha256').update(viewer).digest('hex'),
    standaloneItemAccess: access,
  };
});
afterEach(() => {
  vi.stubEnv('DATA_ROOT', root);
  ipc.dispose();
  handlers.clear();
  windows.length = 0;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('ACB.10-C6 主进程专用批次只读 IPC', () => {
  it('仅已登记的冻结观察者获得公开快照与单份文件，读取不重启会话或修改账本', async () => {
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const launch = vi.spyOn(agentManager, 'getOrCreateAgent');
    const before = await readFile(file);
    expect(await read(progress())).toEqual(denied);
    const wrong = ipc.install({ ...options, scope: { ...options.scope, agentId: 'dispatcher' } });
    expect(await read(progress())).toEqual(denied);
    wrong.close();
    ipc.install(options);
    wrong.close();
    const view = await read(progress());
    expect(view).toMatchObject({ ...query, status: 'available', mode: 'full', pageId: options.pageId, agentId,
      counts: { total: 2, submitted: 2 } });
    expect(JSON.stringify(view)).not.toMatch(/PRIVATE|acb-[a-f0-9]{32}|sessionId|inputRoot|userId|receipt|toolName/);
    const { cmd } = await grant(await select(1));
    const results = await Promise.all([read(cmd), read(cmd)]);
    expect(results).toContainEqual({ status: 'available', bytes: new Uint8Array([50]) });
    expect(results).toContainEqual(denied);
    expect(await readFile(file)).toEqual(before);
    expect(launch).not.toHaveBeenCalled();
  });

  it('仅原看板主框架可兑换，拒绝伪造窗口、子框架、导航、越权字段及跨运行', async () => {
    ipc.install(options);
    const candidate = await select();
    const { cmd } = await grant(candidate);
    const event = home.event();
    for (const sender of [new TestWindow().event(), { ...event, senderFrame: null },
      { ...event, senderFrame: { ...event.senderFrame } }]) {
      expect(await read(progress(), sender)).toEqual(denied);
      expect(await read(cmd, sender)).toEqual(denied);
    }
    await handlers.get(IPC.WINDOW_CREATE)!(event, {
      id: randomUUID(), route: '/window', title: '任务看板',
      query: { windowType: 'supervisor-task-board', entryType: 'supervisor-task-board' },
    });
    const board = windows.at(-1)!;
    expect(await read(progress(), board.event())).toMatchObject({ status: 'available' });
    expect(await read(cmd, board.event())).toEqual(denied);
    expect(await handlers.get(channel)!(event, progress(), {})).toEqual(denied);
    for (const invalid of [
      null, [], { action: 'advance', query }, { ...progress(), userId: 'default' }, { ...progress(), query: foreign },
      { ...progress(), query: { ...query, capability: 'batch-progress' } }, { ...cmd, path: file },
      { action: 'grant', query: { ...candidate, ...foreign } }, { action: 'grant', query: { ...candidate, ref: file } },
      { action: 'grant', query: { ...candidate, sessionId: 'private' } }, { ...cmd, url: 'https://other.invalid' },
    ]) expect(await read(invalid)).toEqual(denied);
    const pending = read(cmd);
    await home.loadURL(rendererUrl);
    expect(await pending).toEqual(denied);
    expect(await read(cmd)).toEqual(denied);
    expect(await read(cmd, event)).toEqual(denied);
  });

  it('过期、授权撤销、入口替换、数据根切换和关停均独立拒绝', async () => {
    expect(() => ipc.install({ ...options, scope: { ...options.scope, userId: 'other' } })).toThrow();
    const registration = ipc.install(options);
    const candidate = await select();
    const expired = await grant(candidate);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt);
    expect(await read(expired.cmd)).toEqual(denied);
    clock.mockRestore();
    const revoked = await grant(candidate);
    registration.close();
    ipc.install(options);
    expect(await read(revoked.cmd)).toEqual(denied);
    const pageTicket = await grant(candidate);
    try {
      await writeFile(page, 'untrusted');
      expect(await read(progress())).toEqual(denied);
      expect(await read(pageTicket.cmd)).toEqual(denied);
    } finally { await writeFile(page, viewer); }
    const rootTicket = await grant(candidate);
    vi.stubEnv('DATA_ROOT', path.dirname(root));
    expect(await read(rootTicket.cmd)).toEqual(denied);
    expect(await read(progress())).toEqual(denied);
    ipc.dispose();
    expect(handlers.has(channel)).toBe(false);
    expect(() => ipc.install(options)).toThrow();
  });

  it('最后一次核验撤回文件授权时扣留字节，其他候选不受影响', async () => {
    let checks = 0;
    const authorize: StandaloneItemAccess['authorize'] = async (source, purpose, signal) => {
      expect(purpose).toBe('read');
      if (source.inputRef === '1' && ++checks === 4) return null;
      return access.authorize(source, purpose, signal);
    };
    ipc.install({ ...options, standaloneItemAccess: { ...access, authorize } });
    expect(await read((await grant(await select())).cmd)).toEqual(denied);
    expect(checks).toBe(4);
    expect(await read((await grant(await select(1))).cmd)).toEqual({ status: 'available', bytes: new Uint8Array([50]) });
  });
});
