import type { AgentEvent } from '@originos/pi-agent-adapter';

import { assertSessionMessageOwnership, mapSessionDisplayMessages, mapSessionToolExecutions } from '../../integrations/pi-agent/session-restore';
import {
  createPresentationToolReceipt, parseSessionPresentationAction, validateSessionPresentationNavigation,
  type SessionPresentationAction,
} from './presentation';

import type { AgentMessage, AgentSession } from '../../../types/agent';

export interface WorkerHistoryOwner {
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentType: 'assistant' | 'role-agent';
  readonly userId: string;
}

export type WorkerHistoryEvent = { readonly sequence: number; readonly timestamp: number } & (
  | { readonly type: 'message'; readonly role: 'assistant'; readonly content: string }
  | { readonly type: 'tool'; readonly toolName: string; readonly toolCallId: string;
      readonly state: 'started' | 'working' | 'completed' | 'failed'; readonly presentation?: SessionPresentationAction }
);

export interface WorkerHistory {
  readonly sessionId: string;
  readonly events: readonly WorkerHistoryEvent[];
  readonly truncated: boolean;
}

// Worker conversations are stored as public chat messages. Only the board may restore them.
const MAX_EVENTS = 200;
const MAX_TEXT = 4096;
const toolIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const stepIdentifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isWorkerSessionId(id: string): boolean {
  return /^acb-[a-f0-9]{32}$/.test(id);
}

export function validWorkerOwner(owner: WorkerHistoryOwner): boolean {
  return isWorkerSessionId(owner.sessionId)
    && owner.agentId.length > 0 && owner.agentId.length <= 255
    && !/^[.\s]|[.\s]$|[\\/:*?"<>|\p{Cc}]/u.test(owner.agentId);
}

export function assertWorkerOwner(session: AgentSession, owner: WorkerHistoryOwner): void {
  assertSessionMessageOwnership(session, {
    sessionId: owner.sessionId, projectId: owner.agentId, entryId: owner.agentId,
    entryType: owner.agentType === 'assistant' ? 'agent' : 'role-agent',
  });
  if (session.agentType !== owner.agentType || (session.projectContext.userId ?? 'default') !== owner.userId
    || (session.config?.sessionId !== undefined && session.config.sessionId !== owner.sessionId)
    || (session.config?.agentType !== undefined && session.config.agentType !== owner.agentType)
    || !Array.isArray(session.messages)) throw new Error('Worker 会话归属不一致');
}

function publicText(text: string): string {
  // Never publish echoed dispatch instructions, local filenames or credentials.
  if (/^\s*(?:NEEDS_INPUT\b|FAILED\s*$)|acb-[a-f0-9]{32}|本次只处理已由宿主登记|协作目标：|本轮交付任务：|执行操作：|交付位置：|已验收证据（仅作参考）|\[Internal Completion Recovery\]|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(text)) return '';
  return text
    .replace(/(?:https?:\/\/|file:\/\/|[a-z]:[\\/]|\\\\|(?<![a-z0-9])~?\/)[^\s，。；]+/giu, '[已隐藏]')
    .replace(/\b(?:bearer\s+\S+|(?:sk|tp)-[a-z0-9._-]{8,})/giu, '[已隐藏]')
    .replace(/\b[\w-]*(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,}]+)/giu, '[已隐藏]')
    .slice(0, MAX_TEXT);
}

function messageEvent(raw: unknown, sequence: number, timestamp: number): WorkerHistoryEvent | undefined {
  if (!raw || typeof raw !== 'object' || !('role' in raw) || raw.role !== 'assistant') return;
  if ('metadata' in raw && raw.metadata && typeof raw.metadata === 'object'
    && (('private' in raw.metadata && raw.metadata.private === true)
      || ('visibility' in raw.metadata && raw.metadata.visibility !== 'public'))) return;
  const [display] = mapSessionDisplayMessages([raw]);
  const content = display && publicText(display.content);
  if (content) return { type: 'message', sequence, timestamp, role: 'assistant', content };
  return undefined;
}

