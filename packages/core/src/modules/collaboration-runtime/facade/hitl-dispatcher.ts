import { ChatImageError, parseChatImages, type ChatImageReference } from '../../../types/chat-image';
import { prepareChatImages } from '../../../lib/integrations/pi-agent/chat-images';
import { createAutoModel, createRuntimeModel } from '../../../lib/integrations/pi-agent/server-config';
import { collaborationImageRoot } from './chat-images';
/**
 * Facade — HITL 用户回复路由
 *
 * 迁移自 src/lib/collaboration-runtime-service/index.ts（Story 9.38）
 * 职责：sendMessageToSupervisor、respondToHumanReview
 *
 * 依赖：session-store（sessions、eventStores、blackboards）、event-bus（eventEmitter）
 */

import path from "path";
import { getDataRoot } from '../../../lib/paths';
import { normalizeRuntimeLLMConfig } from "../../../lib/integrations/pi-agent/llm-config";
import { readUserConfigWithProductDefaults, userLLMConfigToRuntimeLLMConfig } from "../../../lib/features/user-config";
import { Blackboard } from "../../../modules/collaboration-runtime/session/blackboard";
import { FsEventStore } from "../../../modules/collaboration-runtime/session/fs-event-store";
import type { RuntimeEvent } from "../../../modules/collaboration-runtime/session/types";
import type { RuntimeLLMConfig } from "../../../lib/integrations/pi-agent/llm-config";
import type { CollaborationMessageIntent } from "../../../types/collaboration-message";
import { decideCollaborationMessageIngress } from './message-ingress';

import {
  sessions,
  eventStores,
  blackboards,
  loadPersistedSessions,
  buildContinuationGoal,
  queueSessionMessage,
  updateFormalObjective,
  saveProjectSessions,
} from "./session-store";
import { eventEmitter } from "./event-bus";

// startDag 需要前向引用，通过 setStartDag 注入（避免循环依赖）
let _startDag: ((session: import("../../../modules/collaboration-runtime/session/types").CollaborationSession, store: FsEventStore, id: string) => Promise<{ status: string; result: unknown }>) | null = null;

export function setStartDag(fn: (session: import("../../../modules/collaboration-runtime/session/types").CollaborationSession, store: FsEventStore, id: string) => Promise<{ status: string; result: unknown }>): void {
  _startDag = fn;
}

// resumeSupervisorHitl 需要前向引用，通过 setResumeSupervisorHitl 注入（避免循环依赖）
let _resumeSupervisorHitl: ((sessionId: string, userReply: string, workerId?: string) => boolean) | null = null;

export function setResumeSupervisorHitl(fn: (sessionId: string, userReply: string, workerId?: string) => boolean): void {
  _resumeSupervisorHitl = fn;
}

function summarizeRuntimeLLMConfig(config?: RuntimeLLMConfig): Record<string, unknown> {
  if (!config) return { provided: false };
  const credentialSource = config.anthropicCredentialSource
    ?? (config.anthropicAuthToken ? "anthropicAuthToken" : undefined)
    ?? (config.anthropicApiKey ? "anthropicApiKey" : undefined)
    ?? (config.authToken ? "authToken" : undefined)
    ?? (config.apiKey ? "apiKey" : undefined);
  return {
    provided: true,
    provider: config.provider ?? "default",
    model: config.model ?? "default",
    baseUrl: config.anthropicBaseUrl ?? config.baseUrl ?? "default",
    hasCredential: Boolean(config.anthropicAuthToken || config.anthropicApiKey || config.authToken || config.apiKey),
    credentialSource: credentialSource ?? "none",
    maxTokens: config.maxTokens ?? "default",
  };
}

function logRuntime(phase: string, data: Record<string, unknown>): void {
  console.error(`[MultiAgentRuntime] ${phase} ${JSON.stringify(data)}`);
}

