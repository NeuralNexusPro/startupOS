import { parseChatImages, type ChatImageReference } from '../../../types/chat-image';
import { restoreHistoryDisplay, type HistoryDisplay } from './history-attachments';
import type { RuntimeLLMConfig } from './llm-config';
import { extractDisplayContent } from './display-content';
import type { ProjectContext } from './types';
import type { AgentContextTokenEstimate, AgentTokenUsage } from '../../../types/agent';
import { normalizeAgentTokenUsage } from './token-usage';

export type { HistoryAttachment, HistoryDisplay } from './history-attachments';

export const AGENT_SESSION_RESTORE_CONTRACT_VERSION = 1 as const;

export type RestoreAgentEntryType = 'skill' | 'agent' | 'role-agent';

export type RestoreAgentSessionErrorCode =
  | 'NOT_FOUND'
  | 'OWNERSHIP_MISMATCH'
  | 'CORRUPT_SESSION'
  | 'RESTORE_FAILED';

export interface RestoreAgentSessionRequest {
  sessionId: string;
  projectId: string;
  entryType: RestoreAgentEntryType;
  entryId: string;
}

export interface AgentSessionMessageScope {
  sessionId: string;
  projectId?: string;
  entryType?: RestoreAgentEntryType;
  entryId?: string;
}

export interface RestoreDisplayMessage {
  id?: string;
  role: 'user' | 'assistant' | 'tool' | 'toolResult';
  content: string;
  images?: ChatImageReference[];
  historyDisplay?: HistoryDisplay;
  /** 首字前标记原提问，有可见片段时只标记该回复。提示由界面生成。 */
  stopped?: true;
  timestamp?: number;
  usage?: AgentTokenUsage;
  contextTokenEstimate?: AgentContextTokenEstimate;
}

export interface RestoreToolExecution {
  toolCallId: string;
  toolName: string;
  result: unknown;
  isError: boolean;
  timestamp?: number;
}

export interface RestoreAgentSessionResult {
  contractVersion: typeof AGENT_SESSION_RESTORE_CONTRACT_VERSION;
  sessionId: string;
  projectContext: ProjectContext;
  messages: RestoreDisplayMessage[];
  toolExecutions?: RestoreToolExecution[];
  agentType?: string;
  workingDirectory?: string;
  outputDir?: string;
  llmConfig?: RuntimeLLMConfig;
  modelCapability?: import("../../../types/chat-image").ChatModelCapability;
  runtime: {
    restored: boolean;
    resumable: boolean;
    warning?: string;
  };
}

export interface RestoreSessionBoundaryDependencies<TSession> {
  getSession: (sessionId: string, projectId: string) => Promise<TSession | null>;
  hydrateRuntime: (session: TSession) => Promise<void>;
}

export class RestoreAgentSessionError extends Error {
  readonly code: RestoreAgentSessionErrorCode;

  constructor(code: RestoreAgentSessionErrorCode, message: string) {
    super(message);
    this.name = 'RestoreAgentSessionError';
    this.code = code;
  }
}

type UnknownRecord = Record<string, unknown>;

const DISPLAY_ROLES = new Set<RestoreDisplayMessage['role']>([
  'user',
  'assistant',
  'tool',
  'toolResult',
]);
const RESTORE_ENTRY_TYPES = new Set<RestoreAgentEntryType>([
  'skill',
  'agent',
  'role-agent',
]);

const SUPPORTED_AGENT_TYPES: Record<Exclude<RestoreAgentEntryType, 'agent'>, ReadonlySet<string>> = {
  skill: new Set(['skill']),
  'role-agent': new Set(['role-agent']),
};

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readRequiredString(
  record: UnknownRecord,
  field: string,
  errorMessage: string,
): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RestoreAgentSessionError('CORRUPT_SESSION', errorMessage);
  }
  return value;
}

