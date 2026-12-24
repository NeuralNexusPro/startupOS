import {
  parseSessionPresentationAction, validateSessionPresentationNavigation,
  type SessionPresentationAction, type SessionPresentationArtifactView,
} from '@originos/core/lib/features/agent/presentation';
import { isElectron } from '@originos/core/lib/integrations/electron/env';

import type {
  StandaloneWorkerSessionEvent, StandaloneWorkerSessionQuery, StandaloneWorkerSessionResult,
} from '@originos/core/modules/collaboration-runtime/facade';

type Page = Extract<StandaloneWorkerSessionResult, { status: 'available' }>;
type ExecutionSession = Page['executionSession'];
export type WorkerSessionScope = Page['scope'];
export type WorkerSessionEvent = StandaloneWorkerSessionEvent;
export type WorkerSessionPreview = SessionPresentationAction & { view: SessionPresentationArtifactView };

/** Agent and session expectations are local checks only. Never forward them to either host. */
export interface WorkerSessionSelection extends WorkerSessionScope {
  readonly agentId: string;
  readonly agentType: ExecutionSession['agentType'];
  readonly expectedSessionId?: string;
}

interface WorkerSessionSnapshot {
  readonly scope: WorkerSessionScope;
  readonly events: readonly WorkerSessionEvent[];
  readonly nextCursor: number;
  readonly truncated: boolean;
  readonly executionSession?: ExecutionSession;
  readonly preview?: WorkerSessionPreview;
  readonly lastUpdatedAt?: number;
}

export type WorkerSessionState = WorkerSessionSnapshot & (
  | { readonly status: 'loading'; readonly error?: never; readonly disconnectedAt?: never }
  | { readonly status: 'available'; readonly executionSession: ExecutionSession; readonly lastUpdatedAt: number;
      readonly error?: never; readonly disconnectedAt?: never }
  | { readonly status: 'disconnected'; readonly error: 'disconnected'; readonly disconnectedAt: number }
  | { readonly status: 'unavailable'; readonly error: 'unavailable' | 'mismatch'; readonly disconnectedAt?: never }
);
export type WorkerSessionError = NonNullable<WorkerSessionState['error']>;

export interface WorkerSessionReader {
  /** Replaces this viewer's selection. The returned cleanup affects only this subscription. */
  subscribe(selection: WorkerSessionSelection, onState: (state: WorkerSessionState) => void): () => void;
  reconnect(): void;
  cancel(): void;
}

interface DesktopReader {
  readStandaloneWorkerSession(query: StandaloneWorkerSessionQuery): Promise<StandaloneWorkerSessionResult>;
}

const POLL_MS = 3000;
const TIMEOUT_MS = 15000;
const MAX_EVENTS = 200;
const MAX_TEXT = 4096;
const unavailable = { status: 'unavailable' } as const;

async function readPage(
  desktop: boolean, scope: WorkerSessionScope, after: number, signal: AbortSignal,
): Promise<StandaloneWorkerSessionResult | 'disconnected'> {
  if (desktop) {
    try {
      const bridge = (window as Window & { electron?: { collaboration?: DesktopReader } }).electron?.collaboration;
      const result = await bridge?.readStandaloneWorkerSession({ ...scope, after });
      return result?.status === 'available' ? result : unavailable;
    } catch {
      return unavailable;
    }
  }

  const { definitionId, runId, workItemId, attemptId, itemId } = scope;
  const params = new URLSearchParams({ definitionId, runId, workItemId, attemptId, after: String(after) });
  if (itemId !== undefined) { params.set('itemId', itemId); }
  try {
    const response = await fetch(`/api/collaboration/task-board/worker-session?${params}`, {
      method: 'GET', cache: 'no-store', redirect: 'manual', signal,
    });
    if (!response.ok && response.status < 500) { return unavailable; }
    const result = await response.json().catch(() => null) as StandaloneWorkerSessionResult | null;
    if (!response.ok && result?.status !== 'unavailable') { return 'disconnected'; }
    return result?.status === 'available' ? result : unavailable;
  } catch {
    return 'disconnected';
  }
}

