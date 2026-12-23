import { ChatImageError, hasChatMessage, parseChatFiles, type ChatFileReference, type ChatImageReference } from '@originos/core/types/chat-image';
import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../ipc-protocol';
import type { IpcResponse } from '@originos/core/lib/integrations/electron';
import {
  agentSessionService,
  createPresentationToolReceipt,
} from '@originos/core/lib/features/agent';
import { persistRuntimeLLMConfig } from '@originos/core/lib/features/user-config';
import { agentManager } from '@originos/core/lib/features/agent/server';
import { createAutoModel } from '@originos/core/lib/integrations/pi-agent/server-config';
import { extractDisplayContent } from '@originos/core/lib/integrations/pi-agent/display-content';
import { getVisibleStreamDelta, reconcileFinalStreamContent } from '@originos/core/lib/integrations/pi-agent/stream-dedupe';
import { normalizeAgentTokenUsage, summarizeSessionTokenUsage } from '@originos/core/lib/integrations/pi-agent/token-usage';
import type { AgentMessage } from '@originos/core/types';
import type { RuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/llm-config';
import {
  consolidateOwnedMemory,
  type MemoryConsolidationEntryType,
} from '@originos/core/modules/memory-core';
import { getDataRoot, getClaudeDir } from '@originos/core/lib/paths';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { StreamEventBatcher } from './stream-event-batcher';
import { applyAssistantMessageEnd } from './assistant-stream-state';
import { processHealthMonitor } from './process-health-monitor';
import { AssistantSessionOwnership } from './assistant-session-ownership';
import type { ChannelFlowMessageIngress } from '@originos/core/modules/channel-runtime';
import { runUiChannelStream } from './channel-ui-stream';
import {
  AgentTaskRuntimeIpcController,
  routeAgentSessionUserMessage,
} from './agent-task-runtime-ipc';
import {
  assertSessionMessageOwnership,
  restoreSessionAtBoundary,
  toRestoreAgentSessionError,
  type RestoreAgentEntryType,
  type RestoreAgentSessionRequest,
} from '@originos/core/lib/integrations/pi-agent/session-restore';

function extractTextContent(content: unknown): string {
  // Thinking blocks are internal reasoning. They must never become chat content.
  return extractDisplayContent(content);
}

type PersistedMessageInput = Omit<AgentMessage, 'id' | 'timestamp'>;

function structuredToolResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const details = (result as Record<string, unknown>)['details'];
  return details
    && typeof details === 'object'
    && !Array.isArray(details)
    && 'presentationAction' in details
    ? details
    : result;
}

function collectPresentationReceipt(
  receipts: Map<string, PersistedMessageInput>,
  sessionId: string,
  event: Record<string, unknown>,
): void {
  const receipt = createPresentationToolReceipt({
    sessionId,
    toolCallId: event['toolCallId'],
    toolName: event['toolName'],
    result: structuredToolResult(event['result']),
    isError: event['isError'],
  });
  if (receipt?.toolCallId) receipts.set(receipt.toolCallId, receipt);
}

async function persistPresentationReceipts(
  receipts: Map<string, PersistedMessageInput>,
  sessionId: string,
  projectId?: string,
): Promise<void> {
  for (const receipt of receipts.values()) {
    await agentSessionService.addMessage(sessionId, receipt, projectId);
  }
}

function formatVisibleAgentError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const compact = raw.replace(/\s+/g, ' ').trim();
  const jsonStart = compact.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const payload = JSON.parse(compact.slice(jsonStart)) as {
        error?: { code?: string; message?: string; type?: string };
        request_id?: string;
      };
      const providerError = payload.error;
      const parts = [
        providerError?.code,
        providerError?.type,
        providerError?.message,
        payload.request_id ? `request_id=${payload.request_id}` : undefined,
      ].filter((part): part is string => Boolean(part));
      if (parts.length > 0) {
        return `LLM 请求失败：${parts.join(' · ')}`;
      }
    } catch {
      // Fall through to compact text.
    }
  }
  return `LLM 请求失败：${compact || 'Unknown error'}`;
}

const MEMORY_ENTRY_TYPES = new Set<MemoryConsolidationEntryType>(['project', 'solution', 'agent', 'role-agent', 'skill']);

export class AgentSessionService {
  private readonly taskRuntimeIpc: AgentTaskRuntimeIpcController;
  private readonly assistantSessionOwnership = new AssistantSessionOwnership();

