import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentSession, SessionListItem } from '../../../../types/agent';
import { ObservationPolicyResolver } from '../../../../modules/memory-core';
import { getAgentsDataDir, getDataRoot } from '../../../paths';
import type { AssistantRuntimeReservation } from '../../../integrations/pi-agent/agent-manager';
import {
  assistantTurnRef, assistantWindowFailure, assistantWindowSuccess, parseAssistantWindowRequest,
  type AssistantWindowDataV1,
  type AssistantWindowIdentityV1, type AssistantWindowRequestV1, type AssistantWindowResponseV1,
  type AssistantWindowScopeV1,
} from '../../../integrations/pi-agent/assistant-window';
import {
  assertSessionOwnership, createRestoreAgentSessionResult, RestoreAgentSessionError,
} from '../../../integrations/pi-agent/session-restore';
import { isAgentTaskRuntimePersistenceV1 } from '../../../integrations/pi-agent/task-runtime';
import { agentManager } from '../runtime';
import { agentSessionService } from '../session-service';
import { AssistantWindowClose, sameTurn } from './assistant-window-close';
import { AssistantWindowSession, type AssistantWindowOptions, requireWindow, safeEnd, WindowError } from './assistant-window-session';
import { displayToolResult } from './assistant-window-stream';
import { AssistantWindowTurn } from './assistant-window-turn';

export type { AssistantWindowOptions } from './assistant-window-session';
export interface AssistantNativeHost {
  kind: 'electron';
  nativeWindowId: number | string;
  instanceId: string;
  scope: AssistantWindowScopeV1;
}
export type AssistantWindowHost = AssistantNativeHost | {
  kind: 'web';
  visitorId: string;
  scope: AssistantWindowScopeV1;
};

type Owned = Exclude<AssistantWindowRequestV1, { op?: 'issue' }>;
type Start = AssistantWindowRequestV1<'send' | 'task-create' | 'task-control'>;
interface WindowState {
  identity: AssistantWindowIdentityV1;
  host: AssistantWindowHost;
  sessions: Map<string, AssistantWindowSession>;
  pending: Set<Promise<unknown>>;
  close: AssistantWindowClose;
  selected?: string;
  sequence: number;
  destroyed: boolean;
  issueId: string;
}

function segment(value: string): boolean {
  return typeof value === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,159}$/u.test(value)
    && !value.endsWith('.') && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}

function key(id: string) { return id.normalize('NFC').toLowerCase(); }

function sameScope(a: AssistantWindowScopeV1, b: AssistantWindowScopeV1): boolean {
  return a.entryType === 'agent' && b.entryType === 'agent' && a.entryId === a.projectId
    && a.entryId === b.entryId && b.projectId === a.projectId && segment(a.entryId);
}

function sameHost(a: AssistantWindowHost, b: AssistantWindowHost): boolean {
  if (!sameScope(a.scope, b.scope)) return false;
  return a.kind === 'web' ? b.kind === 'web' && a.visitorId === b.visitorId
    : b.kind === 'electron' && a.nativeWindowId === b.nativeWindowId && a.instanceId === b.instanceId;
}

function validateSession(session: AgentSession, scope: AssistantWindowScopeV1, id: string) {
  requireWindow(session.sessionId === id && (['assistant', 'agent'].includes(session.agentType)
    || (session.agentType === 'generic' && session.projectContext?.entryType === 'agent')), 'OWNERSHIP_MISMATCH');
  assertSessionOwnership(session, { entryId: scope.entryId, entryType: scope.entryType, projectId: scope.projectId, sessionId: id });
  if (session.taskRuntime !== undefined) requireWindow(isAgentTaskRuntimePersistenceV1(session.taskRuntime), 'CORRUPT_SESSION');
}

function fingerprint(request: Start) {
  return createHash('sha256').update(JSON.stringify({ ...request, window: undefined })).digest('hex');
}

const timeout = 15_000;

class AssistantWindowService {
  private windows = new Map<string, WindowState>();
  private owners = new Map<string, { window: WindowState; reservation: AssistantRuntimeReservation }>();
  private legacy = new Map<string, number>();
  private releases = new Map<AssistantWindowSession, Promise<void>>();

