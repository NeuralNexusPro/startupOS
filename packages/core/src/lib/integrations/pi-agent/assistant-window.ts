/** OS.26. Shared wire contract. No runtime, filesystem or Electron imports. */
import { z } from 'zod';
import type { AgentContextTokenEstimate, AgentTokenUsage, SessionListItem } from '../../../types/agent';
import { CHAT_FILE_LIMITS, CHAT_IMAGE_LIMITS, parseChatFiles, parseChatImages } from '../../../types/chat-image';
import type { RestoreAgentSessionResult } from './session-restore';
import type { AgentTaskRuntimeSnapshotV1 } from './task-runtime/types';

export const ASSISTANT_WINDOW_VERSION = 1 as const;
const version = z.literal(ASSISTANT_WINDOW_VERSION);
const id = z.string().min(1).refine(value => value.trim() === value);
const sequence = z.number().int().nonnegative().safe();
const scope = z.object({ projectId: id, entryType: z.literal('agent'), entryId: id }).strict();
// The host must additionally verify the real IPC sender / HTTP visitor. Never log or persist this.
const identity = scope.extend({ windowId: id, windowToken: id });
const detach = z.object({ version, window: identity }).strict();
const turn = z.object({ sessionId: id, streamId: id, requestId: id }).strict();
const command = z.object({ version, requestId: id }).strict();
const owned = command.extend({ window: identity });
const session = owned.extend({ sessionId: id });
const close = owned.extend({ closeId: id, revision: sequence });
const image = z.object({
  path: id, name: z.string().optional(),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
}).strict();

export type AssistantWindowScopeV1 = z.infer<typeof scope>;
export type AssistantWindowIdentityV1 = z.infer<typeof identity>;
export type AssistantWindowDetachV1 = z.infer<typeof detach>;
export type AssistantTurnV1 = z.infer<typeof turn>;