  constructor(
    taskRuntimeIpc = new AgentTaskRuntimeIpcController(),
    private readonly channelIngress?: ChannelFlowMessageIngress,
  ) {
    this.taskRuntimeIpc = taskRuntimeIpc;
    this.registerHandlers();
    this.taskRuntimeIpc.registerHandlers();
  }

  private registerHandlers(): void {
    // ── Session List ──────────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_LIST,
      async (_event, request?: { projectId?: string }): Promise<IpcResponse<unknown>> => {
        const startedAt = Date.now();
        console.log('[IPC] AGENT_SESSION_LIST', request);
        try {
          const sessions = await agentSessionService.listSessions(request?.projectId);
          console.log('[IPC] AGENT_SESSION_LIST completed', {
            projectId: request?.projectId,
            count: sessions.length,
            elapsedMs: Date.now() - startedAt,
          });
          return {
            success: true,
            data: { sessions, count: sessions.length },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          console.warn('[IPC] AGENT_SESSION_LIST failed', {
            projectId: request?.projectId,
            elapsedMs: Date.now() - startedAt,
          });
          return this.toErrorResponse(error, '[AgentSessionService] List sessions failed');
        }
      }
    );

    // ── Session Create ────────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_CREATE,
      async (event, request: {
        projectId: string;
        projectName: string;
        systemPrompt?: string;
        agentType?: string;
        projectContext?: Record<string, unknown>;
        sessionId?: string;
        llmConfig?: RuntimeLLMConfig;
        agentBaseDir?: string;
        outputDir?: string;
      }): Promise<IpcResponse<unknown>> => {
        console.log('[IPC] AGENT_SESSION_CREATE', {
          projectId: request.projectId,
          projectName: request.projectName,
          agentType: request.agentType,
          agentBaseDir: request.agentBaseDir,
          outputDir: request.outputDir,
          sessionId: request.sessionId,
        });
        try {
          if (!request.projectId || !request.projectName) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'projectId and projectName are required' },
              timestamp: new Date().toISOString(),
            };
          }

          persistRuntimeLLMConfig(request.llmConfig);

          // If sessionId provided, check for existing session
          if (request.sessionId) {
            const existing = await agentSessionService.getSession(request.sessionId, request.projectId);
            if (existing) {
              const session = await agentSessionService.updateSession(
                request.sessionId,
                {
                  ...(request.llmConfig ? { llmConfig: request.llmConfig } : {}),
                  ...(request.agentType ? { agentType: request.agentType } : {}),
                  projectContext: {
                    ...request.projectContext,
                    ...(request.agentBaseDir ? { currentPath: request.agentBaseDir } : {}),
                    ...(request.outputDir ? { outputDir: request.outputDir } : {}),
                  },
                },
                request.projectId,
              ) ?? existing;
              this.taskRuntimeIpc.rememberSession(session, event.sender);
              return {
                success: true,
                data: session,
                timestamp: new Date().toISOString(),
              };
            }
          }

          // Ensure agentBaseDir exists
          if (request.agentBaseDir) {
            const fs = await import('fs');
            fs.mkdirSync(request.agentBaseDir, { recursive: true });
          }

          const createRequest = {
            projectId: request.projectId,
            projectName: request.projectName,
            systemPrompt: request.systemPrompt,
            agentType: request.agentType,
            projectContext: {
              ...request.projectContext,
              ...(request.agentBaseDir ? { currentPath: request.agentBaseDir } : {}),
              ...(request.outputDir ? { outputDir: request.outputDir } : {}),
            },
            sessionId: request.sessionId,
            llmConfig: request.llmConfig,
          };

