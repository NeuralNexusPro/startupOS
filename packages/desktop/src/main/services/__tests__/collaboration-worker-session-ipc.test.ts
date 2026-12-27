import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StandaloneWorkerSessionQuery } from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS as IPC } from '../../ipc-protocol';

const rendererUrl = 'http://127.0.0.1:3111/';
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
const windows: NativeWindow[] = [];
const unavailable = { status: 'unavailable' };
const definitionId = 'drawings';
const agents = [{ id: 'artist', agentType: 'assistant' }, { id: 'reviewer', agentType: 'role-agent' }] as const;
let root: string;

class NativeWindow extends EventEmitter {
  readonly id = windows.push(this);
  destroyed = false;
  readonly webContents = Object.assign(new EventEmitter(), {
    mainFrame: { url: rendererUrl, origin: new URL(rendererUrl).origin, detached: false },
    isDestroyed: () => this.destroyed, setWindowOpenHandler: vi.fn(),
  });
  static fromWebContents(sender: unknown) { return windows.find(win => win.webContents === sender); }
  event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  isDestroyed() { return this.destroyed; }
  async loadURL(url: string) {
    this.webContents.mainFrame = { url, origin: new URL(url).origin, detached: false };
  }
}

async function desktop(url = rendererUrl) {
  handlers.clear();
  const { ElectronWindowManager } = await import('../../window-manager');
  const { registerStandaloneWorkerSessionIpc } = await import('../collaboration-worker-session-ipc');
  const manager = new ElectronWindowManager({ rendererUrl: url });
  const home = new NativeWindow();
  await home.loadURL(url);
  manager.setMainWindow(home as unknown as BrowserWindow);
  registerStandaloneWorkerSessionIpc(event => manager.isTaskBoardSender(event));
  const invoke = handlers.get(IPC.COLLAB_WORKER_SESSION_READ)!;
  const read = (query: unknown, event: unknown = home.event()) => invoke(event, query);
  return { home, read, invoke };
}

function presentation(sessionId: string) {
  return {
    version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-output', action: 'open',
    source: { sessionId, toolCallId: 'build', toolName: 'build_model' },
    view: {
      kind: 'artifact', viewId: 'viewer', title: '模型',
      artifact: { artifactId: 'model', projectId: 'art', buildId: 'v1', mediaType: 'model/gltf-binary' },
      url: '/api/sandbox/apps/agents/artist/viewer?project=art&build=v1&artifact=model&session=' + sessionId,
    },
  };
}

// Real run, claim, confirmation, retry, approval and history stores. Only the Worker is injected.
async function prepareRun() {
  const { AgentSessionService } = await import('@originos/core/lib/features/agent');
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const { CollaborationExecutionStore, executeStandaloneWorkItem, launchStandaloneBoardRun } =
    await import('@originos/core/modules/collaboration-runtime/facade');
  const contracts = new SolutionExecutionContractStore(root);
  const store = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root);
  const { ledger } = await launchStandaloneBoardRun(store, {
    definitionId, version: 1, requestId: randomUUID(), message: '同名输入',
  }, root, agents);
  const target = { definitionId, runId: ledger.runId, workItemId: ledger.workItems[0]!.id };
  return async (attemptId: string, content: string, fail = false) => {
    const sessions = new AgentSessionService();
    let sessionId = '';
    const execution = executeStandaloneWorkItem(store, { ...target, operationId: attemptId }, root, {
      resolveIdentity: async item => ({ entryId: item.assignedAgentId, entryType: 'agent', agentBaseDir: root }),
      worker: { execute: async ({ item, onSessionStarted }) => {
        sessionId = item.workerAttempts!.at(-1)!.expectedSessionId;
        const agentId = item.assignedAgentId;
        await sessions.createSession({
          sessionId, agentType: item.agentType, projectId: agentId, projectName: agentId, systemPrompt: 'PRIVATE_SYSTEM',
          projectContext: { entryType: 'agent', entryId: agentId, userId: 'default' },
        });
        await onSessionStarted!(sessionId);
        const history = await sessions.beginWorkerHistory({ sessionId, agentId, agentType: item.agentType, userId: 'default' });
        history.observe({
          type: 'tool_execution_end', toolName: 'build_model', toolCallId: 'build', isError: false,
          result: { presentationAction: presentation(sessionId), secret: 'PRIVATE_SECRET' },
        });
        await history.flush([{ role: 'assistant', content }]);
        if (fail) throw new Error('执行失败');
        return { sessionId, evidenceText: content };
      } },
    });
    if (fail) {
      await expect(execution).rejects.toThrow('执行失败');
    } else {
      const submitted = await execution;
      const approved = await store.decideStandaloneDelivery({
        ...target, operationId: 'approve', decision: 'approve', approverName: '用户', payloadHash: 'approve',
        expectedRunRevision: submitted.revision, expectedWorkItemRevision: submitted.workItems[0]!.revision,
      });
      expect(approved.workItems[0]?.approvalReceipt?.decision).toBe('approve');
    }
    return { query: { ...target, attemptId }, sessionId, file: path.join(root, 'projects', 'artist', 'sessions', sessionId + '.json') };
  };
}