  /** Filter old list APIs as well as direct get, send, stop, destroy, task and delete paths. */
  isManaged(sessionId: string): boolean {
    // Legacy window cleanup can resolve another session by project. Only the item host may release it.
    return typeof sessionId === 'string' && (this.owners.has(key(sessionId)) || agentManager.hasItemReservation(sessionId));
  }

  /** Hold across the entire legacy operation (including a live stream), release in finally. */
  acquireLegacy(sessionId: string): (() => void) | null {
    if (!segment(sessionId) || this.isManaged(sessionId)) return null;
    const id = key(sessionId);
    this.legacy.set(id, (this.legacy.get(id) ?? 0) + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const count = (this.legacy.get(id) ?? 1) - 1;
      if (count) this.legacy.set(id, count);
      else this.legacy.delete(id);
    };
  }

  /** Host identity and callbacks must be derived by the host, never spread from the request. */
  async handle(host: AssistantWindowHost, input: unknown, options: AssistantWindowOptions = {}): Promise<AssistantWindowResponseV1> {
    try {
      const request = parseAssistantWindowRequest(input);
      if (!request) return assistantWindowFailure(input && typeof input === 'object' && 'version' in input
        && input.version !== 1 ? 'VERSION_MISMATCH' : 'INVALID_REQUEST');
      requireWindow(host && host.scope && sameScope(host.scope, request.op === 'issue' ? request.scope : request.window),
        'OWNERSHIP_MISMATCH');
      requireWindow(host.kind === 'web' ? host.visitorId?.trim()
        : host.kind === 'electron' && host.nativeWindowId && host.instanceId?.trim(), 'OWNERSHIP_MISMATCH');
      if (request.op === 'issue') return assistantWindowSuccess(request, this.issue(host, request));
      const window = this.windows.get(request.window.windowId);
      requireWindow(window && !window.destroyed && window.identity.windowToken === request.window.windowToken, 'WINDOW_EXPIRED');
      requireWindow(sameHost(window.host, host), 'OWNERSHIP_MISMATCH');
      const data = await this.invoke(window, request, options);
      return assistantWindowSuccess(request, data);
    } catch (error) {
      if (error instanceof WindowError || error instanceof RestoreAgentSessionError) {
        return assistantWindowFailure(error.code, ['SESSION_BUSY', 'RELEASE_FAILED', 'STOP_TIMEOUT', 'SAVE_FAILED',
          'RESTORE_FAILED', 'CLOSE_CHANGED', 'STOP_FAILED'].includes(error.code));
      }
      return assistantWindowFailure('INTERNAL_ERROR', true);
    }
  }

  private issue(host: AssistantWindowHost, request: AssistantWindowRequestV1<'issue'>) {
    const existing = [...this.windows.values()].find(w => sameHost(w.host, host)
      && (host.kind === 'electron' || w.issueId === request.requestId));
    if (existing) {
      requireWindow(!existing.destroyed && existing.issueId === request.requestId, 'WINDOW_CONFLICT');
      return { ...existing.identity };
    }
    if (host.kind === 'electron') requireWindow(![...this.windows.values()].some(w =>
      w.host.kind === 'electron' && w.host.nativeWindowId === host.nativeWindowId), 'WINDOW_CONFLICT');
    const identity = { ...request.scope, windowId: randomUUID(), windowToken: randomUUID() };
    const sessions = new Map<string, AssistantWindowSession>();
    const window: WindowState = {
      host: { ...host, scope: { ...request.scope } }, identity, sessions, sequence: -1, pending: new Set(), destroyed: false, issueId: request.requestId,
      close: new AssistantWindowClose(sessions, session => this.commitRelease(window, session), () => this.windows.delete(identity.windowId)),
    };
    this.windows.set(identity.windowId, window);
    return { ...identity };
  }