          const session = await agentSessionService.createSession(createRequest);
          this.taskRuntimeIpc.rememberSession(session, event.sender);
          return {
            success: true,
            data: session,
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Create session failed');
        }
      }
    );

    // ── Session Get ───────────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_GET,
      async (event, request: RestoreAgentSessionRequest): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId || !request.projectId || !request.entryType || !request.entryId) {
            return {
              success: false,
              error: {
                code: 'RESTORE_FAILED',
                message: 'sessionId, projectId, entryType, and entryId are required',
              },
              timestamp: new Date().toISOString(),
            };
          }
          const session = await restoreSessionAtBoundary(request, {
            getSession: (sessionId, projectId) =>
              agentSessionService.getSession(sessionId, projectId),
            hydrateRuntime: async (storedSession) => {
              await agentManager.restoreAgentRuntime(storedSession);
            },
          });
          await this.taskRuntimeIpc.restoreForSession(session, event.sender);
          return {
            success: true,
            data: { ...session, modelCapability: agentManager.getAgent(request.sessionId)?.getChatModelCapability() },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toRestoreErrorResponse(error, '[AgentSessionService] Get session failed');
        }
      }
    );

    // ── Session Update ────────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_UPDATE,
      async (_event, request: { sessionId: string; updates: Record<string, unknown>; projectId?: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId is required' },
              timestamp: new Date().toISOString(),
            };
          }
          const session = await agentSessionService.updateSession(request.sessionId, request.updates, request.projectId);
          if (!session) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }
          return {
            success: true,
            data: session,
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Update session failed');
        }
      }
    );

    // ── Session Delete ────────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_DELETE,
      async (_event, request: { sessionId: string; projectId?: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId is required' },
              timestamp: new Date().toISOString(),
            };
          }
          const deleted = await agentSessionService.deleteSession(request.sessionId, request.projectId);
          if (!deleted) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }
          return {
            success: true,
            data: { deleted: true },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Delete session failed');
        }
      }
    );

    // ── Session Destroy (runtime agent cleanup) ───────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_BIND_WINDOW,
      async (_event, request: { sessionId: string; projectId: string }): Promise<IpcResponse<unknown>> => {
        const runtime = agentManager.getStats().sessions.find((entry) =>
          entry.sessionId === request.sessionId && entry.projectId === request.projectId
        );
        if (!runtime) {
          return {
            success: false,
            error: { code: 'NOT_FOUND', message: 'Assistant runtime session not found' },
            timestamp: new Date().toISOString(),
          };
        }
        this.assistantSessionOwnership.remember(request.projectId, request.sessionId);
        return { success: true, data: { sessionId: request.sessionId }, timestamp: new Date().toISOString() };
      }
    );

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_DESTROY,
      async (_event, request: { sessionId?: string; projectId?: string; entryType?: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (request.entryType === 'agent') {
            const sessionId = this.assistantSessionOwnership.resolve(
              agentManager.getStats().sessions,
              request.projectId,
              request.sessionId,
            );
            const removed = sessionId
              ? await agentManager.finalizeAndRemoveAgent(sessionId)
              : false;
            if (request.projectId) {
              this.assistantSessionOwnership.forget(request.projectId);
            }
            return {
              success: true,
              data: { sessionId: sessionId ?? request.sessionId ?? 'unknown', agentDestroyed: removed },
              timestamp: new Date().toISOString(),
            };
          }

          // In-process mode: try direct removal by sessionId
          let removed = request.sessionId ? await agentManager.finalizeAndRemoveAgent(request.sessionId) : false;

          // Fallback: resolve projectId from session and try removing by projectId
          if (!removed && request.sessionId) {
            const session = await agentSessionService.getSession(request.sessionId);
            if (session?.projectContext?.projectId) {
              const actualProjectId = session.projectContext.projectId;
              const stats = agentManager.getStats();
              for (const entry of stats.sessions) {
                const agentEntry = (agentManager as unknown as { agents: Map<string, { projectId?: string }> }).agents.get(entry.sessionId);
                if (agentEntry?.projectId === actualProjectId) {
                  await agentManager.finalizeAndRemoveAgent(entry.sessionId);
                  removed = true;
                  break;
                }
              }
            }
          }

          // Fallback: try by projectId directly
          if (!removed && request.projectId) {
            const stats = agentManager.getStats();
            for (const entry of stats.sessions) {
              const agentEntry = (agentManager as unknown as { agents: Map<string, { projectId?: string }> }).agents.get(entry.sessionId);
              if (agentEntry?.projectId === request.projectId) {
                await agentManager.finalizeAndRemoveAgent(entry.sessionId);
                removed = true;
                break;
              }
            }
          }

          return {
            success: true,
            data: {
              sessionId: request.sessionId ?? request.projectId ?? 'unknown',
              agentDestroyed: removed,
            },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Destroy session failed');
        }
      }
    );

    // ── Session Statistics ────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_STATISTICS,
      async (_event, request: { sessionId: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId is required' },
              timestamp: new Date().toISOString(),
            };
          }
          const session = await agentSessionService.getSession(request.sessionId);
          if (!session) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }
          const statistics = await agentSessionService.getProjectStatistics(session.projectContext.projectId);
          return {
            success: true,
            data: statistics,
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Get statistics failed');
        }
      }
    );

    // ── Session Summary ───────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_SUMMARY,
      async (_event, request: { sessionId: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId is required' },
              timestamp: new Date().toISOString(),
            };
          }
          const summary = await agentSessionService.getSessionSummary(request.sessionId);
          if (!summary) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }
          return {
            success: true,
            data: summary,
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Get summary failed');
        }
      }
    );

    // ── Session Message (non-streaming) ──────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_MESSAGE,
      async (event, request: {
        sessionId: string;
        content: string;
        images?: ChatImageReference[];
        role?: string;
        projectId?: string;
        entryType?: RestoreAgentEntryType;
        entryId?: string;
      }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId || !hasChatMessage(request.content, request.images)) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId and content are required' },
              timestamp: new Date().toISOString(),
            };
          }

          const session = await agentSessionService.getSession(request.sessionId, request.projectId);
          if (!session) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }

          this.taskRuntimeIpc.rememberSession(session, event.sender);
          assertSessionMessageOwnership(session, request);

          const agent = await agentManager.getOrRestoreAgentRuntime(session);
          const images = await agent.prepareChatImages(request.images);

          const updatedSession = await agentSessionService.addMessage(request.sessionId, {
            role: (request.role || 'user') as 'user' | 'assistant' | 'system' | 'tool' | 'toolResult',
            content: request.content,
            ...(images.length ? { metadata: { images } } : {}),
          }, request.projectId);

          if (!updatedSession) {
            return {
              success: false,
              error: { code: 'INTERNAL_ERROR', message: 'Failed to add message' },
              timestamp: new Date().toISOString(),
            };
          }

          const userMessage = updatedSession.messages[updatedSession.messages.length - 1];

          let assistantContent = '';
          const assistantUsages: NonNullable<AgentMessage['usage']>[] = [];
          const presentationReceipts = new Map<string, PersistedMessageInput>();
          let hasError = false;
          let errorMessage = '';

          const unsubscribe = agent.subscribe((event: { type: string; [key: string]: unknown }) => {
            switch (event.type) {
              case 'agent_start':
              case 'turn_start':
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_wait');
                break;
              case 'message_update': {
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_stream');
                const asm = event['assistantMessageEvent'] as { type?: string; delta?: string } | undefined;
                if (asm?.type === 'text_delta' && typeof asm.delta === 'string') {
                  assistantContent = getVisibleStreamDelta(assistantContent, asm.delta).content;
                }
                break;
              }
              case 'tool_execution_start':
                processHealthMonitor.setAgentActivity(
                  request.sessionId,
                  'tool_running',
                  typeof event['toolName'] === 'string' ? event['toolName'] : undefined
                );
                break;
              case 'tool_execution_end':
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_wait');
                collectPresentationReceipt(presentationReceipts, request.sessionId, event);
                break;
              case 'message_end': {
                const msg = event['message'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                } | undefined;
                if (msg?.role === 'assistant' && msg.content) {
                  const extracted = extractTextContent(msg.content);
                  if (msg.completionFailure) {
                    hasError = true;
                    errorMessage = extracted || '任务未能自动完成';
                    break;
                  }
                  if (extracted) assistantContent = reconcileFinalStreamContent(assistantContent, extracted);
                }
                if (msg?.role === 'assistant') {
                  const usage = normalizeAgentTokenUsage((msg as { usage?: unknown }).usage);
                  if (usage) assistantUsages.push(usage);
                }
                break;
              }
              case 'agent_end': {
                processHealthMonitor.setAgentActivity(request.sessionId, 'completion_check');
                const msg = event['message'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                } | undefined;
                if (msg?.role === 'assistant' && msg.content && !msg.completionFailure) {
                  const extracted = extractTextContent(msg.content);
                  if (extracted) assistantContent = reconcileFinalStreamContent(assistantContent, extracted);
                }
                const msgs = event['messages'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                }[] | undefined;
                if (msgs && Array.isArray(msgs)) {
                  const lastAssistant = [...msgs]
                    .reverse()
                    .find((m) => m?.role === 'assistant' && !m.completionFailure);
                  if (lastAssistant?.content) {
                    const extracted = extractTextContent(lastAssistant.content);
                    if (extracted) assistantContent = reconcileFinalStreamContent(assistantContent, extracted);
                  }
                }
                break;
              }
              case 'completion_accepted': {
                const content = event['content'];
                if (typeof content === 'string' && content) {
                  assistantContent = content;
                }
                break;
              }
              case 'agent_error':
                hasError = true;
                errorMessage = (event['error'] as { message?: string })?.message || 'Unknown error';
                break;
            }
          });

          processHealthMonitor.setAgentActivity(request.sessionId, 'prompt_start');
          try {
            await routeAgentSessionUserMessage({
              controller: this.taskRuntimeIpc,
              session,
              sender: event.sender,
              content: request.content,
              images,
              promptChat: async () => {
                this.taskRuntimeIpc.setUserMessagePending(request.sessionId, true);
                try {
                  await agent.prompt(request.content, images);
                } finally {
                  this.taskRuntimeIpc.setUserMessagePending(request.sessionId, false);
                }
              },
            });
          } catch (promptError) {
            hasError = true;
            errorMessage = promptError instanceof Error ? promptError.message : 'Failed to call LLM';
          } finally {
            processHealthMonitor.clearAgentActivity(request.sessionId);
          }

          unsubscribe();
          await persistPresentationReceipts(presentationReceipts, request.sessionId, request.projectId);

          if (!assistantContent) {
            try {
              const state = await agent.getSessionState();
              const msgs = state.messages || [];
              const last = [...msgs].reverse().find((message) => {
                const candidate = message as typeof message & { completionFailure?: boolean };
                return candidate.role === 'assistant' && !candidate.completionFailure;
              }) as { content?: unknown } | undefined;
              if (last?.content) {
                assistantContent = extractTextContent(last.content);
              }
            } catch {}
            if (!assistantContent) {
              assistantContent = hasError ? `[LLM Error: ${errorMessage}]` : 'No response generated';
            }
          }

          const usage = summarizeSessionTokenUsage(assistantUsages.map((item) => ({ role: 'assistant', usage: item })));
          const contextTokenEstimate = agent.getContextTokenEstimate();
          const savedSession = await agentSessionService.addMessage(request.sessionId, {
            role: 'assistant',
            content: assistantContent,
            ...(usage ? { usage } : {}),
            contextTokenEstimate,
          }, request.projectId);

          const assistantMessage = savedSession?.messages[savedSession.messages.length - 1];

          return {
            success: true,
            data: {
              userMessage,
              assistantMessage,
              ...(hasError ? { completionFailure: errorMessage } : {}),
            },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          const restoreError = toRestoreAgentSessionError(error);
          if (restoreError.code === 'OWNERSHIP_MISMATCH' || restoreError.code === 'CORRUPT_SESSION') {
            return this.toRestoreErrorResponse(
              restoreError,
              '[AgentSessionService] Message ownership failed',
            );
          }
          return this.toErrorResponse(error, '[AgentSessionService] Send message failed');
        }
      }
    );

    // ── Session Message Stream ──────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_MESSAGE_STREAM,
      async (event, request: {
        sessionId: string;
        content: string;
        images?: ChatImageReference[];
        chatFiles?: ChatFileReference[];
        role?: string;
        projectId?: string;
        entryType?: RestoreAgentEntryType;
        entryId?: string;
        streamId?: string;
      }): Promise<IpcResponse<unknown>> => {
        console.log('[IPC] AGENT_SESSION_MESSAGE_STREAM', {
          sessionId: request.sessionId,
          content: request.content?.slice(0, 100),
          role: request.role,
          projectId: request.projectId,
        });
        try {
          if (!request.sessionId || !hasChatMessage(request.content, request.images)) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId and content are required' },
              timestamp: new Date().toISOString(),
            };
          }

          const session = await agentSessionService.getSession(request.sessionId, request.projectId);
          if (!session) {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: 'Session not found' },
              timestamp: new Date().toISOString(),
            };
          }

          this.taskRuntimeIpc.rememberSession(session, event.sender);
          assertSessionMessageOwnership(session, request);

          const chatFiles = parseChatFiles(request.chatFiles, request.content, request.images, request.role);
          const agent = await agentManager.getOrRestoreAgentRuntime(session);
          const images = await agent.prepareChatImages(request.images);
          if (this.channelIngress) {
            const sender = event.sender;
            const send = (payload: Record<string, unknown>): void => {
              if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.AGENT_EVENT, payload);
            };
            processHealthMonitor.setAgentActivity(request.sessionId, 'prompt_start');
            this.taskRuntimeIpc.setActiveStream(request.sessionId, request.streamId);
            void runUiChannelStream({
              ingress: this.channelIngress,
              session,
              content: request.content,
              images,
              ...(chatFiles && { chatFiles }),
              streamId: request.streamId,
              send,
              onToolResult: async (toolEvent) => {
                const receipts = new Map<string, PersistedMessageInput>();
                collectPresentationReceipt(receipts, request.sessionId, toolEvent);
                await persistPresentationReceipts(receipts, request.sessionId, request.projectId);
              },
            }).finally(() => {
              this.taskRuntimeIpc.setActiveStream(request.sessionId);
              processHealthMonitor.clearAgentActivity(request.sessionId);
            });
            return {
              success: true,
              data: { started: true },
              timestamp: new Date().toISOString(),
            };
          }

          await agentSessionService.addMessage(request.sessionId, {
            role: (request.role || 'user') as 'user' | 'assistant' | 'system' | 'tool' | 'toolResult',
            content: request.content,
            ...(images.length || chatFiles ? { metadata: {
              ...(images.length > 0 && { images }),
              ...(chatFiles && { chatFiles }),
            } } : {}),
          }, request.projectId);

          const sender = event.sender;
          const sendPayload = (payload: Record<string, unknown>) => {
            if (!sender.isDestroyed()) {
              sender.send(IPC_CHANNELS.AGENT_EVENT, payload);
            }
          };
          const batcher = new StreamEventBatcher({
            onFlush: (events) => sendPayload({
              type: 'batch_events',
              sessionId: request.sessionId,
              streamId: request.streamId,
              events,
            }),
          });

          const sendToRenderer = (eventType: string, data: unknown) => {
            if (eventType === 'text_delta') {
              batcher.push({ type: eventType, data });
              return;
            }
            batcher.flush();
            if (eventType === 'assistant_message' || eventType === 'done') {
              const content = data && typeof data === 'object'
                ? (data as { content?: unknown }).content
                : undefined;
              console.info('[AgentStream] main-send', {
                sessionId: request.sessionId,
                streamId: request.streamId,
                eventType,
                contentLength: typeof content === 'string' ? content.length : 0,
                accumulatedLength: assistantContent.length,
              });
            }
            sendPayload({
              type: eventType,
              sessionId: request.sessionId,
              streamId: request.streamId,
              data,
            });
          };

          let assistantContent = '';
          let assistantMessageSent = false;
          let completionFailed = false;
          const assistantUsages: NonNullable<AgentMessage['usage']>[] = [];
          const presentationReceipts = new Map<string, PersistedMessageInput>();

          const unsubscribe = agent.subscribe((event: { type: string; [key: string]: unknown }) => {
            switch (event.type) {
              case 'agent_start':
              case 'turn_start':
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_wait');
                break;
              // In-process mode: library emits message_update with nested assistantMessageEvent
              case 'message_update': {
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_stream');
                const asm = event['assistantMessageEvent'] as { type?: string; delta?: string } | undefined;
                if (asm?.type === 'text_delta' && typeof asm.delta === 'string') {
                  const merged = getVisibleStreamDelta(assistantContent, asm.delta);
                  assistantContent = merged.content;
                  if (merged.delta) {
                    sendToRenderer('text_delta', { delta: merged.delta });
                  }
                }
                break;
              }
              case 'tool_execution_start':
                processHealthMonitor.setAgentActivity(
                  request.sessionId,
                  'tool_running',
                  typeof event['toolName'] === 'string' ? event['toolName'] : undefined
                );
                sendToRenderer('tool_start', {
                  toolCallId: event['toolCallId'],
                  toolName: event['toolName'],
                  args: event['args'],
                });
                break;
              case 'tool_execution_end':
                processHealthMonitor.setAgentActivity(request.sessionId, 'model_wait');
                collectPresentationReceipt(presentationReceipts, request.sessionId, event);
                sendToRenderer('tool_end', {
                  toolCallId: event['toolCallId'],
                  toolName: event['toolName'],
                  result: structuredToolResult(event['result']),
                  isError: event['isError'],
                });
                // 检测 write_file 写入解决方案文件，主动通知前端刷新
                if (event['toolName'] === 'write_file') {
                  const result = event['result'] as Record<string, unknown> | undefined;
                  const details = result?.['details'] as Record<string, unknown> | undefined;
                  const filePath = (details?.['filePath'] as string) ?? '';
                  if (filePath.includes('solutions/') && filePath.includes('manifest.json')) {
                    sendToRenderer('artifact_changed', {
                      filename: filePath.split('/').pop() || filePath,
                      filePath,
                      artifactType: 'solution',
                    });
                  }
                }
                break;
              case 'message_end': {
                const msg = event['message'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                } | undefined;
                if (msg?.role === 'assistant') {
                  const messageUsage = normalizeAgentTokenUsage((msg as { usage?: unknown }).usage);
                  if (messageUsage) assistantUsages.push(messageUsage);
                  const extracted = extractTextContent(msg.content);
                  console.info('[AgentStream] message-end', {
                    sessionId: request.sessionId,
                    streamId: request.streamId,
                    extractedLength: extracted.length,
                    accumulatedLength: assistantContent.length,
                    assistantMessageSent,
                    completionFailure: msg.completionFailure === true,
                  });
                  if (extracted) {
                    if (msg.completionFailure) {
                      completionFailed = true;
                      sendToRenderer('error', {
                        message: extracted,
                        recoverable: true,
                      });
                      break;
                    }
                    const transition = applyAssistantMessageEnd(
                      { content: assistantContent, sent: assistantMessageSent },
                      {
                        content: extracted,
                        completionFailure: msg.completionFailure,
                      }
                    );
                    assistantContent = transition.content;
                    assistantMessageSent = transition.sent;
                    if (transition.shouldSend) {
                      sendToRenderer('assistant_message', {
                        content: assistantContent,
                        isStreaming: false,
                        ...(messageUsage ? { usage: messageUsage } : {}),
                      });
                    }
                  }
                }
                break;
              }
              case 'agent_end': {
                processHealthMonitor.setAgentActivity(request.sessionId, 'completion_check');
                if (assistantMessageSent) break;
                const msg = event['message'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                } | undefined;
                if (msg?.role === 'assistant' && msg.content && !msg.completionFailure) {
                  const extracted = extractTextContent(msg.content);
                  if (extracted) assistantContent = reconcileFinalStreamContent(assistantContent, extracted);
                }
                const msgs = event['messages'] as {
                  role?: string;
                  content?: unknown;
                  completionFailure?: boolean;
                }[] | undefined;
                if (msgs && Array.isArray(msgs)) {
                  const lastAssistant = [...msgs]
                    .reverse()
                    .find((m) => m?.role === 'assistant' && !m.completionFailure);
                  if (lastAssistant?.content) {
                    const extracted = extractTextContent(lastAssistant.content);
                    if (extracted) assistantContent = reconcileFinalStreamContent(assistantContent, extracted);
                  }
                }
                if (assistantContent) {
                  sendToRenderer('assistant_message', { content: assistantContent });
                  assistantMessageSent = true;
                }
                break;
              }
              case 'completion_accepted': {
                const content = event['content'];
                if (typeof content === 'string' && content) {
                  assistantContent = content;
                  assistantMessageSent = true;
                  sendToRenderer('assistant_message', {
                    content,
                    isStreaming: false,
                    completionAccepted: true,
                  });
                }
                break;
              }
              case 'agent_error':
                sendToRenderer('error', { message: (event['error'] as { message?: string })?.message || 'Unknown error' });
                break;
            }
          });

          processHealthMonitor.setAgentActivity(request.sessionId, 'prompt_start');
          this.taskRuntimeIpc.setActiveStream(request.sessionId, request.streamId);
          routeAgentSessionUserMessage({
            controller: this.taskRuntimeIpc,
            session,
            sender: event.sender,
            content: request.content,
            images,
            promptChat: async () => {
              this.taskRuntimeIpc.setUserMessagePending(request.sessionId, true);
              try {
                await agent.prompt(request.content, images).finally(() => persistPresentationReceipts(
                  presentationReceipts,
                  request.sessionId,
                  request.projectId,
                ));
              } finally {
                this.taskRuntimeIpc.setUserMessagePending(request.sessionId, false);
              }
            },
          }).then(async () => {
            this.taskRuntimeIpc.setActiveStream(request.sessionId);
            unsubscribe();
            const usage = summarizeSessionTokenUsage(assistantUsages.map((item) => ({ role: 'assistant', usage: item })));
            const contextTokenEstimate = agent.getContextTokenEstimate();
            if (assistantContent) {
              await agentSessionService.addMessage(request.sessionId, {
                role: 'assistant',
                content: assistantContent,
                ...(usage ? { usage } : {}),
                contextTokenEstimate,
              }, request.projectId);
            }
            sendToRenderer('done', { content: assistantContent, failed: completionFailed, ...(usage ? { usage } : {}), contextTokenEstimate });
            batcher.dispose();
          }).catch(async (err: unknown) => {
            this.taskRuntimeIpc.setActiveStream(request.sessionId);
            unsubscribe();
            const visibleError = formatVisibleAgentError(err);
            await agentSessionService.addMessage(request.sessionId, {
              role: 'assistant',
              content: visibleError,
            }, request.projectId);
            sendToRenderer('assistant_message', { content: visibleError, isStreaming: false });
            sendToRenderer('error', { message: visibleError });
            sendToRenderer('agent_error', { message: visibleError });
            sendToRenderer('done', { content: visibleError });
            batcher.dispose();
          }).finally(() => {
            processHealthMonitor.clearAgentActivity(request.sessionId);
          });

          return {
            success: true,
            data: { started: true },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          const restoreError = toRestoreAgentSessionError(error);
          if (restoreError.code === 'OWNERSHIP_MISMATCH' || restoreError.code === 'CORRUPT_SESSION') {
            return this.toRestoreErrorResponse(
              restoreError,
              '[AgentSessionService] Stream message ownership failed',
            );
          }
          return this.toErrorResponse(error, '[AgentSessionService] Stream message failed');
        }
      }
    );

    // ── Session Abort ──────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_SESSION_ABORT,
      async (_event, request: { sessionId: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.sessionId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'sessionId is required' },
              timestamp: new Date().toISOString(),
            };
          }
          agentManager.removeAgent(request.sessionId);
          return {
            success: true,
            data: { aborted: true },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Abort failed');
        }
      }
    );

    // ── Agent Content Get ─────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_CONTENT_GET,
      async (_event, request: { agentId: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.agentId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'agentId is required' },
              timestamp: new Date().toISOString(),
            };
          }

          const dataAgentDir = path.join(getDataRoot(), 'agents', request.agentId);
          const dataAgentFilePath = path.join(dataAgentDir, 'Agent.md');
          const claudeAgentDir = path.join(getClaudeDir(), 'skills', request.agentId);
          const claudeAgentFilePath = path.join(claudeAgentDir, 'Agent.md');

          let agentDir: string;
          let agentFilePath: string;

          if (existsSync(dataAgentFilePath)) {
            agentDir = dataAgentDir;
            agentFilePath = dataAgentFilePath;
          } else if (existsSync(claudeAgentFilePath)) {
            agentDir = claudeAgentDir;
            agentFilePath = claudeAgentFilePath;
          } else {
            return {
              success: false,
              error: { code: 'NOT_FOUND', message: `Agent "${request.agentId}" not found` },
              timestamp: new Date().toISOString(),
            };
          }

          const content = readFileSync(agentFilePath, 'utf-8');
          const outputDir = path.join(getDataRoot(), 'agents', request.agentId);

          return {
            success: true,
            data: { content, baseDir: agentDir, outputDir },
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Get agent content failed');
        }
      }
    );

    // ── Memory Consolidate ────────────────────────────────────

    ipcMain.handle(
      IPC_CHANNELS.AGENT_MEMORY_CONSOLIDATE,
      async (_event, request: { entryType: string; entryId: string }): Promise<IpcResponse<unknown>> => {
        try {
          if (!request.entryType || !request.entryId) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: 'entryType and entryId are required' },
              timestamp: new Date().toISOString(),
            };
          }
          if (!MEMORY_ENTRY_TYPES.has(request.entryType as MemoryConsolidationEntryType)) {
            return {
              success: false,
              error: { code: 'INVALID_REQUEST', message: `Unknown entryType: ${request.entryType}` },
              timestamp: new Date().toISOString(),
            };
          }
          const result = await consolidateOwnedMemory({
            dataRoot: getDataRoot(),
            entryType: request.entryType as MemoryConsolidationEntryType,
            entryId: request.entryId,
          }, { createAutoModel });
          return {
            success: true,
            data: result,
            timestamp: new Date().toISOString(),
          };
        } catch (error) {
          return this.toErrorResponse(error, '[AgentSessionService] Memory consolidate failed');
        }
      }
    );
  }

  private toErrorResponse<T>(error: unknown, logMessage: string): IpcResponse<T> {
    console.error(logMessage, error);
    return {
      success: false,
      error: {
        code: error instanceof ChatImageError ? error.code : 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : 'Unknown error',
      },
      timestamp: new Date().toISOString(),
    };
  }

  private toRestoreErrorResponse<T>(error: unknown, logMessage: string): IpcResponse<T> {
    console.error(logMessage, error);
    const restoreError = toRestoreAgentSessionError(error);
    return {
      success: false,
      error: {
        code: restoreError.code,
        message: restoreError.message,
      },
      timestamp: new Date().toISOString(),
    };
  }
}
