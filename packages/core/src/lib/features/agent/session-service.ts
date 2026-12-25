/**
 * Agent Session Storage Service
 *
 * Handles persistence of agent sessions using local file system (JSON)
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

import { parseChatFiles, parseChatImages, type ChatFileReference, type ChatImageReference } from '../../../types/chat-image';
import { mapSessionDisplayMessages, projectSessionMessageUsage } from '../../integrations/pi-agent/session-restore';
import { getDataRoot } from '../../paths';
import { jsonStore } from '../../storage/json-store';
import { readUserConfigWithProductDefaults, userLLMConfigToRuntimeLLMConfig } from '../user-config';
import { createPresentationToolReceipt } from './presentation';
import {
  assertWorkerOwner, createWorkerHistoryRecorder, isWorkerSessionId, projectWorkerHistory, readWorkerChat, validWorkerOwner, workerChatMessage,
  type WorkerHistory, type WorkerHistoryOwner,
} from './worker-history';

import type {
  AgentSession,
  SessionListItem,
  CreateSessionRequest,
  UpdateSessionRequest,
  SessionSummary,
  SessionStatistics,
  AgentMessage,
} from '../../../types/agent';
import type { AssistantTurnV1 } from '../../integrations/pi-agent/assistant-window';
import type { AgentTaskRuntimePersistenceV1 } from '../../integrations/pi-agent/task-runtime';

/**
 * Session directory for storage (global fallback)
 */
const SESSIONS_DIR = 'sessions';
const SESSION_TITLE_LENGTH = 32;
const INTERNAL_ROLE_INTRO_PREFIX = '你好！请根据你的人设';
const GENERIC_MESSAGE = /^(?:你好|您好|hi|hello|在吗|继续|开始|好的?|可以|收到|谢谢|ok|嗯+)[!！,.，。?？~～\s]*$/i;
const GENERIC_ACTION = /^(?:打开|打开了么|开始授权|创建(?:一个|一条)?(?:文件夹|文件|文档|待办|任务)|更新.+情况|优先级\s*\d+)$/i;

/**
 * 会话元数据索引（sidecar）。listSessions 高频且只依赖这些字段，
 * 全量读每个会话文件（含全部 messages）在历史变大后会造成主进程同步 JSON.parse 卡顿
 * （Windows 上叠加 Defender 每文件扫描可直接触发未响应）。
 * 发布会话文件时同步维护索引；
 * 索引与文件 mtime/size 失配时回退全量扫描并重建。
 */
interface SessionIndexEntry {
  sessionId: string;
  projectId: string;
  projectName: string;
  status: AgentSession['status'];
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount?: number;
  summary?: string;
  agentType?: string;
  fileMtimeMs: number;
  fileSize: number;
}

interface SessionIndexFile {
  version: '1';
  updatedAt: string;
  entries: SessionIndexEntry[];
}

// 同 ID 在同一毫秒删除又重建时，createdAt 和 updatedAt 都可能相同。
// 仅显式创建时分配，旧记录不回填，也不进入列表或恢复投影。
type StoredSession = AgentSession & {
  storageGeneration?: string;
  /** A denial marker only. No workspace or capability survives a process restart. */
  itemWorker?: true;
  workerCursor?: number;
  /** Compatibility for execution sessions saved before chat transcript storage. */
  workerHistory?: WorkerHistory;
};

function sameSnapshot(current: StoredSession, previous: StoredSession): boolean {
  return current.sessionId === previous.sessionId
    && current.projectContext?.projectId === previous.projectContext?.projectId
    && current.storageGeneration === previous.storageGeneration
    && current.createdAt === previous.createdAt
    && current.updatedAt === previous.updatedAt;
}

export interface AgentTaskRuntimeSessionRecord {
  readonly sessionId: string;
  readonly projectId: string;
  readonly updatedAt: number;
  readonly taskRuntime: AgentTaskRuntimePersistenceV1;
}

// Next 的不同路由 bundle、热重载及独立服务实例必须共享同一组文件队列。
const queuesKey = Symbol.for('originos.agentSession.fileQueues');
const shared = globalThis as typeof globalThis & { [queuesKey]?: Map<string, Promise<void>> };
const queues = shared[queuesKey] ??= new Map<string, Promise<void>>();

function serialize<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(getDataRoot(), filePath);
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  // 失败只交给本次调用者，后继操作仍可重读已提交版本并重试。
  const tail = result.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