/** Web document loss is a separate DELETE notification, never a close command. */
export function parseAssistantWindowDetach(input: unknown): AssistantWindowDetachV1 | null {
  const parsed = detach.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** Use on a send, receipt, or preview.executions.map(assistantTurnRef) before stop/status/confirm. */
export function assistantTurnRef({ sessionId, streamId, requestId }: AssistantTurnV1): AssistantTurnV1 {
  return { sessionId, streamId, requestId };
}

/**
 * Issuance is the only unauthenticated operation at this layer. Create/restore
 * return a display projection. Only select commits the foreground selection.
 * A stop/status request has its own ID and targets the ORIGINAL send receipt.
 */
const commands = z.discriminatedUnion('op', [
  command.extend({ op: z.literal('issue'), scope }),
  owned.extend({ op: z.literal('list') }),
  session.extend({
    op: z.literal('create'), projectName: id, systemPrompt: z.string().optional(),
    agentBaseDir: id.optional(), outputDir: id.optional(),
    model: id.optional(), provider: id.optional(),
  }),
  session.extend({ op: z.literal('restore') }),
  session.extend({ op: z.literal('bind') }),
  session.extend({ op: z.literal('select'), selectionSeq: sequence }),
  session.extend({ op: z.literal('release') }),
  session.extend({ op: z.literal('delete') }),
  session.extend({
    op: z.literal('send'), streamId: id, content: z.string(), images: z.array(image).max(CHAT_IMAGE_LIMITS.maxCount).optional(),
    chatFiles: z.array(z.object({
      name: z.string(), path: z.string(), size: z.number(), mimeType: z.string().optional(),
    }).strict().transform(({ name, path, size, ...optional }) => ({ name, path, size, ...optional })))
      .max(CHAT_FILE_LIMITS.maxCount).optional(),
    // A persisted question or waiting task can be answered by a new, controlled turn.
    replyTo: z.union([
      z.object({ toolCallId: id }).strict(),
      z.object({ taskId: id, expectedRevision: sequence, bridgeEpoch: sequence }).strict(),
    ]).optional(),
  }),
  owned.extend({ op: z.literal('answer'), target: turn, toolCallId: id, content: id }),
  owned.extend({ op: z.literal('status'), target: turn }),
  owned.extend({ op: z.literal('stop'), target: turn }),
  owned.extend({ op: z.literal('preflight') }),
  close.extend({ op: z.literal('confirm'), targets: z.array(turn) }),
  close.extend({ op: z.literal('cancel') }),
  // Retry only the failed steps of the host's previously confirmed set.
  close.extend({ op: z.literal('retry') }),
  session.extend({
    op: z.literal('task-create'), objective: id, title: z.string().optional(),
    context: z.string().optional(), acceptanceCriteria: z.array(z.string()).optional(),
  }),
  session.extend({ op: z.literal('task-get') }),
  session.extend({ op: z.literal('task-watch') }),
  session.extend({
    op: z.literal('task-control'), action: z.enum(['stop', 'cancel', 'resume', 'retry']),
    taskId: id.optional(), expectedRevision: sequence, expectedCursor: z.string().nullable(),
    bridgeEpoch: sequence,
  }),
]);

export type AssistantWindowOperation = z.infer<typeof commands>['op'];
export type AssistantWindowRequestV1<Op extends AssistantWindowOperation = AssistantWindowOperation> =
  Extract<z.infer<typeof commands>, { op?: Op }>;

export function parseAssistantWindowRequest(input: unknown): AssistantWindowRequestV1 | null {
  const parsed = commands.safeParse(input);
  if (!parsed.success) return null;
  const request = parsed.data;
  if (request.op === 'send') {
    if (!request.content.trim() && !request.images?.length) return null;
    if (request.chatFiles) {
      try {
        parseChatFiles(request.chatFiles, request.content, parseChatImages(request.images));
      } catch {
        return null;
      }
    }
  }
  return request;
}

// Never pass through arbitrary exception messages, request bodies or error details.
const errors = {
  UNAVAILABLE: '当前宿主不支持助手窗口并发执行',
  VERSION_MISMATCH: '助手窗口协议版本不匹配',
  INVALID_REQUEST: '助手窗口请求无效',
  INVALID_RESPONSE: '无法确认助手窗口请求结果',
  DISCONNECTED: '助手窗口连接中断，请查询执行状态',
  WINDOW_EXPIRED: '助手窗口授权已失效',
  OWNERSHIP_MISMATCH: '无法访问该会话',
  WINDOW_CONFLICT: '会话已由其他窗口管理',
  WINDOW_CLOSING: '窗口正在关闭',
  STALE_SELECTION: '会话选择已过期',
  STALE_EXECUTION: '目标执行已失效',
  REQUEST_CONFLICT: '请求标识已被使用',
  SESSION_BUSY: '请先停止当前执行或等待保存完成',
  TASK_CONFLICT: '任务状态已变化，请刷新后重试',
  CLOSE_CHANGED: '活动会话已变化，请重新确认',
  NOT_FOUND: '未找到会话或执行记录',
  CORRUPT_SESSION: '会话记录无效',
  RESTORE_FAILED: '恢复会话失败',
  INVALID_IMAGE: '图片引用无效',
  VISION_NOT_SUPPORTED: '当前模型不支持图片识别',
  EXECUTION_FAILED: '执行失败',
  STOP_TIMEOUT: '停止尚未确认',
  STOP_FAILED: '停止失败',
  SAVE_FAILED: '保存失败',
  RELEASE_FAILED: '释放会话失败',
  INTERNAL_ERROR: '助手窗口操作失败',
} as const;

export type AssistantWindowErrorCode = keyof typeof errors;
export interface AssistantWindowErrorV1 {
  code: AssistantWindowErrorCode;
  message: string;
  retryable: boolean;
}

export function isAssistantWindowErrorCode(value: unknown): value is AssistantWindowErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(errors, value);
}