function isInternalMessage(message: UnknownRecord, content: string): boolean {
  if (content.trimStart().startsWith('[Internal Completion Recovery]')) {
    return true;
  }

  const metadata = message['metadata'];
  if (!isRecord(metadata)) {
    return false;
  }

  return metadata['internal'] === true
    || metadata['hidden'] === true
    || metadata['recoveryOnly'] === true
    || metadata['visibility'] === 'internal';
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 无可见回复时也可把已确认的用量保存在提问上，过滤提供方的额外字段。 */
export function projectSessionMessageUsage(
  rawUsage: unknown,
  estimate: unknown,
): Pick<RestoreDisplayMessage, 'usage' | 'contextTokenEstimate'> {
  const usage = normalizeAgentTokenUsage(rawUsage);
  const result = usage ? { usage } : {};
  if (!isRecord(estimate) || estimate['estimated'] !== true) return result;
  const { stableSystem, sessionContext, turnRecall, history, total } = estimate;
  if (!isTokenCount(stableSystem) || !isTokenCount(sessionContext) || !isTokenCount(turnRecall)
    || !isTokenCount(history) || !isTokenCount(total)) return result;
  return {
    ...result,
    contextTokenEstimate: { stableSystem, sessionContext, turnRecall, history, total, estimated: true },
  };
}

function mapDisplayMessage(message: unknown): RestoreDisplayMessage | null {
  if (!isRecord(message)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session contains an invalid message.',
    );
  }

  const role = message['role'];
  if (role === 'system') {
    return null;
  }
  if (typeof role !== 'string' || !DISPLAY_ROLES.has(role as RestoreDisplayMessage['role'])) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session contains an unsupported message role.',
    );
  }

  const rawContent = message['content'];
  if (typeof rawContent !== 'string' && !Array.isArray(rawContent)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session contains an invalid message body.',
    );
  }

  // 停止时可能还没收到推理块的闭合标签。仅保留它之前的可见正文。
  const text = extractDisplayContent(rawContent);
  const content = role === 'assistant' ? text.replace(/<think(?:ing)?\b[\s\S]*$/i, '').trimEnd() : text;
  const metadata = isRecord(message['metadata']) ? message['metadata'] : undefined;
  let images: ChatImageReference[] = [];
  let historyDisplay: HistoryDisplay | undefined;
  try {
    images = parseChatImages(metadata?.['images']);
    // extractDisplayContent trims whitespace, including the required newline
    // on a document-only message. Parse only the original user payload.
    if (role === 'user') {
      const originalText = typeof rawContent === 'string';
      historyDisplay = restoreHistoryDisplay(originalText ? rawContent : content, metadata, images, originalText);
    }
  } catch {
    // A corrupt attachment must not prevent restoring the conversation.
  }
  if ((!content && !images.length) || isInternalMessage(message, content)) {
    return null;
  }

  const id = message['id'];
  const timestamp = message['timestamp'];
  if (id !== undefined && typeof id !== 'string') {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session contains an invalid message id.',
    );
  }
  if (timestamp !== undefined && (typeof timestamp !== 'number' || !Number.isFinite(timestamp))) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session contains an invalid message timestamp.',
    );
  }
  const normalizedId = typeof id === 'string' ? id : undefined;
  return {
    ...(normalizedId ? { id: normalizedId } : {}),
    role: role as RestoreDisplayMessage['role'],
    content,
    ...((role === 'user' || role === 'assistant') && metadata?.['assistantTurnState'] === 'stopped'
      ? { stopped: true as const } : {}),
    ...(images.length ? { images } : {}),
    ...(historyDisplay ? { historyDisplay } : {}),
    ...(typeof timestamp === 'number' ? { timestamp } : {}),
    ...projectSessionMessageUsage(message['usage'], message['contextTokenEstimate']),
  };
}