type AssistantTurnReceipt =
  | { type: 'user'; content: string; images?: ChatImageReference[]; chatFiles?: ChatFileReference[] }
  | { type: 'tool'; toolCallId: string; toolName: string; result?: unknown; isError?: boolean }
  | {
      type: 'final';
      state: 'completed' | 'stopped' | 'failed';
      content?: string;
      images?: ChatImageReference[];
      usage?: AgentMessage['usage'];
      contextTokenEstimate?: AgentMessage['contextTokenEstimate'];
    };

function sessionError(code: 'REQUEST_CONFLICT' | 'STALE_EXECUTION' | 'NOT_FOUND' | 'INVALID_REQUEST'): never {
  throw Object.assign(new Error(code), { code });
}

function withRuntimeModel(session: AgentSession): AgentSession {
  if (session.llmConfig) return session;
  const llmConfig = userLLMConfigToRuntimeLLMConfig(readUserConfigWithProductDefaults().llm);
  return llmConfig ? { ...session, llmConfig } : session;
}

function userMessageText(message: AgentMessage): string {
  let content = message.content.trim();
  if (content.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(content);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const text = (value as Record<string, unknown>)['text'];
        if (typeof text === 'string') {
          content = text;
        }
      }
    } catch { /* Plain user text that happens to start with `{`. */ }
  }
  if (content.startsWith('Perception event:')) {
    const bodyStart = content.indexOf('\n\n');
    if (bodyStart >= 0) {
      content = content.slice(bodyStart + 2);
    }
  }
  return content.replace(/\s+/g, ' ').trim()
    .replace(/^@\S+\s+/, '')
    .replace(/^(?:请|麻烦)?(?:再|直接|先|在)?(?:帮我|为我|给我)\s*/, '');
}

function sessionTitle(messages: readonly AgentMessage[]): string | undefined {
  const candidates = messages
    .filter((message) => message.role === 'user')
    .map(userMessageText)
    .filter((content) => content && !content.startsWith(INTERNAL_ROLE_INTRO_PREFIX) && !GENERIC_MESSAGE.test(content));
  const normalized = candidates.reduce((best, content) => {
    if (!best) {
      return content;
    }
    const score = content.length - (GENERIC_ACTION.test(content) ? 1000 : 0);
    const bestScore = best.length - (GENERIC_ACTION.test(best) ? 1000 : 0);
    return score > bestScore ? content : best;
  }, '');
  const characters = Array.from(normalized);
  if (!characters.length) {
    return undefined;
  }
  return characters.length > SESSION_TITLE_LENGTH
    ? `${characters.slice(0, SESSION_TITLE_LENGTH).join('')}…`
    : normalized;
}

function appendMessage(session: AgentSession, message: Omit<AgentMessage, 'id' | 'timestamp'>): void {
  session.messages.push({ ...message, id: uuidv4(), timestamp: Date.now() });
  if (!session.summary && message.role === 'user') {
    session.summary = sessionTitle(session.messages);
  }
}