function matches(page: Page, scope: WorkerSessionSelection, sessionId?: string): boolean {
  const { scope: actual, executionSession: session } = page;
  return actual?.definitionId === scope.definitionId && actual.runId === scope.runId
    && actual.workItemId === scope.workItemId && actual.attemptId === scope.attemptId && actual.itemId === scope.itemId
    && session?.status === 'available' && session.attemptId === scope.attemptId && session.itemId === scope.itemId
    && session.agentId === scope.agentId && session.agentType === scope.agentType
    && typeof session.sessionId === 'string' && !!session.sessionId.trim() && session.sessionId !== scope.runId
    && (sessionId === undefined || session.sessionId === sessionId);
}

function previewFor(
  event: Extract<WorkerSessionEvent, { type: 'tool' }>, session: ExecutionSession,
): WorkerSessionPreview | undefined {
  const { presentation, toolCallId, toolName } = event;
  if (event.state !== 'completed' || presentation?.source?.sessionId !== session.sessionId) { return; }
  const parsed = parseSessionPresentationAction({ presentationAction: presentation }, {
    sessionId: session.sessionId, toolCallId, toolName,
  });
  if (parsed.status !== 'valid' || parsed.action.view.kind !== 'artifact') { return; }
  const { view } = parsed.action;
  const route = `/api/sandbox/apps/agents/${encodeURIComponent(session.agentId)}/viewer`;
  if (view.url !== undefined) {
    if (!view.url.startsWith(`${route}?`) || view.url.includes('#')) { return; }
    const params = new URLSearchParams(view.url.slice(route.length + 1));
    const allowed = new Map([
      ['project', view.artifact.projectId], ['build', view.artifact.buildId],
      ['artifact', view.artifact.artifactId], ['session', session.sessionId],
    ]);
    for (const [key, value] of params) {
      if (params.getAll(key).length !== 1 || allowed.get(key) !== value) { return; }
    }
  }
  const navigation = validateSessionPresentationNavigation(parsed.action, {
    currentOrigin: window.location.origin, sameOriginRoutes: [route], loopbackServices: [], workspaceEntries: [],
  });
  return navigation.ok ? { ...parsed.action, view } : undefined;
}

/** Keep only public event fields. A bad optional receipt must not hide the authorized transcript. */
function publicEvent(event: WorkerSessionEvent, session: ExecutionSession): WorkerSessionEvent | undefined {
  const { sequence, timestamp } = event;
  if (!Number.isFinite(timestamp)) { return; }
  if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
    return { type: 'message', sequence, timestamp, role: 'assistant', content: event.content.slice(0, MAX_TEXT) };
  }
  if (event.type !== 'tool' || typeof event.toolCallId !== 'string' || typeof event.toolName !== 'string'
    || !['started', 'working', 'completed', 'failed'].includes(event.state)) { return; }
  const { toolCallId, toolName, state } = event;
  const presentation = previewFor(event, session);
  return { type: 'tool', sequence, timestamp, toolCallId, toolName, state, ...(presentation ? { presentation } : {}) };
}

function hasPreview(event: WorkerSessionEvent): event is WorkerSessionEvent & { presentation: WorkerSessionPreview } {
  return event.type === 'tool' && event.presentation?.view.kind === 'artifact';
}

function newEvents(after: number, page: Page): WorkerSessionEvent[] | undefined {
  const { executionSession, nextCursor } = page;
  if (!Array.isArray(page.events) || typeof page.truncated !== 'boolean'
    || !Number.isSafeInteger(nextCursor) || nextCursor < after) { return; }
  const fresh = new Map<number, WorkerSessionEvent>();
  for (const event of page.events) {
    if (!Number.isSafeInteger(event?.sequence) || event.sequence < 1 || event.sequence > nextCursor) { return; }
    if (event.sequence <= after || fresh.has(event.sequence)) { continue; }
    const projected = publicEvent(event, executionSession);
    if (!projected) { return; }
    fresh.set(event.sequence, projected);
  }
  if (nextCursor !== after && !fresh.has(nextCursor)) { return; }
  return Array.from(fresh.values()).sort((a, b) => a.sequence - b.sequence);
}