// An action persisted by createPresentationToolReceipt always has a concrete
// session. Never fill in a missing source on replay or accept a free-form URL.
function verifiedPresentation(
  owner: WorkerHistoryOwner, toolCallId: string, toolName: string, action: unknown,
): SessionPresentationAction | undefined {
  if (!action || typeof action !== 'object' || !('source' in action) || !action.source
    || typeof action.source !== 'object' || !('sessionId' in action.source)
    || action.source.sessionId !== owner.sessionId) return;
  const parsed = parseSessionPresentationAction({ presentationAction: action }, {
    sessionId: owner.sessionId, toolCallId, toolName,
  });
  if (parsed.status !== 'valid') return;
  let preview = parsed.action;
  const { view } = preview;
  if (view.kind !== 'artifact' || !publicText(view.title) || publicText(view.title) !== view.title
    || !/^[\w.+-]+\/[\w.+-]+$/.test(view.artifact.mediaType)) return;
  const route = `/api/sandbox/apps/agents/${encodeURIComponent(owner.agentId)}/viewer`;
  const currentOrigin = 'https://originos.invalid';
  if (view.url !== undefined) {
    if (!view.url.startsWith(`${route}?`) || view.url.includes('#')) return;
    const searchParams = new URLSearchParams(view.url.slice(route.length));
    const allowed = new Map([
      ['project', view.artifact.projectId], ['build', view.artifact.buildId],
      ['artifact', view.artifact.artifactId], ['session', owner.sessionId],
    ]);
    // A companion STEP is private. Only a fully bound GLB can survive its removal.
    const step = searchParams.get('step');
    if (step !== null) {
      if (view.artifact.mediaType !== 'model/gltf-binary' || !stepIdentifier.test(step)
        || searchParams.getAll('step').length !== 1) return;
      searchParams.delete('step');
      if (searchParams.size !== allowed.size) return;
      preview = { ...preview, view: { ...view, url: `${route}?${searchParams}` } };
    }
    for (const [key, value] of searchParams) {
      if (allowed.get(key) !== value || searchParams.getAll(key).length !== 1) return;
    }
  }
  const navigation = validateSessionPresentationNavigation(preview, {
    currentOrigin, sameOriginRoutes: [route], workspaceEntries: [], loopbackServices: [],
  });
  return navigation.ok ? navigation.action : undefined;
}

function toolEvent(
  owner: WorkerHistoryOwner, sequence: number, timestamp: number, toolCallId: unknown, toolName: unknown,
  state: string, action?: unknown,
): WorkerHistoryEvent | undefined {
  if (typeof toolCallId !== 'string' || typeof toolName !== 'string'
    || !toolIdentifier.test(toolCallId) || !toolIdentifier.test(toolName)
    || (state !== 'started' && state !== 'working' && state !== 'completed' && state !== 'failed')) return;
  const presentation = state === 'completed' && verifiedPresentation(owner, toolCallId, toolName, action);
  return { type: 'tool', sequence, timestamp, toolName, toolCallId, state, ...(presentation ? { presentation } : {}) };
}

function receiptAction(result: unknown): unknown {
  return result && typeof result === 'object' && 'presentationAction' in result ? result.presentationAction : undefined;
}

function runtimeEvent(owner: WorkerHistoryOwner, event: AgentEvent, sequence: number): WorkerHistoryEvent | undefined {
  const timestamp = Date.now();
  if (event.type === 'message_end') return messageEvent(event.message, sequence, timestamp);
  if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update') {
    return toolEvent(owner, sequence, timestamp, event.toolCallId, event.toolName,
      event.type === 'tool_execution_start' ? 'started' : 'working');
  }
  if (event.type === 'tool_execution_end') {
    const receipt = createPresentationToolReceipt({ ...event, sessionId: owner.sessionId });
    return toolEvent(owner, sequence, timestamp, event.toolCallId, event.toolName,
      event.isError ? 'failed' : 'completed', receiptAction(receipt?.toolResult));
  }
  return undefined;
}

/** Use the Agent chat message and presentation format. No second copy of the transcript. */
export function workerChatMessage(event: WorkerHistoryEvent): AgentMessage {
  const id = `worker-${event.sequence}`;
  const { timestamp } = event;
  if (event.type === 'message') return { id, timestamp, role: 'assistant', content: event.content };
  const { toolCallId, toolName, state, presentation } = event;
  return {
    id, timestamp, role: 'toolResult', content: '', toolCallId, toolName, isError: state === 'failed',
    metadata: { workerState: state, ...(presentation && { presentationReceipt: true }) },
    ...(presentation && { toolResult: { presentationAction: presentation } }),
  };
}