const code = z.custom<AssistantWindowErrorCode>(isAssistantWindowErrorCode);
const executionRef = turn.extend({
  kind: z.enum(['chat', 'task']), taskId: id.optional(),
});
const execution = z.union([
  executionRef.extend({
    state: z.enum(['submitting', 'accepted', 'running', 'waiting_user', 'scheduled', 'stopping', 'saving']),
    saved: z.literal(false),
  }),
  executionRef.extend({ state: z.enum(['completed', 'stopped', 'paused', 'waiting_user']), saved: z.literal(true) }),
  executionRef.extend({ state: z.literal('failed'), saved: z.literal(true), code }),
  executionRef.extend({ state: z.enum(['save_failed', 'unknown']), saved: z.literal(false), code }),
]);
const closeRef = z.object({ closeId: id, revision: sequence }).strict();
const preview = closeRef.extend({ executions: z.array(turn.extend({ title: id })) });
const closeResult = z.discriminatedUnion('outcome', [
  closeRef.extend({ outcome: z.literal('closed') }),
  z.object({ outcome: z.literal('reconfirm'), preview }).strict(),
  closeRef.extend({
    outcome: z.literal('incomplete'),
    results: z.array(z.union([
      turn.extend({
        state: z.enum(['completed', 'stopped', 'stopping', 'unknown', 'stop_failed', 'save_failed']),
        code: code.optional(),
      }),
      // Releasing an idle binding may fail even if that session had no active turn.
      z.object({ sessionId: id, state: z.literal('release_failed'), code: z.literal('RELEASE_FAILED') }).strict(),
    ])),
  }),
]);

export type AssistantExecutionV1 = z.infer<typeof execution>;
export type AssistantClosePreviewV1 = z.infer<typeof preview>;
export type AssistantCloseResultV1 = z.infer<typeof closeResult>;

export type AssistantWindowSessionV1 = Omit<RestoreAgentSessionResult, 'llmConfig'> & { llmConfig?: never };
interface Binding {
  sessionId: string;
  execution: AssistantExecutionV1 | null;
}

export interface AssistantWindowDataV1 {
  issue: AssistantWindowIdentityV1;
  list: { sessions: SessionListItem[]; count: number };
  create: AssistantWindowSessionV1;
  restore: AssistantWindowSessionV1;
  bind: Binding;
  select: Binding & { selectionSeq: number };
  release: { sessionId: string; released: true };
  delete: { sessionId: string; deleted: true };
  send: AssistantExecutionV1;
  answer: AssistantExecutionV1;
  status: AssistantExecutionV1;
  stop: AssistantExecutionV1;
  preflight: AssistantClosePreviewV1;
  confirm: AssistantCloseResultV1;
  retry: AssistantCloseResultV1;
  cancel: { closeId: string; revision: number; outcome: 'cancelled' };
  'task-create': AgentTaskRuntimeSnapshotV1;
  'task-get': AgentTaskRuntimeSnapshotV1;
  'task-watch': AgentTaskRuntimeSnapshotV1;
  'task-control': AgentTaskRuntimeSnapshotV1;
}

export interface AssistantWindowFailureV1 {
  version: 1;
  timestamp: string;
  success: false;
  error: AssistantWindowErrorV1;
}

export type AssistantWindowResponseV1<Op extends AssistantWindowOperation = AssistantWindowOperation> =
  | AssistantWindowFailureV1
  | { [K in Op]: {
      version: 1; timestamp: string; success: true; op: K;
      requestId: string; windowId: string; data: AssistantWindowDataV1[K];
    } }[Op];

export function assistantWindowFailure(code: AssistantWindowErrorCode, retryable = false): AssistantWindowFailureV1 {
  return {
    version: ASSISTANT_WINDOW_VERSION, timestamp: new Date().toISOString(), success: false,
    error: { code, message: errors[code], retryable },
  };
}

export function assistantWindowSuccess<R extends AssistantWindowRequestV1>(
  request: R, data: AssistantWindowDataV1[R['op']],
): AssistantWindowResponseV1<R['op']> {
  // Validate on the way out as well. A structurally compatible object may still
  // contain an unprojected session or extra fields on a close preview.
  return readAssistantWindowResponse(request, {
    version: ASSISTANT_WINDOW_VERSION, timestamp: new Date().toISOString(), success: true,
    op: request.op, requestId: request.requestId,
    windowId: request.op === 'issue' ? (data as AssistantWindowIdentityV1).windowId : request.window.windowId,
    data,
  });
}