/**
 * 将消息中的附件引用 `[附件: name (name)]` 展开为包含绝对路径的格式。
 * 上传 API 返回的 path 是相对于 basePath 的文件名，需要补全为绝对路径。
 */
function expandAttachmentPaths(message: string, attachmentsAbsDir: string): string {
  // 匹配 [附件: filename (filename)] 格式
  return message.replace(/\[附件: ([^\]]+?) \(([^)]+)\)\]/g, (_match, displayName: string, filePath: string) => {
    // filePath 可能是纯文件名，也可能已含路径；取 basename 拼绝对路径
    const absPath = path.join(attachmentsAbsDir, path.basename(filePath));
    return `[附件: ${displayName} (${absPath})]`;
  });
}

/** 用户回复 Human Review 请求 — Story 9.34: 路由到 Supervisor，不再直接 resume Worker */
export async function respondToHumanReview(id: string, _agentId: string, response: string): Promise<{ success: boolean; error?: string }> {
  return sendMessageToSupervisor(id, response, _agentId, undefined, "hitl_response");
}

export async function sendMessageToSupervisor(
  id: string,
  message: string,
  workerId?: string,
  llmConfig?: RuntimeLLMConfig | null,
  intent: CollaborationMessageIntent = workerId ? "hitl_response" : "auto",
  imageInput?: ChatImageReference[],
): Promise<{ success: boolean; error?: string }> {
  await loadPersistedSessions();

  const session = sessions.get(id);
  if (!session) {
    return { success: false, error: `Session ${id} not found` };
  }

  const images = parseChatImages(imageInput);
  if (images.length && (workerId || intent === 'hitl_response' || intent === 'status_query')) {
    throw new ChatImageError('INVALID_IMAGE', '当前人工确认或状态查询入口不支持图片');
  }

  // 用户最新的 llmConfig 优先级更高，每次发消息时更新 session 里存的配置
  if (llmConfig !== undefined && llmConfig !== null) {
    session.config.llmConfig = normalizeRuntimeLLMConfig(llmConfig);
    logRuntime("facade.message.llm_config.request", {
      sessionId: id,
      projectId: session.projectId,
      llmConfig: summarizeRuntimeLLMConfig(session.config.llmConfig),
    });
  } else {
    const persistedConfig = userLLMConfigToRuntimeLLMConfig(readUserConfigWithProductDefaults().llm);
    if (persistedConfig) {
      session.config.llmConfig = persistedConfig;
      logRuntime("facade.message.llm_config.persisted", {
        sessionId: id,
        projectId: session.projectId,
        llmConfig: summarizeRuntimeLLMConfig(session.config.llmConfig),
      });
    } else {
      logRuntime("facade.message.llm_config.missing", {
        sessionId: id,
        projectId: session.projectId,
        llmConfig: summarizeRuntimeLLMConfig(session.config.llmConfig),
      });
    }
  }
  if (images.length) {
    const model = session.config.llmConfig ? createRuntimeModel(session.config.llmConfig) : createAutoModel();
    await prepareChatImages(collaborationImageRoot(session.projectId, id), model, images);
  }
  logRuntime("facade.message.received", {
    sessionId: id,
    projectId: session.projectId,
    status: session.status,
    workerId: workerId ?? null,
    intent,
    messageChars: message.length,
  });

  // 展开消息中的附件路径为绝对路径
  const attachmentsAbsDir = path.join(
    getDataRoot(),
    "projects", session.projectId, "collaboration-sessions", id, "attachments",
  );
  const expandedMessage = expandAttachmentPaths(message, attachmentsAbsDir) || (images.length ? '请根据图片完成当前任务' : '');

  const ingress = decideCollaborationMessageIngress({
    status: session.status,
    hasFormalExecution: Boolean(session.formalExecution || session.executionRequestId),
    workerId,
    intent,
    message: expandedMessage,
  });

  // 欢迎模式：第一条消息成为全局目标，触发 DAG 启动（greeting 阶段不含附件，使用原始消息）
  if (ingress.decision === 'accept_initial_goal') {
    session.inputImages = images.length ? images : session.inputImages ?? [];
    updateFormalObjective(session, expandedMessage);
    session.updatedAt = new Date().toISOString();

    // Recreate store/blackboard if lost (e.g. HMR)
    let store = eventStores.get(id);
    if (!store) {
      const sessionDir = path.join(getDataRoot(), "projects", session.projectId, "collaboration-sessions");
      store = new FsEventStore(sessionDir);
      eventStores.set(id, store);
      const bb = new Blackboard(id, path.join(getDataRoot(), "projects", session.projectId, "collaboration-sessions", id));
      blackboards.set(id, bb);
    }

    // 记录用户输入事件
    const userEvent: RuntimeEvent = {
      id: `evt-user-goal-${Date.now()}`,
      sessionId: id,
      seq: 0,
      type: "USER_INPUT",
      payload: { message: images.length ? message : expandedMessage, ...(images.length ? { images } : {}) },
      source: "user",
      target: "supervisor",
      timestamp: new Date().toISOString(),
    };
    void store.append(userEvent);
    eventEmitter.emit(userEvent);
    const decisionEvent: RuntimeEvent = {
      id: `evt-supervisor-decision-${Date.now()}`,
      sessionId: id,
      seq: 0,
      type: 'SUPERVISOR_DECIDE',
      payload: {
        authority: 'collaboration-message-ingress',
        decision: ingress.decision,
        reason: ingress.reason,
        inputEventId: userEvent.id,
      },
      source: 'supervisor',
      timestamp: new Date().toISOString(),
    };
    void store.append(decisionEvent);
    eventEmitter.emit(decisionEvent);

    if (_startDag) {
      await _startDag(session, store, id);
    }
    return { success: true };
  }

  const canStartNextRun = session.status === "completed"
    || session.status === "aborted"
    || session.status === "terminated";
  if (session.status !== "running" && !canStartNextRun) {
    return { success: false, error: `Session ${id} is not running (status: ${session.status})` };
  }

  // Persisted terminal sessions are commonly restored without their in-memory
  // EventStore (for example after desktop restart).  A Trigger and its Decision
  // must still be durable before we inspect or route it.
  let store = eventStores.get(id);
  if (!store) {
    store = new FsEventStore(path.join(
      getDataRoot(), 'projects', session.projectId, 'collaboration-sessions',
    ));
    eventStores.set(id, store);
  }

  // Record the user reply event (使用展开后的消息，含附件绝对路径)
  const inputEvent = {
    id: `evt-user-reply-${Date.now()}`,
    sessionId: id,
    seq: 0,
    type: "USER_REPLY_TO_SUPERVISOR" as const,
    payload: { to: "supervisor", message: expandedMessage, ...(images.length ? { images } : {}), workerId: workerId ?? null, intent },
    source: "user",
    target: "supervisor",
    timestamp: new Date().toISOString(),
  };
  const typedEvent = inputEvent as RuntimeEvent;
  eventEmitter.emit(typedEvent);
  await store.append(typedEvent);

  const decisionEvent: RuntimeEvent = {
    id: `evt-supervisor-decision-${Date.now()}`,
    sessionId: id,
    seq: 0,
    type: 'SUPERVISOR_DECIDE',
    payload: {
      authority: 'collaboration-message-ingress',
      decision: ingress.decision,
      reason: ingress.reason,
      inputEventId: inputEvent.id,
    },
    source: 'supervisor',
    timestamp: new Date().toISOString(),
  };
  await store.append(decisionEvent);
  eventEmitter.emit(decisionEvent);

  if (ingress.decision === 'inspect_terminal_run') {
    const events = await store.read(id);
    const delivery = [...events].reverse().find((event) =>
      event.type === 'ASSISTANT_MESSAGE'
      && event.source === 'supervisor'
      && (event.payload['kind'] === 'formal-run-result' || event.payload['kind'] === 'formal-run-status'));
    const content = typeof delivery?.payload['content'] === 'string'
      ? `最近一次任务的正式交付如下：\n\n${delivery.payload['content']}`
      : '当前会话最近一次任务已结束；未找到可重放的正式交付内容。请打开任务看板查看运行记录。';
    const response: RuntimeEvent = {
      id: `terminal-run-inspection-${Date.now()}`,
      sessionId: id,
      seq: 0,
      type: 'ASSISTANT_MESSAGE',
      payload: { content, kind: 'terminal-run-inspection' },
      source: 'supervisor',
      timestamp: new Date().toISOString(),
    };
    await store.append(response);
    eventEmitter.emit(response);
    return { success: true };
  }

  // A terminal run has no live supervisor. Treat the next user message as a
  // new goal in the same board conversation and start a fresh run explicitly.
  if (canStartNextRun) {
    session.inputImages = images;
    updateFormalObjective(
      session,
      buildContinuationGoal(
        session.globalGoal,
        [expandedMessage],
        ingress.decision === "continue_previous" ? "continue_previous" : "new_objective",
      ),
    );
    if (!_startDag) {
      return { success: false, error: "Collaboration runtime is not initialized" };
    }
    const activeStore = store ?? new FsEventStore(path.join(
      getDataRoot(), "projects", session.projectId, "collaboration-sessions",
    ));
    eventStores.set(id, activeStore);
    await _startDag(session, activeStore, id);
    return { success: true };
  }

  // 正式 WorkItem 运行没有常驻 Supervisor 进程。运行中的追加消息先进入
  // 会话队列，待当前父任务进入终态后再创建新的幂等父任务。
  if (ingress.decision === 'attach_to_active_run') {
    session.pendingInputImages = [...(session.pendingInputImages ?? []), ...images];
    await saveProjectSessions(session.projectId);
    queueSessionMessage(id, expandedMessage);
    logRuntime("facade.message.queued_for_formal_run", {
      sessionId: id,
      projectId: session.projectId,
      runId: session.formalExecution?.runId ?? null,
      messageChars: expandedMessage.length,
    });
    return { success: true };
  }

  // If the legacy supervisor is suspended in HITL, resume it via the registry.
  // Formal runs never enter this legacy registry: their replies stay queued so
  // a chat message cannot accidentally start or resume a second execution.
  if (_resumeSupervisorHitl && _resumeSupervisorHitl(id, expandedMessage, workerId)) {
    return { success: true };
  }

  // Supervisor is alive and running — forward the message directly to keep conversation history
  const { getGlobalSpawner } = await import("../../../modules/collaboration-runtime/sandbox");
  const spawner = getGlobalSpawner();
  const supervisorAgentId = `supervisor-${id}`;
  const supervisorProc = spawner.get(supervisorAgentId);
  if (supervisorProc) {
    // The current DAG destroys its Supervisor after AGENT_END. Sending another
    // prompt to the same process races with that teardown and loses the reply.
    // Persist the input above and let dag-runner start a fresh Supervisor as
    // soon as the current run reaches a terminal state.
    session.pendingInputImages = [...(session.pendingInputImages ?? []), ...images];
    await saveProjectSessions(session.projectId);
    queueSessionMessage(id, expandedMessage);
    logRuntime("facade.message.queued", {
      sessionId: id,
      projectId: session.projectId,
      messageChars: expandedMessage.length,
    });
    return { success: true };
  }

  // Supervisor no longer alive — start a fresh DAG with the new goal
  if (!store) {
    const sessionDir = path.join(getDataRoot(), "projects", session.projectId, "collaboration-sessions");
    const newStore = new FsEventStore(sessionDir);
    eventStores.set(id, newStore);
  }
  const activeStore = eventStores.get(id)!;
  session.inputImages = images;
  updateFormalObjective(session, expandedMessage);
  if (_startDag) {
    await _startDag(session, activeStore, id);
  }
  return { success: true };
}
