import { contextBridge, ipcRenderer } from 'electron';

import type { AssistantWindowBridge, IpcResponse } from '@originos/core/lib/integrations/electron';
import type {
  StandaloneWorkerSessionQuery,
  StandaloneWorkerSessionResult,
} from '@originos/core/modules/collaboration-runtime/facade';
import type {
  ProjectTaskSubscriptionEvent,
  ProjectTaskSubscriptionTermination,
} from '@originos/core/lib/features/project';

import {
  IPC_CHANNELS, type StandaloneBatchCommand, type StandaloneBatchResult,
  type StandaloneBatchProgressCommand, type StandaloneBatchProgressReply,
  type StandaloneDeliverablesCommand, type StandaloneDeliverablesReply,
} from './ipc-protocol';

type IpcListener = (...args: unknown[]) => void;
type ProjectTaskListener = (
  event: ProjectTaskSubscriptionEvent | ProjectTaskSubscriptionTermination
) => void;

interface ProjectTaskDesktopEvent {
  readonly projectId: string;
  readonly payload: ProjectTaskSubscriptionEvent | ProjectTaskSubscriptionTermination;
}

function sanitizeIpcArg(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeIpcArg);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entryValue]) => entryValue !== undefined)
        .map(([key, entryValue]) => [key, sanitizeIpcArg(entryValue)])
    );
  }
  return value;
}

const projectTaskListeners = new Map<string, Set<ProjectTaskListener>>();
let releaseProjectTaskEvents: (() => void) | undefined;

function isProjectTaskDesktopEvent(value: unknown): value is ProjectTaskDesktopEvent {
  return Boolean(value)
    && typeof value === 'object'
    && typeof (value as { projectId?: unknown }).projectId === 'string'
    && Boolean((value as { payload?: unknown }).payload)
    && typeof (value as { payload?: unknown }).payload === 'object';
}

function ensureProjectTaskEventListener(): void {
  if (releaseProjectTaskEvents) return;
  const wrappedListener = (_event: Electron.IpcRendererEvent, value: unknown) => {
    if (!isProjectTaskDesktopEvent(value)) return;
    const listeners = projectTaskListeners.get(value.projectId);
    if (!listeners) return;
    for (const listener of [...listeners]) listener(value.payload);
  };
  ipcRenderer.on(IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_EVENT, wrappedListener);
  releaseProjectTaskEvents = () => {
    ipcRenderer.removeListener(IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_EVENT, wrappedListener);
    releaseProjectTaskEvents = undefined;
  };
}

function subscribeAssistant(
  channel: typeof IPC_CHANNELS.AGENT_EVENT | typeof IPC_CHANNELS.AGENT_TASK_EVENT,
  listener: (payload: unknown) => void,
): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: unknown) => {
    if (value && typeof value === 'object' && 'windowId' in value) listener(value);
  };
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

function assertGenericChannel(channel: string): void {
  if (typeof channel !== 'string' || channel === IPC_CHANNELS.COLLAB_WORKER_SESSION_READ
    || channel === IPC_CHANNELS.COLLAB_DELIVERABLES_READ
    || channel === IPC_CHANNELS.COLLAB_BATCH_PROGRESS_READ
    || channel === IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH) {
    throw new Error('Unsupported IPC channel');
  }
}

const electronApi = {
  isElectron: true,
  collaboration: {
    async readStandaloneDeliverables(command: StandaloneDeliverablesCommand): Promise<StandaloneDeliverablesReply> {
      if (arguments.length !== 1) return { status: 'unavailable' };
      try {
        return await ipcRenderer.invoke(IPC_CHANNELS.COLLAB_DELIVERABLES_READ, command);
      } catch {
        return { status: 'unavailable' };
      }
    },
    async readStandaloneBatchProgress(command: StandaloneBatchProgressCommand): Promise<StandaloneBatchProgressReply> {
      if (arguments.length !== 1) return { status: 'unavailable' };
      try {
        return await ipcRenderer.invoke(IPC_CHANNELS.COLLAB_BATCH_PROGRESS_READ, command);
      } catch {
        return { status: 'unavailable' };
      }
    },
    async dispatchStandaloneBatch(command: StandaloneBatchCommand): Promise<StandaloneBatchResult> {
      if (arguments.length !== 1) return { status: 'rejected', code: 400 };
      try {
        return await ipcRenderer.invoke(IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH, command);
      } catch {
        // A disconnected renderer cannot tell whether the main process committed the command.
        return { status: 'uncertain' };
      }
    },
    async readStandaloneWorkerSession(query: StandaloneWorkerSessionQuery): Promise<StandaloneWorkerSessionResult> {
      try {
        return await ipcRenderer.invoke(IPC_CHANNELS.COLLAB_WORKER_SESSION_READ, query);
      } catch {
        return { status: 'unavailable' };
      }
    },
  },
  assistantWindow: {
    invoke: request => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_WINDOW, sanitizeIpcArg(request)),
    onEvent: listener => subscribeAssistant(IPC_CHANNELS.AGENT_EVENT, listener),
    onTask: listener => subscribeAssistant(IPC_CHANNELS.AGENT_TASK_EVENT, listener),
  } satisfies AssistantWindowBridge,
  ipcRenderer: {
    send(channel: string, payload?: unknown) {
      assertGenericChannel(channel);
      if (payload === undefined) {
        ipcRenderer.send(channel);
        return;
      }
      ipcRenderer.send(channel, sanitizeIpcArg(payload));
    },
    async invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
      assertGenericChannel(channel);
      return ipcRenderer.invoke(channel, ...args.map(sanitizeIpcArg)) as Promise<T>;
    },
    on(channel: string, listener: IpcListener) {
      assertGenericChannel(channel);
      const wrappedListener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => {
        listener(...args);
      };
      ipcRenderer.on(channel, wrappedListener);

      return () => {
        ipcRenderer.removeListener(channel, wrappedListener);
      };
    },
  },
  ontologyCrossPackage: {
    invoke(request: unknown): Promise<IpcResponse> {
      return ipcRenderer.invoke(
        IPC_CHANNELS.ONTOLOGY_CROSS_PACKAGE_INVOKE,
        sanitizeIpcArg(request)
      ) as Promise<IpcResponse>;
    },
    subscribeProjectTasks(projectId: string, listener: ProjectTaskListener): () => void {
      if (projectId.trim().length === 0 || projectId.length > 256) {
        throw new TypeError('Invalid project ID');
      }
      const listeners = projectTaskListeners.get(projectId) ?? new Set<ProjectTaskListener>();
      const isFirstListener = listeners.size === 0;
      listeners.add(listener);
      projectTaskListeners.set(projectId, listeners);
      ensureProjectTaskEventListener();
      if (isFirstListener) {
        void ipcRenderer.invoke(IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_SUBSCRIBE, projectId);
      }

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = projectTaskListeners.get(projectId);
        current?.delete(listener);
        if (current?.size === 0) {
          projectTaskListeners.delete(projectId);
          void ipcRenderer.invoke(IPC_CHANNELS.ONTOLOGY_PROJECT_TASKS_UNSUBSCRIBE, projectId);
        }
        if (projectTaskListeners.size === 0) releaseProjectTaskEvents?.();
      };
    },
  },
  canonicalOntologyAuthoring: {
    execute(request: unknown): Promise<IpcResponse> {
      return ipcRenderer.invoke(
        IPC_CHANNELS.ONTOLOGY_CANONICAL_AUTHORING_EXECUTE,
        sanitizeIpcArg(request)
      ) as Promise<IpcResponse>;
    },
  },
};

contextBridge.exposeInMainWorld('electron', electronApi);