/** 仅使用已核验的原发送轮次。消息 ID 在首次提交时生成，重放时保留原记录。 */
function applyAssistantReceipt(
  session: AgentSession,
  { requestId, streamId }: AssistantTurnV1,
  receipt: AssistantTurnReceipt,
): boolean {
  const binding = { assistantRequestId: requestId, assistantStreamId: streamId };
  const messages = session.messages.filter(message => message.metadata?.['assistantRequestId'] === requestId);
  if (messages.some(message => message.metadata?.['assistantStreamId'] !== streamId)) {
    sessionError('REQUEST_CONFLICT');
  }
  const user = messages.find(message => message.role === 'user');
  if (receipt.type === 'user') {
    const images = parseChatImages(receipt.images);
    const chatFiles = parseChatFiles(receipt.chatFiles, receipt.content, images);
    if (user) {
      if (user.content !== receipt.content || JSON.stringify(user.metadata?.['images'] ?? []) !== JSON.stringify(images)
        || JSON.stringify(user.metadata?.['chatFiles']) !== JSON.stringify(chatFiles)) {
        sessionError('REQUEST_CONFLICT');
      }
      return false;
    }
    if (!receipt.content.trim() && !images.length) sessionError('INVALID_REQUEST');
    appendMessage(session, {
      role: 'user', content: receipt.content,
      metadata: { ...binding, ...(images.length ? { images } : {}), ...(chatFiles && { chatFiles }) },
    });
    return true;
  }
  if (!user) sessionError('STALE_EXECUTION');
  if (receipt.type === 'tool' && messages.some(message =>
    message.role === 'toolResult' && message.toolCallId === receipt.toolCallId
  )) return false;

  const settled = messages.find(message => message.metadata?.['assistantTurnState']);
  if (settled) {
    if (receipt.type === 'final' && settled.metadata?.['assistantTurnState'] === receipt.state) return false;
    sessionError('STALE_EXECUTION');
  }
  // 旧轮的迟到通知不能追加到新一轮的历史末尾。
  if (session.messages.slice(session.messages.indexOf(user) + 1).some(message => message.role === 'user')) {
    sessionError('STALE_EXECUTION');
  }
  if (receipt.type === 'tool') {
    const tool = createPresentationToolReceipt({ ...receipt, sessionId: session.sessionId });
    if (!tool) return false;
    appendMessage(session, { ...tool, metadata: { ...tool.metadata, ...binding } });
    return true;
  }

  const metadata = { ...binding, assistantTurnState: receipt.state };
  const usage = projectSessionMessageUsage(receipt.usage, receipt.contextTokenEstimate);
  const [visible] = mapSessionDisplayMessages([{
    role: 'assistant', content: receipt.content ?? '', metadata: { images: receipt.images },
  }]);
  if (visible) {
    appendMessage(session, {
      role: 'assistant', content: visible.content,
      metadata: { ...metadata, ...(visible.images ? { images: visible.images } : {}) },
      ...usage,
    });
  } else {
    // 首字前停止或仅有工具回执时，保留原提问，绝不合成助手回复。
    user.metadata = { ...user.metadata, ...metadata };
    Object.assign(user, usage);
  }
  return true;
}

/**
 * Get project-specific session directory
 */
function getProjectSessionsDir(projectId: string): string {
  return `projects/${projectId}/sessions`;
}

/**
 * Check if a session ID is valid (UUID or custom format)
 * UUID: 550e8400-e29b-41d4-a716-446655440000
 * Custom: session-{prefix}-{timestamp} or any alphanumeric with dashes
 */
function isValidSessionId(sessionId: string): boolean {
  // UUID pattern
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // Custom session ID pattern: allows session-{prefix}-{timestamp} or similar
  const customPattern = /^[a-zA-Z0-9_-]+$/;

  return uuidPattern.test(sessionId) || (sessionId.length > 0 && customPattern.test(sessionId));
}

/**
 * Agent Session Service
 */
export class AgentSessionService {
  private store = jsonStore;
  private readonly listSessionsInFlight = new Map<string, Promise<SessionListItem[]>>();

  /**
   * Create a new session
   */
  async createSession(request: CreateSessionRequest, origin?: 'item-worker'): Promise<AgentSession> {
    // Use provided sessionId or generate a new UUID
    const sessionId = request.sessionId || uuidv4();
    const now = Date.now();

    const session: StoredSession = {
      sessionId,
      storageGeneration: uuidv4(),
      ...(origin === 'item-worker' && { itemWorker: true }),
      createdAt: now,
      updatedAt: now,
      status: 'active',
      messages: [],
      projectContext: {
        projectId: request.projectId,
        projectName: request.projectName,
        ...request.projectContext,
      },
      systemPrompt: request.systemPrompt || '',
      agentType: request.agentType || 'generic',
      config: {
        sessionId,
        systemPrompt: request.systemPrompt,
        agentType: request.agentType,
      },
      ...(request.llmConfig ? { llmConfig: request.llmConfig } : {}),
    };

    const sessionPath = this.getSessionPath(sessionId, session.projectContext.projectId);
    await serialize(sessionPath, async () => {
      if (await this.store.exists(sessionPath)) sessionError('REQUEST_CONFLICT');
      await this.writeSession(sessionPath, session);
    });

    return session;
  }

  /**
   * 保存已读取的完整快照。新建必须走 createSession，删除后的迟到保存不能重建会话。
   */
  async saveSession(session: AgentSession): Promise<void> {
    const projectId = session.projectContext?.projectId;
    const sessionPath = this.getSessionPath(session.sessionId, projectId);
    await serialize(sessionPath, async () => {
      // 旧入口仍会 getSession 后整份保存，拒绝用过期快照覆盖期间提交的消息或任务。
      const current = await this.getSession(session.sessionId, projectId, { skipLlmConfigBackfill: true });
      if (!current) sessionError('NOT_FOUND');
      if (!sameSnapshot(current, session)) sessionError('REQUEST_CONFLICT');
      await this.writeSession(sessionPath, session);
    });
  }

