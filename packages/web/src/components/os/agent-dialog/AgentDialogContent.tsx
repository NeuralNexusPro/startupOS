/**
 * AgentDialogContent Component
 * Main component for Agent dialog using real pi-agent core
 * Supports both built-in agents (pm, architect, etc.) and user-created role agents
 *
 * Features:
 * - Reuses sessions with no user turns when opened
 * - Session history picker to view/select past sessions
 * - Delete session support
 * - Uses Launcher API for agent initialization
 */

import { useEffect, useRef, useCallback, useState } from 'react';
import { Loader2, Clock, Plus, ChevronDown, Trash2, PanelRightClose, PanelRightOpen } from 'lucide-react';
import { usePiAgent, type ClientAgentEvent } from '@originos/core/lib/integrations/pi-agent/hooks';
import { normalizeRuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/client';
import { useAgentRegistryStore } from '@/store/agentRegistry';
import { toast } from '@/store/toastStore';
import { useSettingsStore, useSessionVision } from '@/store/settingsStore';
import { launchEntry } from '@originos/core/lib/integrations/electron/services/misc';
import { bindAgentWindowSession, deleteAgentSession, listAgentSessions } from '@originos/core/lib/integrations/electron/services/agent-session';
import { AgentStatus } from '@originos/core/types';
import type { EntryType } from '@originos/core/lib/features/services/launcher/base';
import MessageList, { type Message } from './MessageList';
import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { ChatComposerLayout } from '@/components/ui/chat-composer-layout';
import type { ChatImageReference } from '@originos/core/types/chat-image';
import { useChatAttachments } from '@/lib/hooks/use-file-upload';
import StatusIndicator from './StatusIndicator';
import { AppWindowManager } from '@/services/AppWindowManager';
import { WorkspaceWindow } from '@/components/os/workspace';
import { EntryExportButton } from '@/components/os/EntryExportButton';
import {
  createSessionTransitionGuard,
  findReusableEmptySessionId,
  shouldAutoStartSession,
} from './session-transition-guard';
import { AgentTaskDraftCard } from './AgentTaskDraftCard';
import { AgentTaskCard } from './AgentTaskCard';
import { shouldShowAgentTaskPanel } from './agent-task-panel-visibility';
import {
  supportsAgentTaskRuntime,
  useAgentTaskRuntime,
} from './use-agent-task-runtime';
import {
  createAgentTaskRequestId,
  type AgentTaskDraftInput,
} from '@/services/agent-task-runtime';
import { WorkbenchSidebar } from '@/components/workbench';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';
import {
  consumePresentationToolEvent,
  createConversationWorkbenchPolicy,
  getReplayablePresentationToolEvents,
  getPendingQuestionToolEvents,
} from '@/services/conversation-workbench';
import {
  beginVisibleToolExecution,
  clearActiveToolExecution,
  finishVisibleToolExecution,
  selectVisibleToolExecutions,
} from './tool-execution-visibility';

interface SessionHistoryItem {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount?: number;
  summary?: string;
}

interface AgentDialogContentProps {
  agentId: string;
  agentName?: string;
  agentType?: string;
  initialMessage?: string;
}

export default function AgentDialogContent({ agentId, agentName, agentType: propAgentType, initialMessage }: AgentDialogContentProps) {
  const agents = useAgentRegistryStore((state) => state.agents);
  const agent = agents ? Object.values(agents).filter(Boolean).find((a) => a?.id === agentId) : undefined;
  const setAgentStatus = useAgentRegistryStore((state) => state.setAgentStatus);

  // Resolve display name and type from props or registry
  const displayName = agentName || agent?.displayName || agent?.name || agentId;
  const resolvedAgentType = propAgentType === 'unknown' ? 'agent' : (propAgentType || agent?.type || 'agent');
  let exportEntryType: 'agent' | 'role-agent' | null = 'agent';
  if (resolvedAgentType === 'role-agent') {
    exportEntryType = 'role-agent';
  } else if (resolvedAgentType === 'project' || resolvedAgentType === 'skill') {
    exportEntryType = null;
  }

  // Session history state
  const [sessionHistory, setSessionHistory] = useState<SessionHistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [switchingSessionId, setSwitchingSessionId] = useState<string | null>(null);
  const transitionGuardRef = useRef(createSessionTransitionGuard());
  const pendingNewSessionRef = useRef<{ target: string; previous: string | null } | null>(null);
  const initializedSessionRef = useRef<string | null>(null);
  const isInitializingSessionRef = useRef<string | null>(null);

  // Resolved on mount: reuse the latest empty session if present, otherwise create a fresh one
  const sessionId = activeSessionId ?? '';
  const taskRuntimeSupported = supportsAgentTaskRuntime(resolvedAgentType);

  const {
    initialize,
    workingDirectory,
    modelCapability,
    sendMessageStream,
    isInitialized,
    isRunning,
    isThinking,
    isRestoring,
    uiState,
    messages: agentMessages,
    abort,
    subscribe,
    restoreSession,
  } = usePiAgent();

  const supportsVision = useSessionVision(modelCapability);
  const getEffectiveConfig = useSettingsStore((s) => s.getEffectiveConfig);
  const loadSettingsFromServer = useSettingsStore((s) => s.loadFromServer);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const taskRuntime = useAgentTaskRuntime({
    sessionId: sessionId || '',
    enabled: taskRuntimeSupported && isInitialized && !isRestoring && !switchingSessionId,
  });
  const [taskDraft, setTaskDraft] = useState<AgentTaskDraftInput | null>(null);

  const hasAutoStartedRef = useRef(false);

  // Native agent windows have their own renderer/localStorage. Hydrate the
  // canonical user config before creating a session so they do not silently
  // reuse a stale model selection from an earlier window.
  useEffect(() => {
    let active = true;
    void loadSettingsFromServer().then((loaded) => {
      if (!active) return;
      setSettingsLoaded(loaded);
      setSettingsLoadFailed(!loaded);
    });
    return () => { active = false; };
  }, [loadSettingsFromServer]);


  // Track tool execution history via subscribe
  const [toolExecutions, setToolExecutions] = useState<ToolExecution[]>([]);
  const visibleToolExecutions = selectVisibleToolExecutions(toolExecutions);
  const toolCallIdRef = useRef(0);

  useEffect(() => {
    toolCallIdRef.current = 0;
  }, [sessionId]);

  const workbenchTriggerRef = useRef<HTMLButtonElement>(null);
  const workbenchState = useConversationWorkbenchStore((state) => state.sessions[sessionId]);
  const openWorkbenchWorkspace = useConversationWorkbenchStore((state) => state.openWorkspace);
  const openWorkbench = useConversationWorkbenchStore((state) => state.open);
  const closeWorkbench = useConversationWorkbenchStore((state) => state.close);
  const clearWorkbenchSession = useConversationWorkbenchStore((state) => state.clearSession);
  const createWorkbenchPolicy = useCallback(() => createConversationWorkbenchPolicy({
    currentOrigin: window.location.origin,
    workspace: {
      entryType: resolvedAgentType === 'project' ? 'project' : 'agent',
      entryId: agentId,
    },
  }), [agentId, resolvedAgentType]);

  useEffect(() => {
    const unsubscribe = subscribe?.((event: ClientAgentEvent) => {
      if (event.type === 'tool_execution_start') {
        const id = event.toolCallId || `tool-${Date.now()}-${++toolCallIdRef.current}`;
        setToolExecutions(prev => beginVisibleToolExecution(prev, {
          id,
          name: event.toolName,
          status: 'running',
          args: event.args,
          timestamp: Date.now(),
        }));
      } else if (event.type === 'tool_execution_end') {
        consumePresentationToolEvent({
          host: 'agent',
          sessionId,
          event,
          policy: createWorkbenchPolicy(),
        });
        setToolExecutions(prev => finishVisibleToolExecution(prev, event));
      } else if (event.type === 'turn_end' || event.type === 'agent_end') {
        setToolExecutions(clearActiveToolExecution);
      }
    });
    return unsubscribe || undefined;
  }, [createWorkbenchPolicy, sessionId, subscribe]);

  const handleOpenToolInWorkbench = useCallback((tool: ToolExecution) => {
    if (!tool.canOpenInWorkbench) return;
    consumePresentationToolEvent({
      host: 'agent',
      sessionId,
      event: {
        type: 'tool_execution_end',
        toolCallId: tool.id,
        toolName: tool.name,
        result: tool.result,
        isError: tool.status === 'error',
      },
      policy: createWorkbenchPolicy(),
    });
  }, [createWorkbenchPolicy, sessionId]);

  const messages: Message[] = agentMessages
    ?.map((msg, idx: number) => ({
        id: msg.id || `msg-${idx}`,
        role: msg.role as Message['role'],
        content: [msg.content, ...(msg.images ?? []).map((image: ChatImageReference) => `[图片: ${image.name ?? image.path}]`)].filter(Boolean).join("\n"),
        timestamp: msg.timestamp,
        isStreaming: msg.isStreaming,
        usage: msg.usage,
        contextTokenEstimate: msg.contextTokenEstimate,
      }))
    // Hide only the user-side system trigger message
    .filter((msg) => {
      if (msg.role === 'user' && msg.content.startsWith('你好！请根据你的人设')) {
        return false;
      }
      return true;
    })
    || [];

  // Presentation only: the greeting must not create a turn or make an empty
  // session non-reusable. Session lifecycle checks keep using real messages.
  const isAssistant = ['assistant', 'agent', 'unknown'].includes(resolvedAgentType);
  const displayMessages: Message[] = isAssistant
    && messages.length === 0
    && !initialMessage?.trim()
    && !isRestoring
    && !switchingSessionId
    ? [{
      id: `assistant-welcome-${agentId}`,
      role: 'assistant',
      content: `你好，我是${displayName} AI 助手，有什么可以帮你？`,
    }]
    : messages;

  // Load session history for this agent
  const loadSessionHistory = useCallback(async (showLoading = true) => {
    if (showLoading) setIsLoadingHistory(true);
    try {
      const result = await listAgentSessions(agentId);
      if (result.success && (result.data as { sessions?: unknown[] })?.sessions) {
        const sessions = (result.data as { sessions: SessionHistoryItem[] }).sessions;
        setSessionHistory(sessions.map((s) => ({
          sessionId: s.sessionId,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messageCount,
          userMessageCount: s.userMessageCount,
          summary: s.summary,
        })));
      }
    } catch (error) {
      console.error('Failed to load session history:', error);
    } finally {
      if (showLoading) setIsLoadingHistory(false);
    }
  }, [agentId]);

  useEffect(() => {
    setTaskDraft(null);
  }, [sessionId]);

  // Resolve initial session on mount: reuse latest empty session if available
  useEffect(() => {
    let cancelled = false;
    setActiveSessionId(null);

    const resolveInitialSession = async () => {
      try {
        const result = await listAgentSessions(agentId);
        if (cancelled) return;
        const sessions = result.success && Array.isArray((result.data as { sessions?: unknown[] })?.sessions)
          ? (result.data as { sessions: SessionHistoryItem[] }).sessions.map((s) => ({
            sessionId: s.sessionId,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            messageCount: s.messageCount,
            userMessageCount: s.userMessageCount,
            summary: s.summary,
          }))
          : [];
        setSessionHistory(sessions);
        const reusableSessionId = findReusableEmptySessionId(sessions);
        const reusableSession = sessions.find((item) => item.sessionId === reusableSessionId);
        if (reusableSession && reusableSession.messageCount > 0 && resolvedAgentType === 'role-agent') {
          hasAutoStartedRef.current = true;
          const restored = await restoreSession({
            sessionId: reusableSession.sessionId,
            projectId: agentId,
            entryType: 'role-agent',
            entryId: agentId,
          });
          if (cancelled) return;
          if (restored) {
            initializedSessionRef.current = reusableSession.sessionId;
            setActiveSessionId(reusableSession.sessionId);
            return;
          }
          hasAutoStartedRef.current = false;
        }
        setActiveSessionId(reusableSessionId ?? `agent-${agentId}-${Date.now()}`);
      } catch (error) {
        if (cancelled) return;
        console.error('[AgentDialogContent] Failed to resolve initial session:', error);
        setActiveSessionId(`agent-${agentId}-${Date.now()}`);
      }
    };

    void resolveInitialSession();
    return () => {
      cancelled = true;
    };
  }, [agentId, resolvedAgentType, restoreSession]);

  // Select an existing session
  const selectSession = useCallback(async (selectedSessionId: string) => {
    if (selectedSessionId === activeSessionId) {
      setShowHistory(false);
      return;
    }

    hasAutoStartedRef.current = true;
    const restoreToken = transitionGuardRef.current.begin(`restore:${selectedSessionId}`);
    pendingNewSessionRef.current = null;
    isInitializingSessionRef.current = null;
    setSwitchingSessionId(selectedSessionId);
    setToolExecutions([]);

    try {
      const entryType = resolvedAgentType === 'role-agent'
        ? 'role-agent'
        : resolvedAgentType === 'skill'
          ? 'skill'
          : 'agent';
      const restored = await restoreSession({
        sessionId: selectedSessionId,
        projectId: agentId,
        entryType,
        entryId: agentId,
      });
      if (!restored || !transitionGuardRef.current.isCurrent(restoreToken)) return;
      if (entryType === 'agent') {
        const binding = await bindAgentWindowSession({ sessionId: selectedSessionId, projectId: agentId });
        if (!binding.success) throw new Error(binding.error?.message || 'Failed to bind assistant session');
        if (!transitionGuardRef.current.isCurrent(restoreToken)) return;
      }
      initializedSessionRef.current = selectedSessionId;
      setActiveSessionId(selectedSessionId);
      setShowHistory(false);
      const replayableEvents = getReplayablePresentationToolEvents({
        host: 'agent',
        restoredSession: restored,
        policy: createWorkbenchPolicy(),
      });
      setToolExecutions([...replayableEvents, ...getPendingQuestionToolEvents(restored)].map(({ event, timestamp }) => ({
        id: event.toolCallId!,
        name: event.toolName,
        status: 'completed',
        result: event.result,
        timestamp: timestamp ?? Date.now(),
        canOpenInWorkbench: event.toolName !== 'ask_user_question',
      })));
    } catch (error) {
      console.error('[AgentDialogContent] Failed to restore session:', error);
      await loadSessionHistory();
    } finally {
      setSwitchingSessionId((current) => current === selectedSessionId ? null : current);
    }
  }, [activeSessionId, agentId, createWorkbenchPolicy, loadSessionHistory, resolvedAgentType, restoreSession]);

  // Create a new session, reusing an already-empty current or latest session unless forced
  const createNewSession = useCallback((options?: { force?: boolean; excludeSessionId?: string }) => {
    if (!options?.force && activeSessionId && !messages.some((message) => message.role === 'user')) {
      toast('当前已在新会话');
      setShowHistory(false);
      return;
    }

    const reusableSessionId = findReusableEmptySessionId(
      sessionHistory,
      options?.excludeSessionId ?? (options?.force ? activeSessionId : undefined),
    );
    if (reusableSessionId && reusableSessionId !== activeSessionId) {
      void selectSession(reusableSessionId);
      return;
    }

    const newId = `agent-${agentId}-${Date.now()}`;
    transitionGuardRef.current.invalidate();
    pendingNewSessionRef.current = {
      target: newId,
      previous: activeSessionId ?? initializedSessionRef.current,
    };
    setSwitchingSessionId(newId);
    setToolExecutions([]);
    toolCallIdRef.current = 0;
    setActiveSessionId(newId);
    setShowHistory(false);
    hasAutoStartedRef.current = false;
  }, [activeSessionId, agentId, messages, selectSession, sessionHistory]);

  // Delete a session
  const deleteSession = useCallback(async (e: React.MouseEvent, sessionIdToDelete: string) => {
    e.stopPropagation();
    try {
      const response = await deleteAgentSession(sessionIdToDelete, agentId);
      if (response.success) {
        clearWorkbenchSession(sessionIdToDelete);
        // Remove from history list
        setSessionHistory(prev => prev.filter(s => s.sessionId !== sessionIdToDelete));
        // If the deleted session is currently active, switch to another empty session or start a new one
        if (activeSessionId === sessionIdToDelete) {
          createNewSession({ force: true, excludeSessionId: sessionIdToDelete });
        }
      }
    } catch (error) {
      console.error('Failed to delete session:', error);
    }
  }, [activeSessionId, clearWorkbenchSession, createNewSession]);

  // Initialize agent via Launcher API
  useEffect(() => {
    if (
      !sessionId
      || !settingsLoaded
      || isInitializingSessionRef.current === sessionId
      || (isInitialized && initializedSessionRef.current === sessionId)
    ) return;
    isInitializingSessionRef.current = sessionId;
    const initializationToken = transitionGuardRef.current.begin(`initialize:${sessionId}`);

    const initAgent = async () => {
      try {
        setAgentStatus(agentId, AgentStatus.RUNNING);

        // Map resolved type to entry type for launcher API
        const entryTypeMap: Record<string, EntryType> = {
          'role-agent': 'role-agent',
          'assistant': 'agent',
          'agent': 'agent',
          'unknown': 'agent',
          'project': 'project',
          'skill': 'skill',
        };
        const entryType = entryTypeMap[resolvedAgentType] || 'role-agent';

        // Call launcher API to initialize agent with all configuration
        // The launcher also creates/registers the runtime. Give it the exact UI
        // session id so initializeSession reuses that session instead of creating
        // a second history file and a second in-memory Agent for every window open.
        const launchResult = await launchEntry({
          entryType,
          entryId: agentId,
          sessionId,
        });

        if (!launchResult.success) {
          throw new Error(launchResult.error?.message || 'Failed to launch agent');
        }

        const launchFacts = launchResult.data as {
          sessionId?: string;
          agentType?: string;
          projectId?: string;
          entryType?: string;
          entryId?: string;
          systemPrompt?: string;
          baseDir?: string;
        };
        const { systemPrompt = '', baseDir } = launchFacts;

        const llmConfig = normalizeRuntimeLLMConfig(getEffectiveConfig());

        await initialize(
          sessionId,
          {
            projectId: launchFacts.projectId || agentId,
            projectName: displayName,
          },
          {
            agentType: typeof launchFacts.agentType === 'string' ? launchFacts.agentType : resolvedAgentType,
            systemPrompt,
            ...(baseDir ? { agentBaseDir: baseDir } : {}),
          },
          llmConfig
        );
        if (!transitionGuardRef.current.isCurrent(initializationToken)) {
          return;
        }
        if (entryType === 'agent') {
          const binding = await bindAgentWindowSession({ sessionId, projectId: agentId });
          if (!binding.success) throw new Error(binding.error?.message || 'Failed to bind assistant session');
          if (!transitionGuardRef.current.isCurrent(initializationToken)) return;
        }
        initializedSessionRef.current = sessionId;

        setActiveSessionId(sessionId);
        const pendingNewSession = pendingNewSessionRef.current;
        if (pendingNewSession?.target === sessionId) {
          pendingNewSessionRef.current = null;
          setSwitchingSessionId((current) => current === sessionId ? null : current);
        }
      } catch (error) {
        if (!transitionGuardRef.current.isCurrent(initializationToken)) {
          return;
        }
        console.error('[AgentDialogContent] Failed to initialize agent:', error);

        setAgentStatus(agentId, AgentStatus.ERROR);
        const pendingNewSession = pendingNewSessionRef.current;
        if (pendingNewSession?.target === sessionId) {
          pendingNewSessionRef.current = null;
          setActiveSessionId(pendingNewSession.previous);
          setSwitchingSessionId((current) => current === sessionId ? null : current);
        }
      } finally {
        if (transitionGuardRef.current.isCurrent(initializationToken)) {
          isInitializingSessionRef.current = null;
        }
      }
    };

    initAgent();
  }, [sessionId, settingsLoaded, isInitialized, initialize, setAgentStatus, agentId, resolvedAgentType, displayName, getEffectiveConfig]);

  useEffect(() => {
    if (
      !initialMessage?.trim()
      || !shouldAutoStartSession({
        isInitialized,
        isRestoring,
        switchingSessionId,
        hasAutoStarted: hasAutoStartedRef.current,
        messageCount: messages.length,
        isThinking,
      })
    ) return;

    hasAutoStartedRef.current = true;
    const sendInitialMessage = async () => {
      try {
        await sendMessageStream(initialMessage);
      } catch (error) {
        console.error('[AgentDialogContent] Failed to send initial message:', error);
      }
    };

    sendInitialMessage();
  }, [
    initialMessage,
    isInitialized,
    isRestoring,
    isThinking,
    messages.length,
    sendMessageStream,
    switchingSessionId,
  ]);

  // Assistants use the presentation-only greeting above.
  useEffect(() => {
    if (
      initialMessage?.trim()
      || resolvedAgentType !== 'role-agent'
      || !shouldAutoStartSession({
        isInitialized,
        isRestoring,
        switchingSessionId,
        hasAutoStarted: hasAutoStartedRef.current,
        messageCount: messages.length,
        isThinking,
      })
    ) return;

    hasAutoStartedRef.current = true;

    const generateWelcome = async () => {
      try {
        await sendMessageStream(
          '你好！请根据你的人设做一段简短有趣的自我介绍。'
        );
      } catch (error) {
        console.error('[AgentDialogContent] Failed to generate welcome:', error);
      }
    };

    generateWelcome();
  }, [
    initialMessage,
    isInitialized,
    isRestoring,
    isThinking,
    messages.length,
    resolvedAgentType,
    sendMessageStream,
    switchingSessionId,
  ]);

  const handleSendMessage = useCallback(async (content: string, images?: ChatImageReference[]) => {
    if (!isInitialized || switchingSessionId || isRestoring || (!content.trim() && !images?.length)) return false;
    setToolExecutions(clearActiveToolExecution);
    try {
      await sendMessageStream(content, images);
    } finally {
      setToolExecutions(clearActiveToolExecution);
    }
    return true;
  }, [isInitialized, isRestoring, sendMessageStream, switchingSessionId]);

  const attachments = useChatAttachments(workingDirectory ?? '', sessionId || agentId);

  const [answeredQuestions, setAnsweredQuestions] = useState<Set<number | string>>(new Set());

  const handleQuestionAnswer = useCallback((messageIndex: number | string, selectedLabels: string[]) => {
    setAnsweredQuestions(prev => new Set([...prev, messageIndex]));
    void handleSendMessage(`已回答上一个问题：${selectedLabels.join('、')}。请基于这个选择继续执行，不要重复提问。`).catch(console.error);
  }, [handleSendMessage]);

  const wrappedSendMessage = (content: string) => attachments.submit(content, handleSendMessage);

  const handleOpenDirectory = () => {
    const windowManager = AppWindowManager.getInstance();
    windowManager.openComponentWindow(
      `workspace-agent-${agentId}`,
      `${displayName} 的工作区`,
      WorkspaceWindow,
      {
        projectId: `agent-${agentId}`,
        projectName: displayName,
        basePath: `data/agents/${agentId}`,
        entryType: resolvedAgentType === 'role-agent' ? 'role-agent' : 'agent',
        entryId: agentId,
      },
      {
        position: {
          width: 1200,
          height: 800,
        },
      }
    );
  };

  const handleOpenWorkspaceInWorkbench = () => {
    openWorkbenchWorkspace(sessionId, {
      viewId: `workspace-agent-${agentId}`,
      kind: 'workspace',
      title: `${displayName} 的工作区`,
      workspace: {
        entryType: resolvedAgentType === 'project' ? 'project' : 'agent',
        entryId: agentId,
      },
    });
  };

  const handleToggleWorkbench = () => {
    if (!sessionId) return;
    if (workbenchState?.isOpen) {
      closeWorkbench(sessionId);
      return;
    }
    openWorkbench(sessionId);
  };

  const openTaskDraft = useCallback(() => {
    if (!taskRuntimeSupported || taskRuntime.hasActiveTask || taskDraft) return;
    taskRuntime.clearError();
    setTaskDraft({
      requestId: createAgentTaskRequestId(),
      title: '',
      objective: '',
      acceptanceCriteria: [''],
    });
  }, [taskDraft, taskRuntime, taskRuntimeSupported]);

  const submitTaskDraft = useCallback(async () => {
    if (!taskDraft) return;
    if (
      taskRuntime.snapshot?.execution.status === 'failed'
      && taskRuntime.snapshot.execution.requestId === taskDraft.requestId
    ) {
      const retried = await taskRuntime.control('retry');
      if (retried) setTaskDraft(null);
      return;
    }
    const created = await taskRuntime.create(taskDraft);
    if (created) setTaskDraft(null);
  }, [taskDraft, taskRuntime]);

  const taskPanel = taskDraft ? (
    <AgentTaskDraftCard
      draft={taskDraft}
      submitting={taskRuntime.pendingAction === 'create'}
      error={taskRuntime.error}
      onChange={setTaskDraft}
      onCancel={() => {
        taskRuntime.clearError();
        setTaskDraft(null);
      }}
      onSubmit={() => void submitTaskDraft()}
    />
  ) : shouldShowAgentTaskPanel(taskRuntime.snapshot, taskRuntime.hasActiveTask) ? (
      <AgentTaskCard
        snapshot={taskRuntime.snapshot!}
        error={taskRuntime.error}
        pendingAction={taskRuntime.pendingAction}
        onControl={(action) => void taskRuntime.control(action)}
      />
    ) : taskRuntime.error ? (
      <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
        任务功能暂不可用：{taskRuntime.error}
      </div>
    ) : null;

  const isLauncherBackedAgent =
    resolvedAgentType === 'role-agent'
    || resolvedAgentType === 'assistant'
    || resolvedAgentType === 'agent'
    || resolvedAgentType === 'unknown'
    || resolvedAgentType === 'project'
    || resolvedAgentType === 'skill';

  if (!isLauncherBackedAgent && !agent) {
    return (
      <div className="flex items-center justify-center h-full text-gray-500">
        Agent not found
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-col h-full text-gray-800 dark:text-gray-200">
      <div className="native-drag-region shrink-0 px-4 py-2 border-b border-white/20 dark:border-white/10">
        <div className="flex items-center gap-3">
          <span className="shrink-0 text-3xl">{agent?.icon || (resolvedAgentType === 'role-agent' ? '🎭' : '🤖')}</span>
          <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 [&>button]:shrink-0">
              <h2 className="truncate font-semibold text-lg text-gray-900 dark:text-white" title={displayName}>
                {displayName}
              </h2>
              {exportEntryType && (
                <EntryExportButton entryType={exportEntryType} entryId={agentId} />
              )}

              {/* Session history button */}
              <div className="native-no-drag relative shrink-0">
                <button
                  onClick={() => {
                    const opening = !showHistory;
                    setShowHistory(opening);
                    if (opening) void loadSessionHistory(false);
                  }}
                  className="flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-gray-100/20 transition-colors"
                  title="历史会话"
                >
                  <Clock className="w-3.5 h-3.5 text-gray-500" />
                  <span className="text-xs text-gray-500">
                    {sessionHistory.length > 0 ? `${sessionHistory.length}` : ''}
                  </span>
                  <ChevronDown className="w-3 h-3 text-gray-500" />
                </button>

                {/* Session history dropdown */}
                {showHistory && (
                  <div className="absolute top-full left-0 mt-2 z-50 bg-white border border-gray-200 rounded-lg shadow-lg max-h-96 overflow-y-auto min-w-72 dark:bg-gray-800 dark:border-gray-700">
                    <div className="p-2">
                      {/* New session button */}
                      <button
                        onClick={() => createNewSession()}
                        disabled={Boolean(switchingSessionId) || isRestoring}
                        className="w-full text-left px-3 py-2.5 rounded-lg bg-primary/5 hover:bg-primary/10 text-primary transition-colors border border-primary/20 mb-1"
                      >
                        <div className="flex items-center gap-2">
                          <Plus className="w-4 h-4" />
                          <span className="font-medium text-sm">新建会话</span>
                        </div>
                      </button>

                      {/* Divider */}
                      <div className="h-px bg-gray-200 my-2 dark:bg-gray-700" />

                      {/* Session history list */}
                      {isLoadingHistory ? (
                        <div className="flex items-center justify-center py-4">
                          <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
                          <span className="ml-2 text-xs text-gray-400">加载中...</span>
                        </div>
                      ) : sessionHistory.length === 0 ? (
                        <div className="text-center py-4 text-xs text-gray-400">
                          暂无历史会话
                        </div>
                      ) : (
                        sessionHistory.map((session) => (
                          <div
                            key={session.sessionId}
                            className="group flex items-center gap-1"
                          >
                            <button
                              onClick={() => void selectSession(session.sessionId)}
                              disabled={Boolean(switchingSessionId) || isRestoring}
                              className={`flex-1 text-left px-3 py-2.5 rounded-lg transition-colors mb-1 ${
                                session.sessionId === activeSessionId
                                  ? 'bg-primary/10 text-primary'
                                  : 'hover:bg-gray-50 text-gray-700 dark:hover:bg-gray-700 dark:text-gray-300'
                              }`}
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-medium text-sm truncate max-w-[60%]">
                                  {session.summary?.split('...')[0] || session.summary || `会话 ${session.sessionId.slice(0, 8)}`}
                                </span>
                                {switchingSessionId === session.sessionId ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                                ) : (
                                  <span className="text-xs text-gray-400">
                                    {session.messageCount} 条消息
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center justify-between mt-1">
                                <span className="text-xs text-gray-400">
                                  {new Date(session.updatedAt).toLocaleDateString('zh-CN', {
                                    month: 'short',
                                    day: 'numeric',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}
                                </span>
                              </div>
                            </button>
                            {/* Delete session button */}
                            <button
                              onClick={(e) => deleteSession(e, session.sessionId)}
                              className="mb-1 p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50 opacity-0 group-hover:opacity-100 transition-all dark:hover:bg-red-900/20"
                              title="删除会话"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div className="shrink-0 whitespace-nowrap">
              <StatusIndicator status={agent?.status || AgentStatus.RUNNING} isThinking={isThinking} />
            </div>
          </div>
        </div>
        <button
          ref={workbenchTriggerRef}
          onClick={handleToggleWorkbench}
          className="native-no-drag relative ml-auto rounded-lg p-2 text-gray-500 transition-colors hover:bg-gray-100/30 hover:text-gray-800 dark:hover:text-gray-100"
          title={workbenchState?.isOpen ? '关闭 Sidebar' : '打开 Sidebar'}
          aria-label={`${workbenchState?.isOpen ? '关闭' : '打开'} Sidebar${workbenchState?.views.length ? `，${workbenchState.views.length} 个视图` : ''}`}
          aria-pressed={Boolean(workbenchState?.isOpen)}
        >
          {workbenchState?.isOpen
            ? <PanelRightClose className="h-5 w-5" />
            : <PanelRightOpen className="h-5 w-5" />}
          {Boolean(workbenchState?.views.length) && (
            <span className="absolute -right-1 -top-1 min-w-4 rounded-full bg-sky-500 px-1 text-center text-[10px] leading-4 text-white">
              {workbenchState?.views.length}
            </span>
          )}
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <ChatComposerLayout composer={
            <ChatInputBar
              draftKey={sessionId || agentId}
              supportsVision={supportsVision}
              onPasteFiles={attachments.handleUpload}
              onSubmit={wrappedSendMessage}
              lightBg
              disabled={!isInitialized || isRunning || isRestoring || Boolean(switchingSessionId) || taskRuntime.blocksChat}
              placeholder={`向 ${displayName} 发送消息...`}
              onUpload={attachments.handleUpload}
              onStop={taskRuntime.blocksChat ? undefined : abort}
              isGenerating={isThinking}
              uploadedFiles={attachments.uploadedFiles}
              onRemoveFile={attachments.onRemoveFile}
              uploadError={attachments.uploadError}
              uploading={attachments.uploading}
              onCreateTask={taskRuntimeSupported ? openTaskDraft : undefined}
              createTaskDisabled={
                taskRuntime.loading
                || taskRuntime.hasActiveTask
                || Boolean(taskDraft)
                || Boolean(taskRuntime.pendingAction)
              }
            />
          }>
            <div className="min-h-0 flex-1 overflow-hidden flex flex-col">
              <MessageList
                messages={displayMessages}
                isLoading={isThinking}
                toolExecutions={visibleToolExecutions}
                onOpenToolInWorkbench={handleOpenToolInWorkbench}
                onQuestionAnswer={handleQuestionAnswer}
                answeredQuestions={answeredQuestions}
                taskContent={taskPanel}
              />
            </div>
          </ChatComposerLayout>
          {settingsLoadFailed && <div className="px-4 py-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20">无法加载当前模型配置，会话未启动。请检查设置服务后重新打开窗口。</div>}
          {uiState.errorMessage && <div className="px-4 py-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20">{uiState.errorMessage}</div>}
        </div>
        <WorkbenchSidebar
          sessionId={sessionId}
          triggerRef={workbenchTriggerRef}
          onOpenLegacyWorkspace={handleOpenDirectory}
          onOpenWorkspaceView={handleOpenWorkspaceInWorkbench}
        />
      </div>
    </div>
  );
}
