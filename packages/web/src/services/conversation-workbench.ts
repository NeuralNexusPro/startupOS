import {
  parseSessionPresentationAction,
  validateSessionPresentationNavigation,
  type SessionPresentationError,
  type SessionPresentationNavigationPolicy,
} from '@originos/core/lib/features/agent/presentation';
import type { RestoreAgentSessionResult } from '@originos/core/lib/integrations/pi-agent/session-restore';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

export interface PresentationToolEndEvent {
  type: 'tool_execution_end';
  toolName: string;
  toolCallId?: string;
  result?: unknown;
  isError?: boolean;
}

interface ConsumePresentationToolEventInput {
  host: 'agent' | 'skill';
  sessionId: string;
  event: PresentationToolEndEvent;
  policy: SessionPresentationNavigationPolicy;
  replay?: boolean;
}

export type ConsumePresentationToolEventResult =
  | { status: 'ignored' }
  | { status: 'replay_ignored' }
  | { status: 'opened' | 'focused' }
  | { status: 'rejected'; error: SessionPresentationError };

export interface ReplayablePresentationToolEvent {
  sessionId: string;
  event: PresentationToolEndEvent;
  timestamp?: number;
}

export function createConversationWorkbenchPolicy(input: {
  currentOrigin: string;
  workspace?: { entryType: 'session' | 'project' | 'agent'; entryId: string; allowedRelativePaths?: readonly string[] };
}): SessionPresentationNavigationPolicy {
  return {
    currentOrigin: input.currentOrigin,
    sameOriginRoutes: ['/workspace', ...(input.workspace?.entryType === 'agent'
      ? [`/api/sandbox/apps/agents/${encodeURIComponent(input.workspace.entryId)}/viewer`] : [])],
    loopbackServices: [],
    workspaceEntries: input.workspace ? [{
      ...input.workspace,
      allowedRelativePaths: input.workspace.allowedRelativePaths ?? [''],
    }] : [],
  };
}

/** Resolve only the registered agent viewer. A page key is never a URL or a tool receipt. */
export function batchViewerRoute(agentId: string): string | undefined {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,254}$/u.test(agentId)) { return; }
  const currentOrigin = window.location.origin;
  if (!/^https?:\/\//.test(currentOrigin)) { return; }
  const policy = createConversationWorkbenchPolicy({ currentOrigin, workspace: { entryType: 'agent', entryId: agentId } });
  const route = `/api/sandbox/apps/agents/${encodeURIComponent(agentId)}/viewer`;
  const url = new URL(route, currentOrigin);
  return url.origin === currentOrigin && url.pathname === route && policy.sameOriginRoutes.includes(route) ? route : undefined;
}

// Browsers can dispatch load for HTTP errors. Our sandbox even serves the
// missing-app page as HTML with status 200.
export function loadedAgentViewer(frame: HTMLIFrameElement, url: string): boolean {
  const doc = frame.contentDocument;
  if (!doc || doc.URL !== new URL(url, window.location.origin).href
    || doc.contentType !== 'text/html' || doc.title === '暂无应用') { return false; }
  const navigation = doc.defaultView?.performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  return !navigation?.responseStatus || navigation.responseStatus < 400;
}

export function consumePresentationToolEvent(
  input: ConsumePresentationToolEventInput,
): ConsumePresentationToolEventResult {
  void input.host;
  if (input.event.isError || !input.event.toolCallId) return { status: 'ignored' };
  const parsed = parseSessionPresentationAction(input.event.result, {
    sessionId: input.sessionId,
    toolCallId: input.event.toolCallId,
    toolName: input.event.toolName,
  });
  if (parsed.status === 'absent') return { status: 'ignored' };
  if (parsed.status === 'invalid') return { status: 'rejected', error: parsed.error };
  const navigation = validateSessionPresentationNavigation(parsed.action, input.policy);
  if (!navigation.ok) return { status: 'rejected', error: navigation.error };
  if (input.replay) return { status: 'replay_ignored' };
  return { status: useConversationWorkbenchStore.getState().acceptAction(navigation.action) };
}

/**
 * Projects only valid presentation receipts from restored canonical history.
 * Validation runs in replay mode, so restoring history can never mutate/open UI state.
 */
export function getReplayablePresentationToolEvents(input: {
  host: 'agent' | 'skill';
  restoredSession: RestoreAgentSessionResult;
  policy: SessionPresentationNavigationPolicy;
}): ReplayablePresentationToolEvent[] {
  return (input.restoredSession.toolExecutions ?? []).flatMap((tool): ReplayablePresentationToolEvent[] => {
    const event: PresentationToolEndEvent = {
      type: 'tool_execution_end',
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      result: tool.result,
      isError: tool.isError,
    };
    const validation = consumePresentationToolEvent({
      host: input.host,
      sessionId: input.restoredSession.sessionId,
      event,
      policy: input.policy,
      replay: true,
    });
    if (validation.status !== 'replay_ignored') return [];
    return [{
      sessionId: input.restoredSession.sessionId,
      event,
      ...(tool.timestamp === undefined ? {} : { timestamp: tool.timestamp }),
    }];
  });
}

/** Restore only unanswered questions; a later user turn consumes earlier questions. */
export function getPendingQuestionToolEvents(
  restored: RestoreAgentSessionResult,
): ReplayablePresentationToolEvent[] {
  const lastUserTimestamp = restored.messages.reduce((latest, message) =>
    message.role === 'user' ? Math.max(latest, message.timestamp ?? latest) : latest, -Infinity);
  return (restored.toolExecutions ?? []).filter(tool =>
    tool.toolName === 'ask_user_question' && !tool.isError &&
    tool.timestamp !== undefined && tool.timestamp > lastUserTimestamp,
  ).slice(-1).map(tool => ({
    sessionId: restored.sessionId,
    timestamp: tool.timestamp,
    event: {
      type: 'tool_execution_end',
      toolCallId: tool.toolCallId,
      toolName: tool.toolName,
      result: tool.result,
      isError: false,
    },
  }));
}