export function mapSessionDisplayMessages(messages: unknown): RestoreDisplayMessage[] {
  if (!Array.isArray(messages)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session messages are missing or invalid.',
    );
  }

  return messages
    .map(mapDisplayMessage)
    .filter((message): message is RestoreDisplayMessage => message !== null);
}

export function mapSessionToolExecutions(messages: unknown): RestoreToolExecution[] {
  if (!Array.isArray(messages)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session messages are missing or invalid.',
    );
  }

  const executions: RestoreToolExecution[] = [];
  for (const message of messages) {
    if (executions.length >= 50) break;
    if (!isRecord(message) || message['role'] !== 'toolResult') continue;
    const metadata = message['metadata'];
    if (!isRecord(metadata) || metadata['presentationReceipt'] !== true
      || isInternalMessage(message, extractDisplayContent(message['content']))) continue;
    const toolCallId = message['toolCallId'];
    const toolName = message['toolName'];
    const toolResult = message['toolResult'];
    if (
      typeof toolCallId !== 'string'
      || toolCallId.length === 0
      || toolCallId.length > 128
      || typeof toolName !== 'string'
      || toolName.length === 0
      || toolName.length > 128
      || !isRecord(toolResult)
      || (!isRecord(toolResult['presentationAction'])
        && !(toolName === 'ask_user_question' && isRecord(toolResult['details'])
          && toolResult['details']['type'] === 'ask_user_question'))
    ) {
      continue;
    }
    let serializedResult: string;
    try {
      serializedResult = JSON.stringify(toolName === 'ask_user_question'
        ? { details: toolResult['details'] }
        : { presentationAction: toolResult['presentationAction'] });
    } catch {
      continue;
    }
    if (serializedResult.length > 16_384) continue;
    const timestamp = message['timestamp'];
    executions.push({
      toolCallId,
      toolName,
      result: JSON.parse(serializedResult) as unknown,
      isError: message['isError'] === true,
      ...(typeof timestamp === 'number' && Number.isFinite(timestamp) ? { timestamp } : {}),
    });
  }
  return executions;
}

function expectedProjectId(request: RestoreAgentSessionRequest): string {
  if (request.entryType === 'skill') {
    return `skill-${request.entryId}`;
  }
  if (request.entryType === 'agent' || request.entryType === 'role-agent') {
    return request.entryId;
  }
  return request.projectId;
}

export function assertSessionOwnership(
  session: unknown,
  request: RestoreAgentSessionRequest,
): asserts session is UnknownRecord {
  if (!RESTORE_ENTRY_TYPES.has(request.entryType)) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session entry type is invalid.',
    );
  }
  if (!isRecord(session)) {
    throw new RestoreAgentSessionError('CORRUPT_SESSION', 'Session payload is invalid.');
  }

  const projectContext = session['projectContext'];
  if (!isRecord(projectContext)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session project context is missing.',
    );
  }

  const sessionProjectId = readRequiredString(
    projectContext,
    'projectId',
    'Session project identity is missing.',
  );
  const explicitEntryType = projectContext['entryType'];
  const explicitEntryId = projectContext['entryId'];
  // A project-scoped Skill must carry its exact persisted entry identity.
  // Legacy sessions still use the original standalone owner derivation.
  const hasExplicitSkillIdentity = request.entryType === 'skill'
    && explicitEntryType === 'skill'
    && typeof explicitEntryId === 'string'
    && explicitEntryId.trim().length > 0
    && explicitEntryId === request.entryId;
  const requiredProjectId = hasExplicitSkillIdentity
    ? sessionProjectId
    : expectedProjectId(request);
  if (
    request.projectId !== requiredProjectId
    || sessionProjectId !== request.projectId
  ) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session does not belong to the requested project or entry.',
    );
  }

  if (explicitEntryType !== undefined && explicitEntryType !== request.entryType) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session does not belong to the requested entry type.',
    );
  }
  if (explicitEntryId !== undefined && explicitEntryId !== request.entryId) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session does not belong to the requested entry.',
    );
  }

  const agentType = session['agentType'];
  const agentTypeMatches = request.entryType === 'agent'
    ? typeof agentType === 'string' && agentType !== 'skill' && agentType !== 'role-agent'
    : typeof agentType === 'string' && SUPPORTED_AGENT_TYPES[request.entryType].has(agentType);
  if (!agentTypeMatches) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session Agent type does not match the requested entry.',
    );
  }
}