async function snapshot() {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const names = files.filter(file => file.isFile()).map(file => path.join(file.parentPath, file.name)).sort();
  return Promise.all(names.map(async name => {
    return { name, bytes: await readFile(name, 'base64'), modified: (await stat(name)).mtimeMs };
  }));
}

interface Attempt {
  query: StandaloneWorkerSessionQuery;
  sessionId: string;
  file: string;
}
let first: Attempt, retry: Attempt, other: Attempt;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb6-ipc-'));
  vi.stubEnv('DATA_ROOT', root);
  vi.doMock('electron', () => ({
    BrowserWindow: NativeWindow, ipcMain: { handle: handlers.set.bind(handlers) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 800 } }) },
  }));
  const { saveAgentCollaboration, publishAgentCollaboration } = await import('@originos/core/lib/features/agent-collaboration');
  await saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '绘制模型', finalDeliverable: '图纸', status: 'draft',
    deliveries: agents.map(({ id }) => ({
      id, agentId: id, title: '制图', artifactName: '图纸', externalInputs: ['02.dwg'], dependsOn: [],
      criteria: [{ id: 'check', check: 'human' as const, description: '线条清晰' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(agents.map(agent => agent.id)));
  const attempt = await prepareRun();
  first = await attempt('first', '初稿', true);
  retry = await attempt('retry', '修订稿');
  const otherRun = await prepareRun();
  other = await otherRun('other', '另一运行');
}, 30000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('ACB.6-C5 desktop Worker history IPC', () => {
  it('reopens each confirmed attempt after restart without launching, restoring or rewriting any record', async () => {
    const before = await snapshot();
    for (const url of ['http://localhost:3100', rendererUrl]) {
      vi.resetModules();
      const { read } = await desktop(new URL(url).href);
      const { agentManager } = await import('@originos/core/lib/features/agent/server');
      const launch = vi.spyOn(agentManager, 'getOrCreateAgent');
      const restore = vi.spyOn(agentManager, 'restoreAgentRuntime');
      const resume = vi.spyOn(agentManager, 'getOrRestoreAgentRuntime');
      for (const [attempt, content] of [[first, '初稿'], [retry, '修订稿'], [other, '另一运行']] as const) {
        const result = await read(attempt.query);
        expect(result).toMatchObject({
          status: 'available', scope: attempt.query, executionSession: { sessionId: attempt.sessionId, agentId: 'artist' },
          events: [{ type: 'tool', presentation: presentation(attempt.sessionId) }, { type: 'message', content }],
          nextCursor: 2, truncated: false,
        });
        expect(JSON.stringify(result)).not.toContain('PRIVATE');
        expect(await read({ ...attempt.query, after: 1 })).toMatchObject({ events: [{ sequence: 2, content }] });
      }
      expect(launch).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    }
  }, 30000);

  it('requires the exact live home or registered board document, sender, main frame and local origin', async () => {
    const { home, read } = await desktop();
    const forged = new NativeWindow();
    const event = home.event();
    for (const invalid of [forged.event(), { ...event, senderFrame: null }, { ...event, senderFrame: { ...event.senderFrame } },
      { ...event, sender: { ...event.sender } }]) {
      expect(await read(first.query, invalid)).toEqual(unavailable);
    }
    const openBoard = async (opener: NativeWindow) => {
      await handlers.get(IPC.WINDOW_CREATE)!(opener.event(), {
        id: randomUUID(), route: '/window', title: '任务看板',
        query: { windowType: 'supervisor-task-board', entryType: 'supervisor-task-board' },
      });
      return windows.at(-1)!;
    };
    expect(await read(first.query, (await openBoard(forged)).event())).toEqual(unavailable);
    home.webContents.mainFrame.origin = 'null';
    const untrustedBoard = await openBoard(home);
    await home.loadURL(rendererUrl);
    expect(await read(first.query, untrustedBoard.event())).toEqual(unavailable);
    const board = await openBoard(home);
    expect(await read(first.query, board.event())).toMatchObject({ status: 'available' });
    await forged.loadURL(board.webContents.mainFrame.url);
    expect(await read(first.query, forged.event())).toEqual(unavailable);
    board.destroyed = true;
    expect(await read(first.query, board.event())).toEqual(unavailable);
    const pending = read(first.query);
    await home.loadURL(rendererUrl);
    expect(await pending).toEqual(unavailable);
    expect(await read(first.query, event)).toEqual(unavailable);
    for (const change of [{ origin: 'null' }, { detached: true }, { url: rendererUrl + 'dock' },
      { origin: 'http://127.0.0.1:3112' }, { url: 'https://attacker.invalid/' }]) {
      await home.loadURL(rendererUrl);
      Object.assign(home.webContents.mainFrame, change);
      expect(await read(first.query)).toEqual(unavailable);
    }
    for (const url of ['https://attacker.invalid/', rendererUrl + 'dock']) {
      expect(await (await desktop(url)).read(first.query)).toEqual(unavailable);
    }
  });

  it('requires the local run binding before granting the default user access to the facade', async () => {
    const { read } = await desktop();
    const { getAgentCollaborationRunDirectory } = await import('@originos/core/lib/features/agent-collaboration');
    const facade = await import('@originos/core/modules/collaboration-runtime/facade');
    const query = vi.spyOn(facade, 'readStandaloneWorkerSession');
    const binding = (runId: string) => path.join(getAgentCollaborationRunDirectory(definitionId, runId), 'binding.json');
    const file = binding(first.query.runId);
    const original = await readFile(file);
    try {
      await writeFile(file, await readFile(binding(other.query.runId)));
      const before = await snapshot();
      expect(await read(first.query)).toEqual(unavailable);
      expect(query).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    } finally {
      await writeFile(file, original);
    }
    expect(await read(first.query)).toMatchObject({ status: 'available' });
    expect(query).toHaveBeenCalledWith({ userId: 'default', definitionId, runId: first.query.runId }, first.query);
  });

  it('rejects invalid parameters, supplied grants and mixed run, work item, attempt or sub-item identities', async () => {
    const { home, read, invoke } = await desktop();
    const before = await snapshot();
    const { query } = retry;
    for (const invalid of [
      null, undefined, [], {}, { ...query, attemptId: '' }, { ...query, definitionId: '../outside' },
      { ...query, userId: 'default' }, { ...query, userId: 'foreign' }, { ...query, agentId: 'artist' },
      { ...query, sessionId: other.sessionId }, { ...query, presentation: presentation(other.sessionId) },
      { ...query, after: -1 }, { ...query, after: '1' }, { ...query, after: 0.5 },
      { ...query, definitionId: 'foreign' }, { ...query, runId: other.query.runId },
      { ...query, workItemId: other.query.workItemId }, { ...query, attemptId: other.query.attemptId },
      { ...query, itemId: 'other' }, { ...query, attemptId: 'never-started' },
    ]) expect(await read(invalid)).toEqual(unavailable);
    expect(await invoke(home.event(), query, { userId: 'default' })).toEqual(unavailable);
    expect(await snapshot()).toEqual(before);
  });

  it('rejects swapped sessions and owners, discarding only the foreign presentation in an otherwise valid history', async () => {
    const { read } = await desktop();
    const original = await readFile(retry.file, 'utf8');
    const record = JSON.parse(original) as { data: {
      projectContext: { userId: string }; messages: [{ toolResult: { presentationAction: unknown } }];
    } };
    try {
      await writeFile(retry.file, await readFile(other.file));
      expect(await read(retry.query)).toEqual(unavailable);
      record.data.projectContext.userId = 'foreign';
      await writeFile(retry.file, JSON.stringify(record));
      expect(await read(retry.query)).toEqual(unavailable);
      record.data.projectContext.userId = 'default';
      record.data.messages[0].toolResult.presentationAction = presentation(other.sessionId);
      await writeFile(retry.file, JSON.stringify(record));
      const before = await snapshot();
      const result = await read(retry.query);
      expect(result).toMatchObject({ status: 'available', events: [{ type: 'tool' }, { content: '修订稿' }] });
      expect(JSON.stringify(result)).not.toMatch(/presentation|另一运行/);
      expect(await snapshot()).toEqual(before);
    } finally {
      await writeFile(retry.file, original);
    }
  });

  it('keeps ordinary assistant history listed and rejects a different entry without restoring its runtime', async () => {
    const { home, read } = await desktop();
    const { agentSessionService } = await import('@originos/core/lib/features/agent');
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const { AgentSessionService } = await import('../agent-session-service');
    new AgentSessionService();
    const restore = vi.spyOn(agentManager, 'restoreAgentRuntime');
    const scope = { projectId: 'reader', entryId: 'reader', entryType: 'agent' as const };
    const sessionId = 'ordinary';
    await agentSessionService.createSession({ sessionId, projectId: 'reader', projectName: '助手',
      agentType: 'assistant', projectContext: scope });
    await agentSessionService.addMessage(sessionId, { role: 'user', content: '普通助手历史' }, 'reader');
    const list = () => handlers.get(IPC.AGENT_SESSION_LIST)!(home.event(), { projectId: 'reader' });
    const history = await list();
    expect(history).toMatchObject({ success: true, data: { sessions: [{ sessionId, messageCount: 1 }] } });
    expect(await read({ ...first.query, sessionId })).toEqual(unavailable);
    expect(await read(first.query)).toMatchObject({ status: 'available' });
    expect(await handlers.get(IPC.AGENT_SESSION_GET)!(home.event(), { ...scope, entryId: 'other', sessionId }))
      .toMatchObject({ success: false, error: { code: 'OWNERSHIP_MISMATCH' } });
    expect(await list()).toMatchObject({ data: { sessions: [{ sessionId, messageCount: 1 }] } });
    expect(restore).not.toHaveBeenCalled();
  });
});
