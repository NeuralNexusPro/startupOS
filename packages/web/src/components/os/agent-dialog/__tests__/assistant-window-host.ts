import {
  assistantTurnRef, assistantWindowFailure, type AssistantStreamItemV1, type AssistantTurnV1,
  type AssistantWindowRequestV1, type AssistantWindowSessionV1,
} from '@originos/core/lib/integrations/electron';
import { SessionManager } from '@originos/core/lib/integrations/pi-agent/hooks';
import { vi } from 'vitest';

import type { SessionHistoryItem } from '../AgentSessionSidebar';

type Request = AssistantWindowRequestV1;
type Listener = (value: unknown) => void;
type Hook = (request: Request) => unknown;

export function historyItem(sessionId: string, messageCount = 0, summary = sessionId): SessionHistoryItem {
  return { sessionId, messageCount, summary, createdAt: 1, updatedAt: 2 };
}

export function task(sessionId: string, patch: Record<string, unknown> = {}) {
  return {
    version: 1, sessionId,
    execution: {
      schemaVersion: 1, bridgeEpoch: 1, expectedRevision: 0, expectedCursor: null, status: 'idle',
      updatedAt: '2026-12-24', ...patch,
    },
  };
}

export function receipt(target: AssistantTurnV1, state = 'completed', saved = true) {
  return { ...assistantTurnRef(target), kind: 'chat' as const, state, saved };
}

/** Exercise the real store, SessionManager, stream filtering and V1 response checks. */
export function assistantHost(rows: SessionHistoryItem[]) {
  const calls: Request[] = [];
  const streams = new Set<Listener>();
  const watches = new Set<Listener>();
  const hooks = new Map<Request['op'], Hook>();
  const snapshots = new Map<string, Partial<AssistantWindowSessionV1>>();
  const windowId = 'test-window';
  const listen = (listeners: Set<Listener>) => (listener: Listener): (() => void) => {
    listeners.add(listener);
    return (): void => { listeners.delete(listener); };
  };
  const result = (request: Request, data: unknown) => ({
    version: 1, success: true, op: request.op, timestamp: new Date().toISOString(),
    requestId: request.requestId, windowId, data,
  });
  const invoke = async (request: Request): Promise<unknown> => {
    calls.push(request);
    const hook = hooks.get(request.op);
    if (hook) {
      return hook(request);
    }
    const success = (data: unknown) => result(request, data);
    switch (request.op) {
      case 'issue': return success({ ...request.scope, windowId, windowToken: 'test-token' });
      case 'list': return success({
        count: rows.length, sessions: rows.map(item => ({ ...item, projectId: request.window.projectId })),
      });
      case 'create':
      case 'restore': {
        const { sessionId, window: { projectId, entryType, entryId } } = request;
        if (request.op === 'create') {
          rows.unshift(historyItem(sessionId, 0, '新会话'));
        }
        return success({
          sessionId, contractVersion: 1, projectContext: { projectId, entryType, entryId },
          runtime: { restored: request.op === 'restore', resumable: true },
          messages: [], workingDirectory: '/actual/agent', ...snapshots.get(sessionId),
        });
      }
      case 'bind': return success({ sessionId: request.sessionId, execution: null });
      case 'select': return success({ sessionId: request.sessionId, execution: null, selectionSeq: request.selectionSeq });
      case 'task-watch':
      case 'task-get': return success(task(request.sessionId));
      case 'send': return success(receipt(request, 'accepted', false));
      case 'answer': return success(receipt(request.target, 'running', false));
      case 'stop': return success(receipt(request.target, 'stopped'));
      case 'status': return success(receipt(request.target));
      case 'release': return success({ sessionId: request.sessionId, released: true });
      case 'delete':
        rows.splice(rows.findIndex(row => row.sessionId === request.sessionId), 1);
        return success({ sessionId: request.sessionId, deleted: true });
      case 'preflight': return success({ closeId: 'close', revision: 1, executions: [] });
      case 'cancel': return success({ closeId: request.closeId, revision: request.revision, outcome: 'cancelled' });
      case 'confirm':
      case 'retry': return success({ closeId: request.closeId, revision: request.revision, outcome: 'closed' });
      default: return assistantWindowFailure('UNAVAILABLE');
    }
  };
  vi.stubGlobal('electron', {
    isElectron: true, assistantWindow: { invoke, onEvent: listen(streams), onTask: listen(watches) },
  });
  function requests<T extends Request['op']>(op: T): AssistantWindowRequestV1<T>[] {
    return calls.filter((req): req is AssistantWindowRequestV1<T> => req.op === op);
  }
  function emit(turn: AssistantTurnV1, ...events: AssistantStreamItemV1[]): void {
    const frame = { ...assistantTurnRef(turn), version: 1, windowId, type: 'batch_events', events };
    streams.forEach(listener => listener(frame));
  }
  function finish(turn: AssistantTurnV1, content: string): void {
    emit(turn, { type: 'done', data: { content } }, {
      type: 'settled', data: { ...assistantTurnRef(turn), kind: 'chat', state: 'completed', saved: true },
    });
  }
  function notify(snapshot: ReturnType<typeof task>): void {
    watches.forEach(listener => listener({
      type: 'agent_task_runtime_state', windowId, version: 1, sessionId: snapshot.sessionId, snapshot,
    }));
  }
  return { calls, requests, hooks, result, streams, watches, snapshots, emit, finish, notify };
}

// OS.25 presentation unit tests inject isolated tool events without making a model request.
export function capturePresentation() {
  const listeners = new Set<Parameters<SessionManager['subscribeEvents']>[0]>();
  vi.spyOn(SessionManager.prototype, 'subscribeEvents').mockImplementation(listener => {
    listeners.add(listener);
    return (): void => { listeners.delete(listener); };
  });
  return (id: string, event: Parameters<Parameters<SessionManager['subscribeEvents']>[0]>[1]): void =>
    listeners.forEach(listener => listener(id, event));
}