  private async mutateSession(
    sessionId: string,
    projectId: string | undefined,
    apply: (session: AgentSession) => boolean,
  ): Promise<AgentSession | null> {
    const sessionPath = this.getSessionPath(sessionId, projectId);
    return serialize(sessionPath, async () => {
      // 用户配置只在读取时回填，避免把运行时凭据随消息或任务快照写入历史。
      const session = await this.getSession(sessionId, projectId, { skipLlmConfigBackfill: true });
      if (!session) return null;
      if (session.sessionId !== sessionId || (projectId && session.projectContext?.projectId !== projectId)) {
        sessionError('REQUEST_CONFLICT');
      }
      // Board transcripts are read-only to ordinary chat updates and message appends.
      if ('itemWorker' in session || 'workerCursor' in session || 'workerHistory' in session) sessionError('REQUEST_CONFLICT');
      const changed = apply(session);
      const result = withRuntimeModel(session);
      if (changed) {
        await this.writeSession(sessionPath, session);
        result.updatedAt = session.updatedAt;
      }
      return result;
    });
  }

  /**
   * 先在同目录落完整的 DataFile，再原子替换。临时文件不以 .json 结尾，
   * 扫描与直接读取只能看到已发布版本。正文可并行准备，发布与索引扫描互斥。
   */
  private async replaceFile(
    filePath: string,
    data: AgentSession | SessionIndexFile,
    publish: (rename: () => Promise<void>) => Promise<void> = rename => rename(),
  ): Promise<void> {
    const temporary = `${filePath}.${uuidv4()}.tmp`;
    const root = getDataRoot();
    try {
      await this.store.write(temporary, data);
      await publish(() => fs.rename(path.join(root, temporary), path.join(root, filePath)));
    } catch (error) {
      await this.store.delete(temporary);
      throw error;
    }
  }

  // 锁顺序固定为会话 → 索引。索引内只读已发布的快照，绝不反向等待会话队列。
  private async writeSession(sessionPath: string, session: AgentSession): Promise<void> {
    const indexPath = this.getIndexPath(path.posix.dirname(sessionPath));
    const updatedAt = Math.max(Date.now(), (session.updatedAt ?? 0) + 1);
    const snapshot = { ...session, updatedAt };
    await this.replaceFile(sessionPath, snapshot, rename => serialize(indexPath, async () => {
      await rename();
      if (!isWorkerSessionId(session.sessionId)) await this.upsertIndexEntry(snapshot, sessionPath, indexPath);
    }));
    session.updatedAt = updatedAt;
  }

  /**
   * Get session by ID
   *
   * skipLlmConfigBackfill：列表类场景（逐个扫描会话文件）关闭 llmConfig 兜底，
   * 避免 N 次同步 user-config.json 读（Defender 下每文件打开额外 +10~50ms）。
   * 读取方拿到 session 后自行单次回填即可。
   */
  async getSession(
    sessionId: string,
    projectId?: string,
    options?: { skipLlmConfigBackfill?: boolean },
  ): Promise<AgentSession | null> {
    const sessionPath = this.getSessionPath(sessionId, projectId);

    const sessionData = await this.store.read<AgentSession>(sessionPath);
    const session = sessionData?.data ?? null;
    return session && !options?.skipLlmConfigBackfill ? withRuntimeModel(session) : session;
  }

