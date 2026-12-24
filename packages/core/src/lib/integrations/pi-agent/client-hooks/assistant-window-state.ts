import type { SessionListItem } from '../../../../types/agent';
import {
  assistantWindowFailure, type AssistantClosePreviewV1, type AssistantCloseResultV1,
  type AssistantExecutionV1, type AssistantWindowErrorCode, type AssistantWindowErrorV1,
  type AssistantWindowIdentityV1, type AssistantWindowRequestV1, type AssistantWindowSessionV1,
} from '../assistant-window';
import type { RestoreDisplayMessage, RestoreToolExecution } from '../session-restore';
import type { AgentTaskRuntimeSnapshotV1, ControlAgentTaskRequestV1 } from '../task-runtime/types';
import type { ClientAgentEvent, ClientHookMessage } from './types';

export type AssistantMessage = RestoreDisplayMessage & Pick<ClientHookMessage, 'isStreaming' | 'display'>;
export interface AssistantTool {
  id: string;
  name: string;
  timestamp: number;
  args?: unknown;
  status: 'running' | 'completed' | 'error';
  result?: unknown;
}

export interface AssistantSession extends Omit<AssistantWindowSessionV1, 'messages'> {
  messages: AssistantMessage[];
  /** Transient tools and interactive questions. toolExecutions holds replayable receipts. */
  tools: AssistantTool[];
  pendingQuestionId: string | null;
  answering: boolean;
  artifactVersion: number;
  execution: AssistantExecutionV1 | null;
  error: AssistantWindowErrorV1 | null;
  task: AgentTaskRuntimeSnapshotV1 | null;
  taskLoading: boolean;
  taskPending: 'create' | ControlAgentTaskRequestV1['action'] | null;
  taskError: AssistantWindowErrorV1 | null;
}

export interface AssistantSessionSummary {
  phase: AssistantExecutionV1['state'] | 'idle';
  unread: boolean;
  welcomed: boolean;
  canDelete: boolean;
  canReuse: boolean;
}

export interface AssistantCloseState {
  phase: 'open' | 'checking' | 'preview' | 'confirming' | 'cancelling' | 'incomplete' | 'failed' | 'closed';
  preview: AssistantClosePreviewV1 | null;
  incomplete: Extract<AssistantCloseResultV1, { outcome?: 'incomplete' }> | null;
  error: AssistantWindowErrorV1 | null;
}

export interface AssistantWindowState {
  selectedId: string | null;
  visible: boolean;
  switchingId: string | null;
  deletingId: string | null;
  selectionSeq: number;
  sessions: ReadonlyMap<string, AssistantSession>;
  summaries: ReadonlyMap<string, AssistantSessionSummary>;
  history: SessionListItem[];
  listing: boolean;
  listError: AssistantWindowErrorV1 | null;
  selectionError: AssistantWindowErrorV1 | null;
  operationError: AssistantWindowErrorV1 | null;
  close: AssistantCloseState;
}

/** A vanilla Zustand store can be passed directly. The window token stays out of it. */
export interface AssistantWindowStore {
  getState(): AssistantWindowState;
  setState(patch: Partial<AssistantWindowState>): void;
  subscribe(listener: (state: AssistantWindowState, previous: AssistantWindowState) => void): () => void;
}

export function createAssistantWindowState(): AssistantWindowState {
  return {
    selectedId: null, visible: true, switchingId: null, deletingId: null, selectionSeq: 0,
    sessions: new Map(), summaries: new Map(), history: [], listing: false,
    listError: null, selectionError: null, operationError: null,
    close: { phase: 'open', preview: null, incomplete: null, error: null },
  };
}

export type AssistantCreateOptions = Omit<AssistantWindowRequestV1<'create'>,
  'op' | 'version' | 'requestId' | 'window' | 'sessionId'>;
export type AssistantTaskDraft = Omit<AssistantWindowRequestV1<'task-create'>,
  'op' | 'version' | 'window' | 'sessionId'>;
export type AssistantSessionEvent = ClientAgentEvent | { type: 'artifact_changed'; data: unknown };

export function requestId(): string {
  return globalThis.crypto.randomUUID?.() ??
    Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-');
}

export function command(window: AssistantWindowIdentityV1) {
  return { version: 1 as const, requestId: requestId(), window };
}

export function failure(code: AssistantWindowErrorCode): AssistantWindowErrorV1 {
  return assistantWindowFailure(code).error;
}

export interface SessionChannel {
  id: string;
  owner: AssistantWindowIdentityV1;
  read(): AssistantSession;
  hasTurn(): boolean;
  verifyExecution(): void;
  update(patch: Partial<AssistantSession>, completed?: boolean): void;
  emit(event: AssistantSessionEvent): void;
}