/** Restore only recorded public fields. A stale or forged presentation cannot change a tool's owner. */
export function readWorkerChat(
  owner: WorkerHistoryOwner, messages: AgentMessage[], cursor: number,
): WorkerHistory | null {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || messages.length !== Math.min(cursor, MAX_EVENTS)) return null;
  const events: WorkerHistoryEvent[] = [];
  for (const [index, message] of messages.entries()) {
    const sequence = cursor - messages.length + index + 1;
    if (message?.id !== `worker-${sequence}` || !Number.isFinite(message.timestamp)) return null;
    if (message.role === 'assistant') {
      const event = messageEvent(message, sequence, message.timestamp);
      if (event) events.push(event);
    } else if (message.role === 'toolResult') {
      const [receipt] = mapSessionToolExecutions([message]);
      const event = toolEvent(owner, sequence, message.timestamp, message.toolCallId, message.toolName,
        String(message.metadata?.['workerState']), receipt && !receipt.isError ? receiptAction(receipt.result) : undefined);
      if (event) events.push(event);
    }
  }
  return { sessionId: owner.sessionId, events, truncated: cursor > MAX_EVENTS };
}

/** Re-project every stored field, including the canonical tool provenance, on each read. */
export function projectWorkerHistory(
  owner: WorkerHistoryOwner, history: WorkerHistory | undefined, legacyMessages?: AgentSession['messages'],
): WorkerHistory | null {
  if (history && (history.sessionId !== owner.sessionId || !Array.isArray(history.events))) return null;
  const records = history?.events ?? legacyMessages;
  if (!records) return null;
  const events: WorkerHistoryEvent[] = [];
  const start = Math.max(0, records.length - MAX_EVENTS);
  for (let i = start; i < records.length; i++) {
    const record = records[i];
    if (!record || !Number.isFinite(record.timestamp)) continue;
    try {
      let event: WorkerHistoryEvent | undefined;
      if ('type' in record) {
        if (!history || !Number.isSafeInteger(record.sequence) || record.sequence <= (events.at(-1)?.sequence ?? 0)) continue;
        if (record.type === 'message') event = messageEvent(record, record.sequence, record.timestamp);
        if (record.type === 'tool') event = toolEvent(owner, record.sequence, record.timestamp, record.toolCallId,
          record.toolName, record.state, record.presentation);
      } else if (!history) {
        if (record.role === 'assistant') event = messageEvent(record, i + 1, record.timestamp);
        if (record.role === 'toolResult') {
          const [receipt] = mapSessionToolExecutions([record]);
          if (receipt && !receipt.isError) event = toolEvent(owner, i + 1, record.timestamp, receipt.toolCallId,
            receipt.toolName, 'completed', receiptAction(receipt.result));
        }
      }
      if (event) events.push(event);
    } catch { /* A malformed message must not hide its valid neighbours. */ }
  }
  return { sessionId: owner.sessionId, events, truncated: start > 0 || history?.truncated === true };
}

/** Coalesce events while an atomic save is in flight. A failed prompt still drains the last snapshot. */
export function createWorkerHistoryRecorder(
  owner: WorkerHistoryOwner, save: (history: WorkerHistory) => Promise<void>,
) {
  const events: WorkerHistoryEvent[] = [];
  let sequence = 0;
  let writing: Promise<void> | undefined;
  let failed = false;
  const write = async (): Promise<void> => {
    try {
      let saved: number;
      do {
        saved = sequence;
        await save({ sessionId: owner.sessionId, events: [...events], truncated: sequence > MAX_EVENTS });
      } while (sequence !== saved);
    } catch {
      failed = true;
    } finally {
      writing = undefined;
    }
  };
  const append = (next: WorkerHistoryEvent): void => {
    if (next.type === 'tool' && events.some(prior => prior.type === 'tool' && prior.toolCallId === next.toolCallId
      && prior.state === next.state)) return;
    sequence++;
    events.push(next);
    if (events.length > MAX_EVENTS) events.shift();
    writing ??= write();
  };
  return {
    observe(event: AgentEvent): void {
      try {
        const next = runtimeEvent(owner, event, sequence + 1);
        if (next) append(next);
      } catch { /* Ignore malformed optional model content. */ }
    },
    async flush(messages: readonly unknown[]): Promise<void> {
      // Some non-streaming adapters only expose the final assistant response in the state.
      const last = events.findLast(event => event.type === 'message');
      for (let i = messages.length - 1; i >= 0; i--) {
        try {
          const final = messageEvent(messages[i], sequence + 1, Date.now());
          if (final?.type !== 'message') continue;
          if (last?.content !== final.content) append(final);
          break;
        } catch { /* Ignore malformed optional model content. */ }
      }
      await writing;
      if (failed) throw new Error('Worker 公开历史保存失败');
    },
  };
}