  private async workerSession(owner: WorkerHistoryOwner): Promise<StoredSession> {
    if (!validWorkerOwner(owner)) sessionError('INVALID_REQUEST');
    const root = await fs.realpath(getDataRoot());
    const file = path.join(root, this.getSessionPath(owner.sessionId, owner.agentId));
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || await fs.realpath(file) !== file) sessionError('INVALID_REQUEST');
    const session = await this.getSession(owner.sessionId, owner.agentId, { skipLlmConfigBackfill: true });
    if (!session) sessionError('NOT_FOUND');
    assertWorkerOwner(session, owner);
    return session;
  }

  /** Only the executing Worker opens a recorder. Snapshot saves fence deletion/recreation via sameSnapshot. */
  async beginWorkerHistory(owner: WorkerHistoryOwner) {
    const session = await this.workerSession(owner);
    if (session.workerHistory || session.workerCursor !== undefined || session.messages.length) sessionError('REQUEST_CONFLICT');
    const save = async (history: WorkerHistory): Promise<void> => {
      session.workerCursor = history.events.at(-1)?.sequence ?? 0;
      session.messages = history.events.map(workerChatMessage);
      await this.saveSession(session);
    };
    await save({ sessionId: owner.sessionId, events: [], truncated: false });
    return createWorkerHistoryRecorder(owner, save);
  }

  /** No history enumeration, runtime lookup, hydration, model backfill or index repair. */
  async readWorkerHistory(owner: WorkerHistoryOwner, legacy: boolean): Promise<WorkerHistory | null> {
    const session = await this.workerSession(owner);
    if (session.workerCursor !== undefined) return readWorkerChat(owner, session.messages, session.workerCursor);
    return projectWorkerHistory(owner, session.workerHistory, legacy ? session.messages : undefined);
  }

  /**
   * Update session partially
   */
  async updateSession(
    sessionId: string,
    updates: UpdateSessionRequest,
    projectId?: string,
  ): Promise<AgentSession | null> {
    return this.mutateSession(sessionId, projectId, session => {
      if (updates.messages) {
        session.messages = updates.messages;
        if (!session.summary) session.summary = sessionTitle(updates.messages);
      }
      if (updates.status) session.status = updates.status;
      if (updates.projectContext) {
        if (updates.projectContext.projectId !== undefined
          && updates.projectContext.projectId !== session.projectContext.projectId) sessionError('REQUEST_CONFLICT');
        session.projectContext = { ...session.projectContext, ...updates.projectContext };
      }
      if (updates.summary !== undefined) session.summary = updates.summary;
      if (updates.llmConfig !== undefined) session.llmConfig = updates.llmConfig;
      if (updates.taskRuntime !== undefined) session.taskRuntime = updates.taskRuntime;
      return true;
    });
  }

  /**
   * Add message to session
   */
  async addMessage(
    sessionId: string,
    message: Omit<AgentMessage, 'id' | 'timestamp'>,
    projectId?: string,
  ): Promise<AgentSession | null> {
    return this.mutateSession(sessionId, projectId, session => {
      appendMessage(session, message);
      return true;
    });
  }

  /** 由宿主先验证归属并仲裁终态。重复回执不改写历史，写入失败可按原轮次重试。 */
  async saveAssistantTurn(
    turn: AssistantTurnV1,
    projectId: string,
    receipt: AssistantTurnReceipt,
  ): Promise<AgentSession> {
    if (!projectId || !turn.sessionId || !turn.streamId || !turn.requestId) sessionError('INVALID_REQUEST');
    const session = await this.mutateSession(turn.sessionId, projectId, current =>
      applyAssistantReceipt(current, turn, receipt));
    if (!session) sessionError('NOT_FOUND');
    return session;
  }

  /**
   * Delete session
   */
  async deleteSession(sessionId: string, projectId?: string): Promise<boolean> {
    const sessionPath = this.getSessionPath(sessionId, projectId);
    const indexPath = this.getIndexPath(path.posix.dirname(sessionPath));
    return serialize(sessionPath, () => serialize(indexPath, async () => {
      if (!await this.store.exists(sessionPath)) return false;
      const deleted = await this.store.delete(sessionPath);
      if (deleted) await this.removeIndexEntry(sessionId, indexPath);
      return deleted;
    }));
  }

  /**
   * List all sessions
   *
   * 优先读取元数据索引 sidecar（一次小文件读代替 N 次全量会话文件读），
   * 索引缺失/损坏/与文件 mtime+size 失配时回退全量扫描并重建索引。
   */
  async listSessions(projectId?: string): Promise<SessionListItem[]> {
    const sessionsDir = projectId ? getProjectSessionsDir(projectId) : SESSIONS_DIR;
    const indexPath = this.getIndexPath(sessionsDir);
    const requestKey = path.resolve(getDataRoot(), indexPath);
    const existing = this.listSessionsInFlight.get(requestKey);
    if (existing) {
      return existing;
    }

    const request = serialize(indexPath, () => this.listSessionsInternal(projectId));
    this.listSessionsInFlight.set(requestKey, request);
    try {
      return await request;
    } finally {
      if (this.listSessionsInFlight.get(requestKey) === request) {
        this.listSessionsInFlight.delete(requestKey);
      }
    }
  }

  private async listSessionsInternal(projectId?: string): Promise<SessionListItem[]> {
    // Determine which directory to scan
    const sessionsDir = projectId
      ? `${getProjectSessionsDir(projectId)}/`
      : `${SESSIONS_DIR}/`;

    // Get all session files from the sessions directory
    const files = await this.store.listFiles(sessionsDir);
    const validSessionIds = files
      .map((file) => file.replace('.json', ''))
      .filter(id => isValidSessionId(id) && !isWorkerSessionId(id));

    const indexed = await this.tryReadIndex(sessionsDir, validSessionIds, projectId ?? null);
    if (indexed) {
      return indexed;
    }

    // Fallback: full scan (reads every session file) then rebuild the index
    const sessions: SessionListItem[] = [];
    const loadedSessions: Array<AgentSession | null> = [];
    // Keep disk reads concurrent, but yield between bounded batches. On Windows an
    // old role can contain hundreds of session files and Defender adds latency to
    // every open; a serial scan made the Electron main process appear frozen.
    const batchSize = 12;
    for (let offset = 0; offset < validSessionIds.length; offset += batchSize) {
      const batch = validSessionIds.slice(offset, offset + batchSize);
      loadedSessions.push(...await Promise.all(batch.map((sessionId) => (
        this.getSession(sessionId, projectId, { skipLlmConfigBackfill: true })
      ))));
      if (offset + batchSize < validSessionIds.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    for (let index = 0; index < validSessionIds.length; index += 1) {
      const sessionId = validSessionIds[index]!;
      const session = loadedSessions[index];

      if (session) {
        // Skip sessions with missing projectContext (defensive)
        if (!session.projectContext) {
          console.warn(`[AgentSessionService] Session ${sessionId} missing projectContext, skipping`);
          continue;
        }

        // Filter by projectId if provided
        if (projectId && session.projectContext.projectId !== projectId) {
          continue;
        }

        sessions.push(this.toSessionListItem(session));
      }
    }

    const sorted = sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    await this.rebuildIndex(sessionsDir, validSessionIds, sessions, projectId ?? null);
    return sorted;
  }

  async listTaskRuntimeSessions(
    projectId: string,
  ): Promise<readonly AgentTaskRuntimeSessionRecord[]> {
    const files = await this.store.listFiles(`${getProjectSessionsDir(projectId)}/`);
    const records: AgentTaskRuntimeSessionRecord[] = [];
    for (const file of files) {
      const sessionId = file.replace('.json', '');
      if (!isValidSessionId(sessionId) || isWorkerSessionId(sessionId)) continue;
      const session = await this.getSession(sessionId, projectId, { skipLlmConfigBackfill: true });
      if (
        session?.projectContext?.projectId !== projectId
        || !session.taskRuntime
      ) continue;
      records.push({
        sessionId,
        projectId,
        updatedAt: session.updatedAt,
        taskRuntime: session.taskRuntime,
      });
    }
    return records.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  /**
   * Get session summary
   */
  async getSessionSummary(sessionId: string, projectId?: string): Promise<SessionSummary | null> {
    const session = await this.getSession(sessionId, projectId);
    if (!session) {
      return null;
    }

    return this.generateSummary(session);
  }

  /**
   * Get project statistics
   */
  async getProjectStatistics(projectId: string): Promise<SessionStatistics> {
    const sessions = await this.listSessions(projectId);

    const totalSessions = sessions.length;
    const activeSessions = sessions.filter(s => s.status === 'active').length;
    const completedSessions = sessions.filter(
      s => s.status === 'completed',
    ).length;
    const totalMessages = sessions.reduce((sum, s) => sum + s.messageCount, 0);
    const averageMessagesPerSession =
      totalSessions > 0 ? totalMessages / totalSessions : 0;

    return {
      totalSessions,
      activeSessions,
      completedSessions,
      totalMessages,
      averageMessagesPerSession: Math.round(averageMessagesPerSession),
    };
  }

  /**
   * Auto-generate summary from session messages
   */
  async autoGenerateSummary(sessionId: string, projectId?: string): Promise<string> {
    const session = await this.getSession(sessionId, projectId);
    if (!session || session.messages.length === 0) {
      return 'Empty session';
    }

    const summary = this.generateSummary(session);

    // Create a summary text
    const userMessages = session.messages.filter((m: AgentMessage) => m.role === 'user');
    const firstUserMessage =
      userMessages[0]?.content?.substring(0, 50) || 'No content';
    const topic =
      userMessages.length > 0
        ? firstUserMessage
        : 'System initialization';

    return `${topic}... (${summary.totalMessages} messages)`;
  }

  /**
   * Convert session to list item
   */
  private toSessionListItem(session: AgentSession): SessionListItem {
    // Defensive: ensure projectContext exists
    const projectContext = session.projectContext ?? {
      projectId: 'unknown',
      projectName: 'Unknown Project',
    };

    return {
      sessionId: session.sessionId,
      projectId: projectContext.projectId,
      projectName: projectContext.projectName,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messages?.length ?? 0,
      userMessageCount: (session.messages ?? []).filter((message) =>
        message.role === 'user' && !userMessageText(message).startsWith(INTERNAL_ROLE_INTRO_PREFIX)
      ).length,
      summary: sessionTitle(session.messages ?? []) || session.summary,
      agentType: session.agentType,
    };
  }

  /**
   * Generate summary from session
   */
  private generateSummary(session: AgentSession): SessionSummary {
    const totalMessages = session.messages.length;
    const userMessages = session.messages.filter((m: AgentMessage) => m.role === 'user').length;
    const assistantMessages = session.messages.filter(
      (m: AgentMessage) => m.role === 'assistant',
    ).length;
    const toolCalls = session.messages.reduce(
      (sum: number, m: AgentMessage) => sum + (m.toolResults?.length ?? 0),
      0,
    );
    const firstMessage = session.messages[0]?.content?.substring(0, 100);
    const lastMessage = session.messages[session.messages.length - 1]?.content?.substring(
      0,
      100,
    );

    return {
      totalMessages,
      userMessages,
      assistantMessages,
      toolCalls,
      firstMessage,
      lastMessage,
    };
  }

  /**
   * Get session file path
   * If projectId is available in session, use project-specific path
   */
  private getSessionPath(sessionId: string, projectId?: string): string {
    // 保留 sidecar 路径，避免正文队列以索引为键并再次等待自身。
    if (/[/\\]/.test(sessionId) || sessionId.toLowerCase() === '.sessions-index') {
      sessionError('INVALID_REQUEST');
    }
    if (projectId) {
      return `${getProjectSessionsDir(projectId)}/${sessionId}.json`;
    }
    return `${SESSIONS_DIR}/${sessionId}.json`;
  }

  // ── Session metadata index (sidecar) ──────────────────────────

  /**
   * 索引文件路径：`{sessionsDir}/.sessions-index.json`。
   * 文件名不以合法 session id 形态出现在 listFiles 过滤后的集合里
   * （listFiles 只保留 .json 后缀，这里以 `.` 开头 + 非 UUID 格式，isValidSessionId 会拒绝），
   * 不会与真实会话文件混淆。
   */
  private getIndexPath(sessionsDir: string): string {
    return path.posix.join(sessionsDir, '.sessions-index.json');
  }

  /**
   * 尝试用索引直接返回列表。索引有效的前提：
   * 1. 索引存在且可解析；
   * 2. 条目集合与目录中的合法会话文件完全一致；
   * 3. 每个条目的 fileMtimeMs/fileSize 与会话文件当前 stat 一致。
   * 任一不满足返回 null，由调用方回退全量扫描。
   */
  private async tryReadIndex(
    sessionsDir: string,
    sessionIds: string[],
    projectId: string | null,
  ): Promise<SessionListItem[] | null> {
    try {
      const indexData = await this.store.read<SessionIndexFile>(this.getIndexPath(sessionsDir));
      if (!indexData?.data || indexData.data.version !== '1' || !Array.isArray(indexData.data.entries)) {
        return null;
      }

      const entries = new Map(indexData.data.entries.map((entry) => [entry.sessionId, entry]));
      if (entries.size !== sessionIds.length || entries.size !== indexData.data.entries.length) {
        return null;
      }

      const validated = await Promise.all(sessionIds.map(async (sessionId) => {
        const entry = entries.get(sessionId);
        if (!entry || typeof entry.userMessageCount !== 'number') {
          return null;
        }
        const stat = await this.store.stat(`${sessionsDir}${sessionId}.json`);
        if (!stat || stat.mtimeMs !== entry.fileMtimeMs || stat.size !== entry.fileSize) {
          return null;
        }
        if (projectId && entry.projectId !== projectId) {
          return undefined;
        }
        return this.indexEntryToListItem(entry);
      }));
      if (validated.some((item) => item === null)) return null;
      const items = validated.filter((item): item is SessionListItem => item !== undefined);
      return items.sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      // 索引读取/校验失败一律回退全量扫描，不影响功能正确性
      return null;
    }
  }

  /**
   * 全量扫描后重建索引。写索引失败静默忽略（下次继续走回退路径）。
   */
  private async rebuildIndex(
    sessionsDir: string,
    sessionIds: string[],
    items: SessionListItem[],
    projectId: string | null,
  ): Promise<void> {
    try {
      const itemStats = await Promise.all(items.map(async (item) => ({
        item,
        stat: await this.store.stat(`${sessionsDir}${item.sessionId}.json`),
      })));
      const entries: SessionIndexEntry[] = [];
      for (const { item, stat } of itemStats) {
        if (!stat) continue;
        entries.push({
          ...item,
          status: item.status as SessionIndexEntry['status'],
          fileMtimeMs: stat.mtimeMs,
          fileSize: stat.size,
        });
      }
      // 扫描中被过滤掉的会话（如 projectContext 缺失）也要记录 stat，
      // 否则它们的文件存在会让条目数校验永久失配，索引永远无法生效。
      const itemIds = new Set(items.map((item) => item.sessionId));
      const skippedIds = sessionIds.filter((sessionId) => !itemIds.has(sessionId));
      const skipped = await Promise.all(skippedIds.map(async (sessionId) => ({
        sessionId,
        stat: await this.store.stat(`${sessionsDir}${sessionId}.json`),
        session: await this.getSession(sessionId, projectId ?? undefined, { skipLlmConfigBackfill: true }),
      })));
      for (const { sessionId, stat, session } of skipped) {
        if (!stat) continue;
        const item = session ? this.toSessionListItem(session) : {
          sessionId,
          projectId: projectId ?? 'unknown',
          projectName: 'Unknown',
          status: 'active' as const,
          createdAt: stat.mtimeMs,
          updatedAt: stat.mtimeMs,
          messageCount: 0,
        };
        entries.push({
          ...item,
          status: item.status as SessionIndexEntry['status'],
          fileMtimeMs: stat.mtimeMs,
          fileSize: stat.size,
        });
      }
      await this.replaceFile(this.getIndexPath(sessionsDir), {
        version: '1' as const,
        updatedAt: new Date().toISOString(),
        entries,
      });
    } catch {
      console.warn('[AgentSessionService] Failed to rebuild session index');
    }
  }

  private async upsertIndexEntry(session: AgentSession, sessionPath: string, indexPath: string): Promise<void> {
    try {
      const stat = await this.store.stat(sessionPath);
      if (!stat) throw new Error('SESSION_STAT_FAILED');

      const indexData = await this.store.read<SessionIndexFile>(indexPath);
      const entries = (indexData?.data?.version === '1' && Array.isArray(indexData.data.entries))
        ? indexData.data.entries
        : [];
      const item = this.toSessionListItem(session);
      const next = entries.filter((entry) => entry.sessionId !== session.sessionId);
      next.push({
        ...item,
        status: item.status as SessionIndexEntry['status'],
        fileMtimeMs: stat.mtimeMs,
        fileSize: stat.size,
      });
      await this.replaceFile(indexPath, {
        version: '1' as const,
        updatedAt: new Date().toISOString(),
        entries: next,
      });
    } catch {
      // 即使新旧文件在低精度文件系统上同大小、同 mtime，也不再信任旧索引。
      await this.store.delete(indexPath);
      console.warn('[AgentSessionService] Failed to update session index entry');
    }
  }

  private async removeIndexEntry(sessionId: string, indexPath: string): Promise<void> {
    try {
      const indexData = await this.store.read<SessionIndexFile>(indexPath);
      if (indexData?.data?.version !== '1' || !Array.isArray(indexData.data.entries)) {
        return;
      }

      const next = indexData.data.entries.filter((entry) => entry.sessionId !== sessionId);
      if (next.length === indexData.data.entries.length) {
        return;
      }

      await this.replaceFile(indexPath, {
        version: '1' as const,
        updatedAt: new Date().toISOString(),
        entries: next,
      });
    } catch {
      await this.store.delete(indexPath);
      console.warn('[AgentSessionService] Failed to remove session index entry');
    }
  }

  private indexEntryToListItem(entry: SessionIndexEntry): SessionListItem {
    return {
      sessionId: entry.sessionId,
      projectId: entry.projectId,
      projectName: entry.projectName,
      status: entry.status,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      messageCount: entry.messageCount,
      userMessageCount: entry.userMessageCount,
      summary: entry.summary,
      agentType: entry.agentType,
    };
  }
}

/**
 * Export singleton instance
 */
export const agentSessionService = new AgentSessionService();