  private async invoke(window: WindowState, request: Owned, options: AssistantWindowOptions):
    Promise<AssistantWindowDataV1[Owned['op']]> {
    const ms = options.timeoutMs ?? timeout;
    if ('sessionId' in request) requireWindow(segment(request.sessionId), 'INVALID_REQUEST');
    if ('target' in request) requireWindow(segment(request.target.sessionId), 'INVALID_REQUEST');
    if (options.signal?.aborted) throw new WindowError('DISCONNECTED');
    switch (request.op) {
      case 'preflight':
        this.checkClose(window);
        return window.close.preflight();
      case 'cancel':
      case 'confirm':
      case 'retry':
        return window.close.resolve(request, ms);
      case 'list': return this.list(window);
      case 'stop':
      case 'status':
      case 'answer': {
        const session = this.bound(window, request.target.sessionId);
        const record = session.records.get(request.target.requestId);
        requireWindow(record && sameTurn(record.execution, request.target), 'STALE_EXECUTION');
        if (request.op === 'status') return record.execution;
        if (!session.active || !sameTurn(session.active.ref, request.target)) {
          requireWindow(request.op === 'stop' && record.execution.saved, 'STALE_EXECUTION');
          return record.execution;
        }
        if (request.op === 'stop') return session.active.stop(ms);
        requireWindow(!window.close.frozen, 'WINDOW_CLOSING');
        return session.active.answer(request.toolCallId, request.content);
      }
      case 'task-get':
      case 'task-watch': {
        const session = this.bound(window, request.sessionId);
        if (request.op === 'task-watch') session.watch(options);
        return session.snapshot();
      }
    }
    requireWindow(!window.close.frozen || (request.op === 'send'
      && window.sessions.get(request.sessionId)?.records.has(request.requestId)), 'WINDOW_CLOSING');
    switch (request.op) {
      case 'restore':
      case 'create':
        return this.track(window, this.open(window, request, options));
      case 'delete':
        return this.track(window, this.remove(window, request.sessionId));
      case 'release': {
        const session = window.sessions.get(request.sessionId);
        requireWindow(session, 'OWNERSHIP_MISMATCH');
        await this.track(window, this.release(window, session));
        return { sessionId: session.id, released: true };
      }
      case 'bind': {
        const session = window.sessions.get(request.sessionId);
        requireWindow(session && !session.releasing && !session.bound, 'OWNERSHIP_MISMATCH');
        session.bound = true;
        session.pendingDisplay = undefined;
        return { sessionId: session.id, execution: session.latest ?? null };
      }
      case 'select': {
        const session = this.bound(window, request.sessionId);
        requireWindow(request.selectionSeq > window.sequence, 'STALE_SELECTION');
        window.sequence = request.selectionSeq;
        window.selected = session.id;
        return { selectionSeq: window.sequence, sessionId: session.id, execution: session.latest ?? null };
      }
      case 'send':
      case 'task-control':
      case 'task-create': return this.start(window, request, options);
    }
  }

  private track<T>(window: WindowState, promise: Promise<T>): Promise<T> {
    window.pending.add(promise);
    return promise.finally(() => window.pending.delete(promise));
  }

  private bound(window: WindowState, id: string) {
    const session = window.sessions.get(id);
    requireWindow(session?.bound && !session.releasing && this.owners.get(key(id))?.window === window, 'OWNERSHIP_MISMATCH');
    requireWindow(agentManager.getAgent(id) === session.agent, 'RESTORE_FAILED');
    return session;
  }

  private checkClose(window: WindowState): void {
    requireWindow(!window.destroyed && !window.pending.size, 'SESSION_BUSY');
    for (const session of window.sessions.values()) {
      requireWindow(this.owners.get(key(session.id))?.window === window && agentManager.getAgent(session.id) === session.agent,
        'RESTORE_FAILED');
      requireWindow(session.active || (!session.agent.isBusy() && !session.taskWriteFailed), 'SESSION_BUSY');
    }
  }

  private async start(window: WindowState, request: Start, options: AssistantWindowOptions) {
    const session = this.bound(window, request.sessionId);
    const digest = fingerprint(request);
    const previous = session.records.get(request.requestId);
    if (previous) {
      requireWindow(previous.fingerprint === digest, 'REQUEST_CONFLICT');
      // The original transport owns cancellation. A retry may read but never replace that stream.
      if (request.op === 'send') safeEnd(options);
      return request.op === 'send' ? previous.execution : session.snapshot();
    }
    requireWindow(window.selected === session.id, 'STALE_SELECTION');
    requireWindow(!session.historyIds.has(request.requestId) &&
      (request.op !== 'send' || !session.streamIds.has(request.streamId)), 'REQUEST_CONFLICT');
    if (request.op === 'task-control' && (request.action === 'stop' || request.action === 'cancel') && session.active) {
      session.checkTask(request);
      requireWindow(session.active.execution.kind === 'task', 'TASK_CONFLICT');
      const active = session.active;
      session.records.set(request.requestId, { fingerprint: digest, execution: active.execution });
      const result = await active.stop(options.timeoutMs ?? timeout, request.action === 'cancel' ? request.requestId : undefined);
      if (!result.saved) session.records.delete(request.requestId);
      requireWindow(result.saved, 'code' in result ? result.code : 'STOP_TIMEOUT');
      return session.snapshot();
    }
    requireWindow(!session.active, 'SESSION_BUSY');
    session.checkTask(request);
    // No await above admission. Closing sees even image validation and the very first file write.
    session.invalidatePreparation();
    const turn = new AssistantWindowTurn(session, request, options, digest);
    turn.start();
    if (request.op === 'send') {
      if (request.images?.length) await turn.prepared;
      if (turn.rejection) throw new WindowError(turn.rejection);
      return turn.execution;
    }
    await turn.command;
    if (turn.commandFailure) throw new WindowError(turn.commandFailure);
    return session.snapshot();
  }