export function assertSessionMessageOwnership(
  session: unknown,
  scope: AgentSessionMessageScope,
): void {
  if (!isRecord(session)) {
    throw new RestoreAgentSessionError('CORRUPT_SESSION', 'Session payload is invalid.');
  }
  const projectContext = session['projectContext'];
  if (!isRecord(projectContext)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session project context is missing.',
    );
  }
  const storedSessionId = readRequiredString(
    session,
    'sessionId',
    'Session identity is missing.',
  );
  if (storedSessionId !== scope.sessionId) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session identity does not match the message request.',
    );
  }

  const hasPersistedEntryIdentity =
    typeof projectContext['entryType'] === 'string'
    || typeof projectContext['entryId'] === 'string';
  const hasRequestedEntryIdentity = Boolean(scope.entryType && scope.entryId);

  if (hasPersistedEntryIdentity && !hasRequestedEntryIdentity) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session entry identity is required to send a message.',
    );
  }

  if (hasRequestedEntryIdentity) {
    if (!scope.projectId) {
      throw new RestoreAgentSessionError(
        'OWNERSHIP_MISMATCH',
        'Session project identity is required to send a message.',
      );
    }
    assertSessionOwnership(session, {
      sessionId: scope.sessionId,
      projectId: scope.projectId,
      entryType: scope.entryType as RestoreAgentEntryType,
      entryId: scope.entryId as string,
    });
    return;
  }

  const sessionProjectId = readRequiredString(
    projectContext,
    'projectId',
    'Session project identity is missing.',
  );
  if (scope.projectId && scope.projectId !== sessionProjectId) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session does not belong to the requested project.',
    );
  }
}

function validateOptionalSchemaVersion(session: UnknownRecord): void {
  const schemaVersion = session['schemaVersion'];
  if (
    schemaVersion !== undefined
    && schemaVersion !== 1
    && schemaVersion !== '1'
    && schemaVersion !== '1.0'
  ) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session schema version is not supported.',
    );
  }
}

function readProjectContext(session: UnknownRecord): ProjectContext {
  const rawContext = session['projectContext'];
  if (!isRecord(rawContext)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session project context is missing.',
    );
  }

  const projectId = readRequiredString(
    rawContext,
    'projectId',
    'Session project identity is missing.',
  );
  const optionalString = (field: string): string | undefined => {
    const value = rawContext[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new RestoreAgentSessionError(
        'CORRUPT_SESSION',
        `Session project context field "${field}" is invalid.`,
      );
    }
    return value;
  };

  return {
    projectId,
    ...(optionalString('entryType')
      ? { entryType: optionalString('entryType') as RestoreAgentEntryType }
      : {}),
    ...(optionalString('entryId') ? { entryId: optionalString('entryId') } : {}),
    ...(optionalString('ontologyId') ? { ontologyId: optionalString('ontologyId') } : {}),
    ...(optionalString('currentPath') ? { currentPath: optionalString('currentPath') } : {}),
    ...(optionalString('projectName') ? { projectName: optionalString('projectName') } : {}),
    ...(optionalString('userId') ? { userId: optionalString('userId') } : {}),
    ...(optionalString('outputDir') ? { outputDir: optionalString('outputDir') } : {}),
  };
}

function readRuntimeLLMConfig(session: UnknownRecord): RuntimeLLMConfig | undefined {
  const llmConfig = session['llmConfig'];
  if (llmConfig === undefined) return undefined;
  if (!isRecord(llmConfig)) {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session LLM configuration is invalid.',
    );
  }
  return { ...llmConfig } as RuntimeLLMConfig;
}