// AGENT_EVENT and SSE carry the same envelope. Each batch inherits one exact
// identity. A model 'done' alone cannot prove persistence, only 'settled' can.
export type AssistantStreamItemV1 =
  | { type: 'text_delta'; data: { delta: string } }
  | { type: 'assistant_message'; data: { content: string } }
  | { type: 'tool_start'; data: { toolCallId: string; toolName: string; args?: unknown } }
  | { type: 'tool_end'; data: { toolCallId: string; toolName: string; result?: unknown; isError?: boolean } }
  | { type: 'artifact_changed'; data: unknown }
  | { type: 'status'; data: AssistantExecutionV1 }
  | { type: 'error'; data: { code: AssistantWindowErrorCode } }
  | { type: 'done'; data: { content?: string; usage?: AgentTokenUsage; contextTokenEstimate?: AgentContextTokenEstimate } }
  | { type: 'settled'; data: AssistantExecutionV1 };

export type AssistantStreamEventV1 = AssistantTurnV1 & { version: 1; windowId: string } & AssistantStreamItemV1;
export type AssistantStreamFrameV1 = AssistantStreamEventV1 | (AssistantTurnV1 & {
  version: 1; windowId: string; type: 'batch_events'; events: AssistantStreamItemV1[];
});
export interface AssistantTaskEventV1 {
  version: 1;
  type: 'agent_task_runtime_state';
  windowId: string;
  sessionId: string;
  snapshot: AgentTaskRuntimeSnapshotV1;
}

