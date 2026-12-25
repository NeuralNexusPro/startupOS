import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectronBridge } from '@originos/core/lib/integrations/electron';

import { IPC_CHANNELS } from '../ipc-protocol';

const { exposeInMainWorld, invoke, send, on, removeListener } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { invoke, send, on, removeListener },
}));

async function loadPreloadApi(): Promise<Record<string, unknown>> {
  await import('../preload');
  const [, api] = exposeInMainWorld.mock.calls[0] as [string, Record<string, unknown>];
  return api;
}

describe('preload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('ACB.6-C5 exposes only a fixed Worker history read and keeps its channel out of generic IPC', async () => {
    const api = await loadPreloadApi();
    const collaboration = api['collaboration'] as { readStandaloneWorkerSession(query: unknown): Promise<unknown> };
    const generic = api['ipcRenderer'] as ElectronBridge['ipcRenderer'];
    const query = { definitionId: 'd', runId: 'r', workItemId: 'r:w', attemptId: 'a', after: 1 };
    const channel = IPC_CHANNELS.COLLAB_WORKER_SESSION_READ;
    const denied = { status: 'unavailable' };
    invoke.mockResolvedValueOnce(denied);
    expect(Object.keys(collaboration).sort()).toEqual([
      'dispatchStandaloneBatch', 'readStandaloneBatchProgress', 'readStandaloneDeliverables', 'readStandaloneWorkerSession',
    ]);
    expect(await collaboration.readStandaloneWorkerSession(query)).toEqual(denied);
    expect(invoke).toHaveBeenCalledWith(channel, query);
    await expect(generic.invoke(channel, query)).rejects.toThrow('Unsupported IPC channel');
    expect(() => generic.send(channel, query)).toThrow('Unsupported IPC channel');
    expect(() => generic.on(channel, vi.fn())).toThrow('Unsupported IPC channel');
    expect(invoke).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    invoke.mockRejectedValueOnce(new Error('private IPC detail'));
    expect(await collaboration.readStandaloneWorkerSession(query)).toEqual(denied);
    await generic.invoke(IPC_CHANNELS.AGENT_SESSION_LIST, { projectId: 'reader' });
    expect(invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.AGENT_SESSION_LIST, { projectId: 'reader' });
  });

  it('ACB.10-C9/C10 交付物专用通道只传一个命令，保留原始字节，拒绝通用 IPC', async () => {
    const api = await loadPreloadApi();
    const { readStandaloneDeliverables } = api['collaboration'] as {
      readStandaloneDeliverables(...args: unknown[]): Promise<unknown>;
    };
    const generic = api['ipcRenderer'] as ElectronBridge['ipcRenderer'];
    const channel = IPC_CHANNELS.COLLAB_DELIVERABLES_READ;
    const query = { definitionId: 'flow', runId: 'run', workItemId: 'run:report' };
    const file = { ref: 'delivery-1234567890123-' + 'a'.repeat(64) };
    const list = { action: 'list', query };
    const read = { action: 'file', query: { ...query, ...file, purpose: 'download' } };
    const result = { status: 'available', file, bytes: new Uint8Array([0, 255]) };
    invoke.mockResolvedValueOnce({ status: 'available', files: [file] }).mockResolvedValueOnce(result);
    expect(await readStandaloneDeliverables(list)).toEqual({ status: 'available', files: [file] });
    expect(await readStandaloneDeliverables(read)).toEqual(result);
    expect(await readStandaloneDeliverables(read, { path: '/private' })).toEqual({ status: 'unavailable' });
    await expect(generic.invoke(channel, read)).rejects.toThrow('Unsupported IPC channel');
    expect(() => generic.send(channel, read)).toThrow('Unsupported IPC channel');
    expect(() => generic.on(channel, vi.fn())).toThrow('Unsupported IPC channel');
    expect(invoke.mock.calls).toEqual([[channel, list], [channel, read]]);
    invoke.mockRejectedValueOnce(new Error('/private/ledger.json'));
    expect(await readStandaloneDeliverables(read)).toEqual({ status: 'unavailable' });
  });

  it('ACB.10-C6 allows exactly one batch read argument and blocks every generic IPC entry', async () => {
    const api = await loadPreloadApi();
    const collaboration = api['collaboration'] as { readStandaloneBatchProgress(...args: unknown[]): Promise<unknown> };
    const generic = api['ipcRenderer'] as ElectronBridge['ipcRenderer'];
    const channel = IPC_CHANNELS.COLLAB_BATCH_PROGRESS_READ;
    const command = { action: 'file', ticket: 'a'.repeat(64) };
    const result = { status: 'available', bytes: new Uint8Array([0, 255]) };
    invoke.mockResolvedValueOnce(result);
    expect(await collaboration.readStandaloneBatchProgress(command)).toEqual(result);
    expect(invoke).toHaveBeenCalledWith(channel, command);
    const denied = { status: 'unavailable' };
    expect(await collaboration.readStandaloneBatchProgress(command, {})).toEqual(denied);
    await expect(generic.invoke(channel, command)).rejects.toThrow('Unsupported IPC channel');
    expect(() => generic.send(channel, command)).toThrow('Unsupported IPC channel');
    expect(() => generic.on(channel, vi.fn())).toThrow('Unsupported IPC channel');
    expect(invoke).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    invoke.mockRejectedValueOnce(new Error('/private/ledger.json'));
    expect(await collaboration.readStandaloneBatchProgress(command)).toEqual(denied);
  });

  it.each([
    { action: 'itemQuestion', definitionId: 'drawings', runId: 'run', workItemId: 'run:parent',
      itemId: 'item-' + 'a'.repeat(64), attemptId: 'attempt' },
    { action: 'answerItemQuestion', definitionId: 'drawings', runId: 'run', workItemId: 'run:parent',
      itemId: 'item-' + 'a'.repeat(64), attemptId: 'attempt', questionId: 'question', answer: '好' },
    { action: 'advance', definitionId: 'drawings', runId: 'run' },
    { action: 'retrySummary', definitionId: 'drawings', runId: 'run', workItemId: 'run:reporter',
      operationId: 'retry-1', expectedRunRevision: 68, expectedWorkItemRevision: 3 },
  ])('keeps $action on the dedicated batch bridge and treats a lost receipt as uncertain', async command => {
    const api = await loadPreloadApi();
    const collaboration = api['collaboration'] as { dispatchStandaloneBatch(command: unknown): Promise<unknown> };
    const generic = api['ipcRenderer'] as ElectronBridge['ipcRenderer'];
    const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
    const result = { status: 'accepted', definitionId: 'drawings', runId: 'run', definitionVersion: 1 };
    invoke.mockResolvedValueOnce(result);
    expect(await collaboration.dispatchStandaloneBatch(command)).toEqual(result);
    expect(invoke).toHaveBeenCalledWith(channel, command);
    await expect(generic.invoke(channel, command)).rejects.toThrow('Unsupported IPC channel');
    expect(() => generic.send(channel, command)).toThrow('Unsupported IPC channel');
    expect(() => generic.on(channel, vi.fn())).toThrow('Unsupported IPC channel');
    expect(invoke).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    invoke.mockRejectedValueOnce(new Error('/private/ledger.json'));
    expect(await collaboration.dispatchStandaloneBatch(command)).toEqual({ status: 'uncertain' });
  });

  it('ACB.11-C7 uses only the dedicated command bridge for capabilities, publish and launchable definitions', async () => {
    const api = await loadPreloadApi();
    const { dispatchStandaloneBatch } = api['collaboration'] as { dispatchStandaloneBatch(command: unknown): Promise<unknown> };
    const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
    for (const command of [{ action: 'capabilities' }, { action: 'launchable' }, { action: 'publish', id: 'flow' }]) {
      invoke.mockRejectedValueOnce(new Error('lost'));
      expect(await dispatchStandaloneBatch(command)).toEqual({ status: 'uncertain' });
      expect(invoke).toHaveBeenLastCalledWith(channel, command);
    }
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('ACB.11-C5 keeps item history and resumption on the batch bridge without retrying a lost reply', async () => {
    const api = await loadPreloadApi();
    const { dispatchStandaloneBatch } = api['collaboration'] as {
      dispatchStandaloneBatch(...args: unknown[]): Promise<unknown>;
    };
    const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
    const query = { definitionId: 'd', runId: 'r', workItemId: 'r:w', itemId: 'item-' + 'a'.repeat(64) };
    const target = { ...query, attemptId: 'a', operationId: 'op', expectedItemRevision: 3 };
    const queued = { ...query, status: 'queued', revision: 12, itemRevision: 4 };
    const read = { action: 'itemHistory', ...query };
    const retry = { action: 'retryItem', ...target };
    const supply = { action: 'supplementItem', ...target, note: '厚度为三毫米', reference: 'dimensions' };
    for (const [command, reply] of [[read, { status: 'unavailable' }], [retry, queued], [supply, queued]]) {
      invoke.mockResolvedValueOnce(reply);
      expect(await dispatchStandaloneBatch(command)).toEqual(reply);
      expect(invoke).toHaveBeenLastCalledWith(channel, command);
    }
    expect(await dispatchStandaloneBatch(supply, { userId: 'default' })).toEqual({ status: 'rejected', code: 400 });
    invoke.mockRejectedValueOnce(new Error('/private/ledger.json'));
    expect(await dispatchStandaloneBatch(retry)).toEqual({ status: 'uncertain' });
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it('exposes the ontology cross-package invoke method with a precise channel', async () => {
    const api = await loadPreloadApi();
    const ontologyCrossPackage = api['ontologyCrossPackage'] as {
      invoke: (request: unknown) => Promise<unknown>;
    };

    await ontologyCrossPackage.invoke({ requestId: 'request-1', nested: undefined });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.ONTOLOGY_CROSS_PACKAGE_INVOKE,
      { requestId: 'request-1' }
    );
  });

  it('exposes canonical authoring and serializes Date values for IPC', async () => {
    const api = await loadPreloadApi();
    const authoring = api['canonicalOntologyAuthoring'] as {
      execute: (request: unknown) => Promise<unknown>;
    };

    await authoring.execute({
      type: 'domain.create',
      value: { createdAt: new Date('2026-09-27T00:00:00.000Z') },
    });

    expect(invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.ONTOLOGY_CANONICAL_AUTHORING_EXECUTE,
      { type: 'domain.create', value: { createdAt: '2026-09-27T00:00:00.000Z' } }
    );
  });

  it('allowlists project task events to the precise channel and reuses duplicate subscriptions', async () => {
    const api = await loadPreloadApi();
    const ontologyCrossPackage = api['ontologyCrossPackage'] as {
      subscribeProjectTasks: (projectId: string, listener: (event: unknown) => void) => () => void;
    };
    const firstListener = vi.fn();
    const secondListener = vi.fn();

    const releaseFirst = ontologyCrossPackage.subscribeProjectTasks('project-1', firstListener);
    const releaseSecond = ontologyCrossPackage.subscribeProjectTasks('project-1', secondListener);

    expect(on).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith(
      IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_EVENT,
      expect.any(Function),
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_SUBSCRIBE,
      'project-1',
    );

    const eventListener = on.mock.calls[0]?.[1] as (event: unknown, value: unknown) => void;
    const update = { hostId: 'host-1', sequence: 1, projectId: 'project-1', taskId: 'task-1', revision: 2, kind: 'task_runtime' };
    eventListener({}, { projectId: 'project-1', payload: update });
    eventListener({}, { projectId: 'project-2', payload: update });
    expect(firstListener).toHaveBeenCalledWith(update);
    expect(secondListener).toHaveBeenCalledWith(update);
    expect(firstListener).toHaveBeenCalledTimes(1);

    releaseFirst();
    expect(invoke).toHaveBeenCalledTimes(1);
    releaseSecond();
    expect(invoke).toHaveBeenLastCalledWith(
      IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_UNSUBSCRIBE,
      'project-1',
    );
    expect(removeListener).toHaveBeenCalledWith(
      IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_EVENT,
      eventListener,
    );
  });
});