export function createRestoreAgentSessionResult(
  session: unknown,
  request: RestoreAgentSessionRequest,
): RestoreAgentSessionResult {
  assertSessionOwnership(session, request);
  validateOptionalSchemaVersion(session);

  const sessionId = readRequiredString(session, 'sessionId', 'Session identity is missing.');
  if (sessionId !== request.sessionId) {
    throw new RestoreAgentSessionError(
      'OWNERSHIP_MISMATCH',
      'Session identity does not match the restore request.',
    );
  }

  const projectContext = {
    ...readProjectContext(session),
    entryType: request.entryType,
    entryId: request.entryId,
  };
  const messages = mapSessionDisplayMessages(session['messages']);
  const toolExecutions = mapSessionToolExecutions(session['messages']);
  const agentType = session['agentType'];
  if (agentType !== undefined && typeof agentType !== 'string') {
    throw new RestoreAgentSessionError(
      'CORRUPT_SESSION',
      'Session Agent type is invalid.',
    );
  }
  const normalizedAgentType = typeof agentType === 'string' ? agentType : undefined;

  const llmConfig = readRuntimeLLMConfig(session);
  return {
    contractVersion: AGENT_SESSION_RESTORE_CONTRACT_VERSION,
    sessionId,
    projectContext,
    messages,
    toolExecutions,
    ...(normalizedAgentType ? { agentType: normalizedAgentType } : {}),
    ...(projectContext.currentPath ? { workingDirectory: projectContext.currentPath } : {}),
    ...(projectContext.outputDir ? { outputDir: projectContext.outputDir } : {}),
    ...(llmConfig ? { llmConfig } : {}),
    ...(isRecord(session["modelCapability"]) ? { modelCapability: session["modelCapability"] as unknown as import("../../../types/chat-image").ChatModelCapability } : {}),
    runtime: {
      restored: true,
      resumable: true,
    },
  };
}

export function toRestoreAgentSessionError(error: unknown): RestoreAgentSessionError {
  if (error instanceof RestoreAgentSessionError) {
    return error;
  }

  if (isRecord(error)) {
    const code = error['code'];
    if (code === 'NOT_FOUND') {
      return new RestoreAgentSessionError('NOT_FOUND', 'Session was not found.');
    }
    if (code === 'OWNERSHIP_MISMATCH') {
      return new RestoreAgentSessionError(
        'OWNERSHIP_MISMATCH',
        'Session does not belong to the requested project or entry.',
      );
    }
    if (code === 'CORRUPT_SESSION') {
      return new RestoreAgentSessionError('CORRUPT_SESSION', 'Session data is invalid.');
    }
  }

  return new RestoreAgentSessionError('RESTORE_FAILED', 'Session restore failed.');
}

export async function restoreSessionAtBoundary<TSession>(
  request: RestoreAgentSessionRequest,
  dependencies: RestoreSessionBoundaryDependencies<TSession>,
): Promise<TSession> {
  if (
    !request.sessionId
    || !request.projectId
    || !request.entryType
    || !request.entryId
  ) {
    throw new RestoreAgentSessionError(
      'RESTORE_FAILED',
      'Session restore scope is incomplete.',
    );
  }

  const session = await dependencies.getSession(request.sessionId, request.projectId);
  if (!session) {
    throw new RestoreAgentSessionError('NOT_FOUND', 'Session was not found.');
  }

  // Validate the complete persisted contract before mutating an in-process Runtime.
  // The renderer projects the same DTO again after transport, but that second check
  // must not be the first point where corrupt history is detected.
  createRestoreAgentSessionResult(session, request);

  try {
    await dependencies.hydrateRuntime(session);
  } catch (error) {
    throw toRestoreAgentSessionError(error);
  }

  return session;
}