  private reserve(window: WindowState, id: string) {
    const name = key(id);
    requireWindow(!this.owners.has(name) && !this.legacy.has(name), 'WINDOW_CONFLICT');
    const { entryId } = window.host.scope;
    const reservation = agentManager.reserveAssistantRuntime(id, {
      memoryOwnership: {
        ownerScope: 'agent', ownerId: entryId, userId: 'default', dataRoot: getDataRoot(),
        ownerDirectory: path.join(getAgentsDataDir(), entryId),
      },
      observationContext: new ObservationPolicyResolver().resolve({
        entryType: 'role-agent', sessionId: id, agentId: entryId,
      }),
    });
    requireWindow(reservation, 'WINDOW_CONFLICT');
    this.owners.set(name, { window, reservation });
    return reservation;
  }

  private unreserve(window: WindowState, id: string) {
    const name = key(id);
    const owner = this.owners.get(name);
    if (owner?.window !== window) return;
    owner.reservation.release();
    this.owners.delete(name);
  }

  private async open(window: WindowState, request: AssistantWindowRequestV1<'create' | 'restore'>, options: AssistantWindowOptions) {
    const id = request.sessionId;
    const scope = window.host.scope;
    // A switch can be superseded after load but before bind. No execution is possible
    // on that reservation. A subsequent restore in this same window can finish binding.
    const staged = window.sessions.get(id);
    if (request.op === 'restore' && staged?.pendingDisplay && !staged.releasing) {
      return structuredClone(staged.pendingDisplay);
    }
    const reservation = this.reserve(window, id);
    let initialized = false;
    try {
      let stored = await agentSessionService.getSession(id, scope.projectId);
      if (request.op === 'create') {
        requireWindow(!stored, 'REQUEST_CONFLICT');
        const launch = options.launch;
        requireWindow(launch, 'UNAVAILABLE');
        initialized = true;
        const result = await reservation.initialize(() =>
          launch({ sessionId: id, entryType: 'agent', entryId: scope.entryId, isWindowBound: true }));
        requireWindow(result.success && result.sessionId === id && result.projectId === scope.projectId
          && result.entryType === 'agent' && result.entryId === scope.entryId, 'RESTORE_FAILED');
        stored = await agentSessionService.getSession(id, scope.projectId);
      }
      requireWindow(stored, 'NOT_FOUND');
      validateSession(stored, scope, id);
      const projection = createRestoreAgentSessionResult(stored, { entryId: scope.entryId, entryType: scope.entryType, projectId: scope.projectId, sessionId: id });
      const directory = reservation.cognition.memoryOwnership.ownerDirectory;
      // Never install private modules or read images from an arbitrary persisted/renderer path.
      requireWindow(!projection.workingDirectory || path.resolve(projection.workingDirectory) === directory, 'OWNERSHIP_MISMATCH');
      const trusted = { ...stored, projectContext: { ...stored.projectContext, currentPath: directory, outputDir: undefined } };
      initialized = true;
      const agent = request.op === 'restore'
        ? await reservation.initialize(() => agentManager.getOrRestoreAgentRuntime(trusted)) : agentManager.getAgent(id);
      requireWindow(agent, 'RESTORE_FAILED');
      agentManager.pinAssistantRuntime(id, agent, reservation);
      const session = new AssistantWindowSession(window.identity.windowId, scope, id, agent, trusted, reservation);
      if (stored.taskRuntime) await session.initializeTask(trusted);
      requireWindow(!window.destroyed, 'WINDOW_EXPIRED');
      const display = {
        contractVersion: projection.contractVersion, sessionId: id, agentType: stored.agentType,
        projectContext: {
          projectId: scope.projectId, entryType: scope.entryType, entryId: scope.entryId,
          projectName: stored.projectContext.projectName, currentPath: directory,
        },
        workingDirectory: directory, messages: projection.messages.filter(m => m.role === 'assistant' || m.role === 'user'),
        toolExecutions: projection.toolExecutions?.flatMap(tool => {
          const result = displayToolResult(id, tool.toolCallId, tool.toolName, tool.result);
          return result ? [{ ...tool, result }] : [];
        }),
        runtime: projection.runtime, modelCapability: agent.getChatModelCapability(),
      };
      session.pendingDisplay = structuredClone(display);
      window.sessions.set(id, session);
      return display;
    } catch (error) {
      if (initialized) agentManager.removeAgent(id);
      this.unreserve(window, id);
      if (error instanceof RestoreAgentSessionError || error instanceof WindowError) throw error;
      throw new WindowError('RESTORE_FAILED');
    }
  }