function sameTurn(a: AssistantTurnV1, b: AssistantTurnV1): boolean {
  return a.sessionId === b.sessionId && a.streamId === b.streamId && a.requestId === b.requestId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSnapshot(data: unknown, sessionId: string): data is AgentTaskRuntimeSnapshotV1 {
  if (!isRecord(data) || data['version'] !== 1 || data['sessionId'] !== sessionId) return false;
  const state = data['execution'];
  const projection = data['projection'];
  return isRecord(state) && state['schemaVersion'] === 1
    && sequence.safeParse(state['bridgeEpoch']).success && sequence.safeParse(state['expectedRevision']).success
    && (projection === undefined || (isRecord(projection) && projection['version'] === 1
      && projection['taskId'] === state['taskId'] && projection['revision'] === state['expectedRevision']));
}

function matchesScope(data: unknown, expected: AssistantWindowScopeV1): boolean {
  return isRecord(data) && data['entryType'] === 'agent'
    && data['entryId'] === expected.entryId && data['projectId'] === expected.projectId;
}

function matchesData(request: AssistantWindowRequestV1, data: Record<string, unknown>): boolean {
  if ('sessionId' in request && data['sessionId'] !== request.sessionId) return false;
  switch (request.op) {
    case 'issue':
      return identity.safeParse(data).success && matchesScope(data, request.scope);
    case 'list':
      return Array.isArray(data['sessions']) && data['count'] === data['sessions'].length
        && data['sessions'].every(item => isRecord(item) && item['projectId'] === request.window.projectId);
    case 'create':
    case 'restore':
      return data['contractVersion'] === 1 && matchesScope(data['projectContext'], request.window)
        && Array.isArray(data['messages']) && isRecord(data['runtime'])
        && !('llmConfig' in data || 'systemPrompt' in data || 'taskRuntime' in data);
    case 'bind':
    case 'select': {
      const current = data['execution'];
      return (request.op === 'bind' || data['selectionSeq'] === request.selectionSeq)
        && (current === null || (isRecord(current) && current['sessionId'] === request.sessionId
          && execution.safeParse(current).success));
    }
    case 'delete': return data['deleted'] === true;
    case 'release': return data['released'] === true;
    case 'send':
    case 'answer':
    case 'status':
    case 'stop': {
      const parsed = execution.safeParse(data);
      return parsed.success && sameTurn(parsed.data, request.op === 'send' ? request : request.target);
    }
    case 'preflight': return preview.safeParse(data).success;
    case 'confirm':
    case 'retry':
      return closeResult.safeParse(data).success && (data['outcome'] === 'reconfirm'
        || (data['closeId'] === request.closeId && data['revision'] === request.revision));
    case 'cancel':
      return data['outcome'] === 'cancelled' && data['closeId'] === request.closeId
        && data['revision'] === request.revision;
    case 'task-create':
    case 'task-get':
    case 'task-watch':
    case 'task-control':
      return isSnapshot(data, request.sessionId)
        && (request.op !== 'task-control' || request.taskId === undefined || request.taskId === data.execution.taskId);
  }
}

/** Reject old, cross-window and cross-turn receipts before exposing any payload. */
export function readAssistantWindowResponse<R extends AssistantWindowRequestV1>(
  request: R, value: unknown,
): AssistantWindowResponseV1<R['op']> {
  if (!isRecord(value) || value['version'] === undefined) return assistantWindowFailure('UNAVAILABLE');
  if (value['version'] !== ASSISTANT_WINDOW_VERSION) return assistantWindowFailure('VERSION_MISMATCH');
  const error = value['error'];
  if (value['success'] === false && isRecord(error) && isAssistantWindowErrorCode(error['code'])) {
    return assistantWindowFailure(error['code'], error['retryable'] === true);
  }
  const data = value['data'];
  if (value['success'] !== true || value['op'] !== request.op || value['requestId'] !== request.requestId
    || typeof value['timestamp'] !== 'string' || !isRecord(data)
    || value['windowId'] !== (request.op === 'issue' ? data['windowId'] : request.window.windowId)
    || !matchesData(request, data)) {
    return assistantWindowFailure('INVALID_RESPONSE');
  }
  return value as AssistantWindowResponseV1<R['op']>;
}

export function readAssistantTaskEvent(
  request: AssistantWindowRequestV1<'task-watch'>, value: unknown,
): AssistantTaskEventV1 | null {
  if (!isRecord(value) || value['type'] !== 'agent_task_runtime_state' || value['version'] !== 1
    || value['windowId'] !== request.window.windowId || value['sessionId'] !== request.sessionId
    || !isSnapshot(value['snapshot'], request.sessionId)) return null;
  return {
    version: 1, type: 'agent_task_runtime_state', windowId: request.window.windowId,
    sessionId: request.sessionId, snapshot: value['snapshot'],
  };
}

function isStreamItem(value: unknown, target: AssistantTurnV1): value is AssistantStreamItemV1 {
  if (!isRecord(value) || !('data' in value)) return false;
  const data = value['data'];
  switch (value['type']) {
    case 'text_delta': return isRecord(data) && typeof data['delta'] === 'string';
    case 'assistant_message': return isRecord(data) && typeof data['content'] === 'string';
    case 'tool_start':
    case 'tool_end':
      return isRecord(data) && id.safeParse(data['toolCallId']).success && id.safeParse(data['toolName']).success;
    case 'artifact_changed': return true;
    case 'error': return isRecord(data) && Object.keys(data).length === 1 && isAssistantWindowErrorCode(data['code']);
    case 'done': return isRecord(data) && (data['content'] === undefined || typeof data['content'] === 'string');
    case 'status':
    case 'settled': {
      const parsed = execution.safeParse(data);
      return parsed.success && sameTurn(target, parsed.data)
        && (value['type'] === 'status' || parsed.data.saved || parsed.data.state === 'save_failed');
    }
    default: return false;
  }
}

export function readAssistantStreamFrame(
  request: AssistantWindowRequestV1<'send'>, value: unknown,
): AssistantStreamEventV1[] {
  if (!isRecord(value) || value['version'] !== 1 || value['windowId'] !== request.window.windowId
    || value['sessionId'] !== request.sessionId || value['streamId'] !== request.streamId
    || value['requestId'] !== request.requestId) return [];
  const items = value['type'] === 'batch_events' ? value['events'] : [value];
  if (!Array.isArray(items)) return [];
  const events: AssistantStreamEventV1[] = [];
  for (const item of items) {
    // Never relabel another turn's nested event with the enclosing batch's ID.
    if (item !== value && isRecord(item) && ['version', 'windowId', 'sessionId', 'streamId', 'requestId']
      .some(key => key in item && item[key] !== value[key])) continue;
    if (isStreamItem(item, request)) {
      events.push({
        version: 1, windowId: request.window.windowId, sessionId: request.sessionId,
        streamId: request.streamId, requestId: request.requestId, type: item.type, data: item.data,
      } as AssistantStreamEventV1);
    }
  }
  return events;
}