function mergePage(previous: WorkerSessionState, page: Page): WorkerSessionState | undefined {
  const fresh = newEvents(previous.nextCursor, page);
  if (!fresh) { return; }
  const { executionSession, nextCursor } = page;
  const merged = fresh.length ? [...previous.events, ...fresh] : previous.events;
  const events = merged.length > MAX_EVENTS ? merged.slice(-MAX_EVENTS) : merged;
  const preview = events.findLast(hasPreview)?.presentation;
  return {
    scope: previous.scope, status: 'available', executionSession, events, nextCursor, lastUpdatedAt: Date.now(),
    truncated: previous.truncated || page.truncated || merged.length > MAX_EVENTS,
    ...(preview ? { preview } : {}),
  };
}

/** One reader per viewer. The host has no subscription or cancellation side effects. */
export function createWorkerSessionReader(): WorkerSessionReader {
  let active: Pick<WorkerSessionReader, 'cancel' | 'reconnect'> | undefined;
  return {
    cancel: () => active?.cancel(),
    reconnect: () => active?.reconnect(),
    subscribe(selection, onState): () => void {
      active?.cancel();
      const { definitionId, runId, workItemId, attemptId, itemId, agentId, agentType, expectedSessionId } = selection;
      const scope = Object.freeze({ definitionId, runId, workItemId, attemptId, ...(itemId === undefined ? {} : { itemId }) });
      const binding = { ...scope, agentId, agentType };
      const empty = { scope, events: [], nextCursor: 0, truncated: false };
      let state: WorkerSessionState = { ...empty, status: 'loading' };
      const desktop = isElectron() || /\bElectron\//i.test(navigator.userAgent);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pending: AbortController | undefined;

      function cancel(): void {
        if (active?.cancel !== cancel) { return; }
        active = undefined;
        clearTimeout(timer);
        pending?.abort();
        state = { ...empty, status: 'loading' };
      }

      function disconnected(): void {
        pending = undefined;
        timer = setTimeout(poll, POLL_MS);
        if (state.status === 'disconnected') { return; }
        state = { ...state, status: 'disconnected', disconnectedAt: Date.now(), error: 'disconnected' };
        onState(state);
      }

      async function poll(): Promise<void> {
        if (active?.cancel !== cancel || pending) { return; }
        clearTimeout(timer);
        const request = new AbortController();
        pending = request;
        timer = setTimeout(() => { request.abort(); disconnected(); }, TIMEOUT_MS);
        const page = await readPage(desktop, scope, state.nextCursor, request.signal);
        // IPC and a fetch already parsing its body can still resolve after cancellation.
        if (request.signal.aborted) { return; }
        clearTimeout(timer);
        pending = undefined;
        if (page === 'disconnected') { disconnected(); return; }
        const expected = state.executionSession?.sessionId ?? expectedSessionId;
        const next = page?.status === 'available' && matches(page, binding, expected)
          ? mergePage(state, page) : undefined;
        if (!next) {
          cancel();
          onState({ ...empty, status: 'unavailable', error: page?.status === 'available' ? 'mismatch' : 'unavailable' });
          return;
        }
        const changed = state.status !== 'available' || next.nextCursor !== state.nextCursor || next.truncated !== state.truncated;
        state = next;
        timer = setTimeout(poll, POLL_MS);
        if (changed) { onState(state); }
      }

      active = { cancel, reconnect: (): void => { if (state.status === 'disconnected') { void poll(); } } };
      onState(state);
      void poll();
      return cancel;
    },
  };
}