  private async list(window: WindowState) {
    const { scope } = window.host;
    const items = await agentSessionService.listSessions(scope.projectId);
    const sessions: SessionListItem[] = [];
    // The sidecar has no entryType/entryId. Check ownership before returning even a title.
    for (let index = 0; index < items.length; index += 16) {
      const batch = await Promise.all(items.slice(index, index + 16).map(async item => {
        if (!segment(item.sessionId) || item.projectId !== scope.projectId) return;
        const owner = this.owners.get(key(item.sessionId))?.window;
        if (owner && owner !== window) return;
        const stored = await agentSessionService.getSession(item.sessionId, scope.projectId, { skipLlmConfigBackfill: true });
        if (!stored) return;
        try { validateSession(stored, scope, item.sessionId); } catch { return; }
        return item;
      }));
      for (const item of batch) if (item) sessions.push(item);
    }
    requireWindow(!window.destroyed && this.windows.has(window.identity.windowId), 'WINDOW_EXPIRED');
    const visible = sessions.filter(item => !this.isManaged(item.sessionId) || this.owners.get(key(item.sessionId))?.window === window);
    return { sessions: visible, count: visible.length };
  }

  private async remove(window: WindowState, id: string) {
    const session = window.sessions.get(id);
    if (!session) this.reserve(window, id);
    else {
      requireWindow(!session.active && !session.releasing && !session.question, 'SESSION_BUSY');
      session.releasing = true;
    }
    try {
      const stored = await agentSessionService.getSession(id, window.host.scope.projectId);
      requireWindow(stored, 'NOT_FOUND');
      validateSession(stored, window.host.scope, id);
      requireWindow(!['planning', 'running', 'waiting_user'].includes(stored.taskRuntime?.execution.status ?? ''), 'SESSION_BUSY');
      if (session) await this.release(window, session, true);
      requireWindow(await agentSessionService.deleteSession(id, window.host.scope.projectId), 'NOT_FOUND');
      return { sessionId: id, deleted: true as const };
    } finally {
      if (!window.sessions.has(id)) this.unreserve(window, id);
      else if (session) session.releasing = false;
    }
  }

  private async release(window: WindowState, session: AssistantWindowSession, deleting = false) {
    requireWindow(!session.active, 'SESSION_BUSY');
    const pending = this.releases.get(session);
    if (pending) return pending;
    requireWindow(!session.releasing || deleting, 'SESSION_BUSY');
    session.releasing = true;
    const work = (async () => {
      try {
        await session.prepareRelease();
        requireWindow(session.canRelease(), 'RELEASE_FAILED');
        this.commitRelease(window, session, deleting);
      } catch {
        session.releasing = false;
        throw new WindowError('RELEASE_FAILED');
      } finally { this.releases.delete(session); }
    })();
    this.releases.set(session, work);
    return work;
  }

  private commitRelease(window: WindowState, session: AssistantWindowSession, deleting = false): void {
    session.releasing = true;
    requireWindow(agentManager.commitAssistantRelease(session.id, session.agent), 'RELEASE_FAILED');
    window.sessions.delete(session.id);
    if (window.selected === session.id) window.selected = undefined;
    if (!deleting) this.unreserve(window, session.id);
    for (const dispose of session.watchers) dispose();
  }