/** V1 verifies ownership and the envelope. Reject malformed display rows before binding. */
export function validDisplay(session: AssistantWindowSessionV1): boolean {
  return typeof session.runtime.restored === 'boolean' && typeof session.runtime.resumable === 'boolean' &&
    session.messages.every(message => message && typeof message.content === 'string' &&
      ['user', 'assistant', 'tool', 'toolResult'].includes(message.role) &&
      (message.images === undefined || Array.isArray(message.images))) &&
    (session.toolExecutions === undefined || (Array.isArray(session.toolExecutions) &&
      session.toolExecutions.every(tool => tool && typeof tool.toolCallId === 'string' && typeof tool.toolName === 'string')));
}

function pendingQuestion(session: AssistantWindowSessionV1): RestoreToolExecution | undefined {
  const lastUser = session.messages.reduce((time, message) =>
    message.role === 'user' ? Math.max(time, message.timestamp ?? time) : time, -Infinity);
  return session.toolExecutions?.filter(tool => tool.toolName === 'ask_user_question' &&
    !tool.isError && tool.timestamp !== undefined && tool.timestamp > lastUser).pop();
}

export function hydrate(session: AssistantWindowSessionV1, execution: AssistantExecutionV1 | null): AssistantSession {
  const question = pendingQuestion(session);
  return {
    sessionId: session.sessionId, contractVersion: session.contractVersion, projectContext: session.projectContext,
    messages: session.messages, toolExecutions: session.toolExecutions, workingDirectory: session.workingDirectory,
    agentType: session.agentType, outputDir: session.outputDir, modelCapability: session.modelCapability,
    runtime: session.runtime, execution,
    error: execution && 'code' in execution && execution.code ? failure(execution.code) : null,
    tools: question ? [{
      id: question.toolCallId, name: question.toolName, timestamp: question.timestamp!,
      status: 'completed', result: question.result,
    }] : [],
    pendingQuestionId: question?.toolCallId ?? null, answering: false, artifactVersion: 0,
    task: null, taskPending: null, taskLoading: true, taskError: null,
  };
}

export function taskBlocksChat(session: AssistantSession): boolean {
  const status = session.task?.execution.status;
  return Boolean(session.taskPending || session.taskLoading ||
    (status && status !== 'idle' && status !== 'completed' && status !== 'cancelled'));
}

function taskUnknown(session: AssistantSession): boolean {
  return Boolean(session.taskError && ['DISCONNECTED', 'INVALID_RESPONSE', 'STOP_TIMEOUT', 'SAVE_FAILED']
    .includes(session.taskError.code));
}

export function isBusy(session: AssistantSession): boolean {
  const status = session.task?.execution.status;
  return Boolean((session.execution && !session.execution.saved) || session.answering ||
    session.taskPending || session.taskLoading || taskUnknown(session) || status === 'planning' || status === 'running');
}

function phaseOf(session: AssistantSession): AssistantSessionSummary['phase'] {
  const { task, execution, taskPending } = session;
  if (execution && !execution.saved) return execution.state;
  if (taskPending) return taskPending === 'stop' || taskPending === 'cancel' ? 'stopping' : 'submitting';
  if (taskUnknown(session)) return 'unknown';
  const status = task?.execution.status;
  if (status === 'running' || status === 'planning') return 'running';
  if (status === 'paused' || status === 'failed' || status === 'waiting_user') return status;
  if (session.error) return 'failed';
  if (session.pendingQuestionId) return 'waiting_user';
  return execution?.state ?? (status === 'completed' ? 'completed' : 'idle');
}

/** Reuse the summary reference for token/renderer-only updates. */
export function sessionPatch(
  state: AssistantWindowState, session: AssistantSession, completed = false,
): Pick<AssistantWindowState, 'sessions' | 'summaries'> {
  const id = session.sessionId;
  const previous = state.summaries.get(id);
  const phase = phaseOf(session);
  const unread = Boolean(previous?.unread || (completed && (!state.visible || state.selectedId !== id)));
  const canDelete = !isBusy(session) && phase !== 'waiting_user' && !session.pendingQuestionId;
  const canReuse = canDelete && !session.execution && !taskBlocksChat(session) &&
    !session.task?.execution.taskId && !session.messages.some(message => message.role === 'user');
  const sessions = new Map(state.sessions).set(id, session);
  if (previous && previous.phase === phase && previous.unread === unread &&
    previous.canDelete === canDelete && previous.canReuse === canReuse) {
    return { sessions, summaries: state.summaries };
  }
  const summary = { phase, unread, canDelete, canReuse, welcomed: previous?.welcomed ?? false };
  return { sessions, summaries: new Map(state.summaries).set(id, summary) };
}