  /** Main process only. Pass the verified host for a single close, omit it for app exit. */
  prepareNativeClose(host?: AssistantNativeHost) {
    const windows = [...this.windows.values()].filter(w => w.host.kind === 'electron' && (!host || sameHost(w.host, host)));
    if (host && !windows.length) {
      requireWindow(![...this.windows.values()].some(w => w.host.kind === 'electron'
        && w.host.nativeWindowId === host.nativeWindowId), 'OWNERSHIP_MISMATCH');
    }
    for (const window of windows) this.checkClose(window);
    const plans = windows.map(w => ({ w, preview: w.close.preflight() }));
    const previews = plans.map(({ w, preview }) => ({ windowId: w.identity.windowId, preview: structuredClone(preview) }));
    const finish = async (op: 'cancel' | 'confirm' | 'retry', timeoutMs = timeout) => {
      const checkWindows = () => {
        if (!host && op !== 'cancel') requireWindow([...this.windows.values()].every(w =>
          w.host.kind !== 'electron' || windows.includes(w)), 'CLOSE_CHANGED');
      };
      checkWindows();
      const remaining = plans.filter(({ w }) => this.windows.has(w.identity.windowId) && !(w.destroyed && op === 'cancel'));
      const commands = remaining.map(({ w, preview }) => {
        const request = { version: 1 as const, window: w.identity, requestId: randomUUID(),
          closeId: preview.closeId, revision: preview.revision };
        return { close: w.close, request: op === 'confirm'
          ? { ...request, op, targets: preview.executions.map(assistantTurnRef) }
          : { ...request, op } };
      });
      const results = await AssistantWindowClose.resolveAll(commands, timeoutMs, checkWindows);
      return remaining.map(({ w }, index) => ({ windowId: w.identity.windowId, result: results[index]! }));
    };
    return { previews, finish };
  }

  /** Unexpected native destruction or a verified visitor teardown. No new work can be admitted. */
  async destroy(host: AssistantWindowHost, windowId?: string, timeoutMs = timeout): Promise<void> {
    const windows = [...this.windows.values()].filter(w => sameHost(w.host, host) && (!windowId || w.identity.windowId === windowId));
    await Promise.all(windows.map(async w => {
      w.destroyed = true;
      for (const session of w.sessions.values()) for (const dispose of session.watchers) dispose();
      const preview = w.close.preflight();
      // A concurrent load or session-end hook must not defer cancellation of its siblings.
      for (const session of w.sessions.values()) {
        if (session.active && !session.active.terminal) void session.active.stop(timeoutMs);
      }
      await Promise.allSettled(w.pending);
      const confirm = (snapshot: typeof preview) => w.close.resolve({
        version: 1, op: 'confirm', window: w.identity, requestId: randomUUID(),
        closeId: snapshot.closeId, revision: snapshot.revision, targets: snapshot.executions.map(assistantTurnRef),
      }, timeoutMs);
      const result = await confirm(preview).catch((error: unknown) => {
        // A new native window invalidated the joined quit. Finish this destroyed window alone.
        if (error instanceof WindowError && error.code === 'CLOSE_CHANGED') return confirm(w.close.preflight());
        throw error;
      });
      if (result.outcome !== 'closed') {
        // Only unexpected destruction can abandon a failed receipt. Never tell a
        // normal close that an unverified process tree or a failed save succeeded.
        const drain = async () => {
          await Promise.allSettled([...w.sessions.values()].map(s => s.active?.work));
          for (const session of w.sessions.values()) {
            if (session.active) {
              await session.active.stop(timeoutMs);
              await session.active?.work;
            }
            if (!session.active) await this.release(w, session).catch(() => undefined);
            if (w.sessions.has(session.id)) {
              session.active?.dispose();
              if (agentManager.getAgent(session.id) === session.agent) agentManager.removeAgent(session.id);
              w.sessions.delete(session.id);
              this.unreserve(w, session.id);
            }
          }
          this.windows.delete(w.identity.windowId);
        };
        void drain().catch(() => undefined);
      }
    }));
  }
}

const registryKey = Symbol.for('originos.assistantWindowService.v1');
const processState = globalThis as typeof globalThis & { [registryKey]?: AssistantWindowService };
export const assistantWindowService = processState[registryKey] ??= new AssistantWindowService();
