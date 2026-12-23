/**
 * AgentDialogContent Component
 * Main component for Agent dialog using real pi-agent core
 * Supports both built-in agents (pm, architect, etc.) and user-created role agents
 *
 * Features:
 * - Reuses sessions with no user turns when opened
 * - Persistent session navigation and on-demand result views
 * - Delete session support
 * - Uses Launcher API for agent initialization
 */

import { useEffect, useLayoutEffect, useRef, useCallback, useMemo, useState } from 'react';

import { isElectron } from '@originos/core/lib/integrations/electron/env';
import { bindAgentWindowSession, deleteAgentSession, getAgentContent, listAgentSessions } from '@originos/core/lib/integrations/electron/services/agent-session';
import { launchEntry } from '@originos/core/lib/integrations/electron/services/misc';
import {
  readSessionImage, sessionAttachmentUrl, statSessionAttachment, type SessionAttachmentRequest,
} from '@originos/core/lib/integrations/electron/services/workspace';
import { normalizeRuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/client';
import { usePiAgent, type ClientAgentEvent } from '@originos/core/lib/integrations/pi-agent/hooks';
import { AgentStatus } from '@originos/core/types';

import {
  createAgentTaskRequestId,
  type AgentTaskDraftInput,
} from '@/services/agent-task-runtime';
import { AppWindowManager } from '@/services/AppWindowManager';
import {
  consumePresentationToolEvent,
  createConversationWorkbenchPolicy,
  getReplayablePresentationToolEvents,
  getPendingQuestionToolEvents,
  type PresentationToolEndEvent,
} from '@/services/conversation-workbench';
import { useAgentRegistryStore } from '@/store/agentRegistry';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';
import { useSettingsStore, useSessionVision } from '@/store/settingsStore';
import { toast } from '@/store/toastStore';

import { EntryExportButton } from '@/components/os/EntryExportButton';
import { WorkspaceWindow } from '@/components/os/workspace';
import { HistoryAttachments, SentAttachments } from '@/components/ui/chat/SentAttachments';
import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import { ChatComposerLayout } from '@/components/ui/chat-composer-layout';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { WorkbenchSidebar } from '@/components/workbench';

import { useChatAttachments } from '@/lib/hooks/use-file-upload';

import { parseAgentDialogPresentation, type AgentDialogPresentation } from './agent-dialog-presentation';
import { shouldShowAgentTaskPanel } from './agent-task-panel-visibility';
import { AgentSessionSidebar, getSessionTitle, type SessionHistoryItem } from './AgentSessionSidebar';
import { AgentTaskCard } from './AgentTaskCard';
import { AgentTaskDraftCard } from './AgentTaskDraftCard';
import MessageList, { type Message } from './MessageList';
import { openSentFile } from './open-sent-file';
import {
  createSessionTransitionGuard,
  findReusableEmptySessionId,
  shouldAutoStartSession,
  type SessionTransitionToken,
} from './session-transition-guard';
import StatusIndicator from './StatusIndicator';
import {
  beginVisibleToolExecution,
  clearActiveToolExecution,
  finishVisibleToolExecution,
  selectVisibleToolExecutions,
} from './tool-execution-visibility';
import { useAgentDialogPanels } from './use-agent-dialog-panels';
import {
  supportsAgentTaskRuntime,
  useAgentTaskRuntime,
} from './use-agent-task-runtime';

import type { EntryType } from '@originos/core/lib/features/services/launcher/base';
import type { RestoreAgentSessionResult } from '@originos/core/lib/integrations/pi-agent/session-restore';

const headerButton = 'native-no-drag group inline-flex h-8 shrink-0 items-center justify-center rounded-lg text-gray-600 transition-colors hover:bg-black/5 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 dark:text-gray-300 dark:hover:bg-white/10 dark:hover:text-white';

// Use a native 20px grid so straight 2px strokes land on pixel boundaries.
const HeaderIcon = ({ name }: { name: 'panel-left' | 'new-session' | 'panel-right' }): JSX.Element => (
  <svg
    aria-hidden="true"
    width="20"
    height="20"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    className="text-gray-700 transition-colors group-hover:text-inherit dark:text-gray-200"
  >
    {name === 'new-session' ? (
      <>
        <path d="M10 3H5a3 3 0 0 0-3 3v9a3 3 0 0 0 3 3h9a3 3 0 0 0 3-3v-5" />
        <path d="M15 2.5a1.77 1.77 0 0 1 2.5 2.5L10 12.5 7 13l.5-3Z" />
      </>
    ) : (
      <>
        <rect x="2" y="3" width="16" height="14" rx="3" />
        <path d={name === 'panel-left' ? 'M7 3v14' : 'M13 3v14'} />
      </>
    )}
  </svg>
);

interface AgentDialogContentProps {
  agentId: string;
  agentName?: string;
  agentType?: string;
  initialMessage?: string;
}

async function loadPresentation(agentId: string): Promise<AgentDialogPresentation> {
  try {
    const { success, data } = await getAgentContent(agentId);
    if (success && typeof data?.content === 'string') {
      return parseAgentDialogPresentation(data.content);
    }
  } catch {
    // An unavailable Agent.md must not prevent a conversation.
  }
  return { workbench: 'auto', welcome: '' };
}

function useAgentPresentation(agentId: string, agentType: string, name: string, initialMessage?: string): {
  workbenchMode: AgentDialogPresentation['workbench'] | undefined;
  workbenchEnabled: boolean;
  welcome: string | undefined;
  openingMessage: string | undefined;
} {
  const isAssistant = ['assistant', 'agent', 'unknown'].includes(agentType);
  const isDialogAgent = isAssistant || agentType === 'role-agent';
  const [presentation, setPresentation] = useState<AgentDialogPresentation | null>(null);
  const request = useRef<Promise<AgentDialogPresentation>>();
  useEffect(() => {
    if (!isDialogAgent) {
      return;
    }
    request.current ??= loadPresentation(agentId);
    void request.current.then(setPresentation);
  }, [agentId, isDialogAgent]);

  const workbenchMode = isDialogAgent ? presentation?.workbench : 'auto';
  const workbenchEnabled = workbenchMode === 'always' || workbenchMode === 'auto';
  // Tasks can start immediately. A role's introduction must wait until we know
  // that the agent did not specify a static welcome.
  let openingMessage = initialMessage?.trim() ? initialMessage : undefined;
  let welcome = isDialogAgent && !openingMessage ? presentation?.welcome : undefined;
  if (welcome === '') {
    if (isAssistant) {
      welcome = `你好，我是${name} AI 助手，有什么可以帮你？`;
    } else {
      openingMessage = '你好！请根据你的人设做一段简短有趣的自我介绍。';
    }
  }
  return { workbenchMode, workbenchEnabled, welcome, openingMessage };
}

// Keep requests, session guards and the one-time role introduction scoped to one agent.
const AgentDialogContent = (props: AgentDialogContentProps): JSX.Element => (
  <AgentDialogSession key={props.agentId} {...props} />
);
export default AgentDialogContent;

const AgentDialogSession = ({ agentId, agentName, agentType: propAgentType, initialMessage }: AgentDialogContentProps): JSX.Element => {
  const agents = useAgentRegistryStore((state) => state.agents);
  const agent = agents ? Object.values(agents).filter(Boolean).find((a) => a?.id === agentId) : undefined;
  const setAgentStatus = useAgentRegistryStore((state) => state.setAgentStatus);

  // Resolve display name and type from props or registry
  const displayName = agentName || agent?.displayName || agent?.name || agentId;
  const resolvedAgentType = propAgentType === 'unknown' ? 'agent' : (propAgentType || agent?.type || 'agent');
  const { workbenchMode, workbenchEnabled, welcome, openingMessage } = useAgentPresentation(
    agentId, resolvedAgentType, displayName, initialMessage,
  );
  let exportEntryType: 'agent' | 'role-agent' | null = 'agent';
  if (resolvedAgentType === 'role-agent') {
    exportEntryType = 'role-agent';
  } else if (resolvedAgentType === 'project' || resolvedAgentType === 'skill') {
    exportEntryType = null;
  }

  // Session history state
  const [sessionHistory, setSessionHistory] = useState<SessionHistoryItem[]>([]);
  const [historyError, setHistoryError] = useState<string>();
  const historyRequestRef = useRef(0);
  const [deleting, setDeleting] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [switchingSessionId, setSwitchingSessionId] = useState<string | null>(null);
  const transitionGuardRef = useRef(createSessionTransitionGuard());
  const pendingNewSessionRef = useRef<{ target: string; previous: string | null } | null>(null);
  const initializedSessionRef = useRef<string | null>(null);
  const isInitializingSessionRef = useRef<string | null>(null);

  // Resolved on mount: reuse the latest empty session if present, otherwise create a fresh one
  const sessionId = activeSessionId ?? '';
  const sessionTitle = useMemo(() => {
    const current = sessionHistory.find((item) => item.sessionId === sessionId);
    return current ? getSessionTitle(current) : '新会话';
  }, [sessionHistory, sessionId]);
  const taskRuntimeSupported = supportsAgentTaskRuntime(resolvedAgentType);

  const {
    initialize,
    workingDirectory,
    modelCapability,
    sendMessageStream,
    isInitialized,
    sessionId: runtimeSessionId,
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
  const switching = isRestoring || Boolean(switchingSessionId);
  const sessionBusy = !sessionId || switching || deleting;
  const runtimeReady = Boolean(sessionId) && isInitialized && (!runtimeSessionId || runtimeSessionId === sessionId);
  const taskRuntime = useAgentTaskRuntime({
    sessionId,
    enabled: taskRuntimeSupported && runtimeReady && !switching,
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
    return (): void => { active = false; };
  }, [loadSettingsFromServer]);

  // An explicit retry or a completed turn can supersede an older list request.
  const loadSessionHistory = useCallback(async (showLoading = false): Promise<SessionHistoryItem[]> => {
    const request = ++historyRequestRef.current;
    if (showLoading) {
      setIsLoadingHistory(true);
    }
    try {
      const result = await listAgentSessions(agentId);
      const sessions = (result.data as { sessions?: SessionHistoryItem[] } | undefined)?.sessions;
      if (!result.success || !Array.isArray(sessions)) {
        throw new Error('Invalid session list');
      }
      if (request === historyRequestRef.current) {
        setSessionHistory(sessions);
        setHistoryError(undefined);
      }
      return sessions;
    } catch {
      if (request === historyRequestRef.current) {
        setHistoryError('无法加载会话列表，请重试。');
      }
      return [];
    } finally {
      if (request === historyRequestRef.current) {
        setIsLoadingHistory(false);
      }
    }
  }, [agentId]);
  const retryHistory = useCallback((): void => { void loadSessionHistory(true); }, [loadSessionHistory]);

  const updateHistory = useCallback((update: (history: SessionHistoryItem[]) => SessionHistoryItem[]): void => {
    // A list captured before creation or deletion must not undo the local change.
    historyRequestRef.current += 1;
    setIsLoadingHistory(false);
    setSessionHistory(update);
  }, []);

  // Restored receipts outlive transient tool rows and are never auto-played.
  const [restoredSession, setRestoredSession] = useState<RestoreAgentSessionResult | null>(null);
  const pendingToolResults = useRef<PresentationToolEndEvent[]>([]);
  const [toolExecutions, setToolExecutions] = useState<ToolExecution[]>([]);
  const visibleToolExecutions = selectVisibleToolExecutions(toolExecutions);
  const toolCallIdRef = useRef(0);

  useEffect(() => {
    toolCallIdRef.current = 0;
    pendingToolResults.current = [];
  }, [sessionId]);

  const workbenchTriggerRef = useRef<HTMLButtonElement>(null);
  const workbenchState = useConversationWorkbenchStore((state) => workbenchEnabled ? state.sessions[sessionId] : undefined);
  const hasViews = Boolean(workbenchState?.views.length);
  const keepWorkbenchOpenWhenEmpty = workbenchMode === 'always';
  const canRenderWorkbench = hasViews || keepWorkbenchOpenWhenEmpty;
  const workbenchOpen = canRenderWorkbench && Boolean(workbenchState?.isOpen);
  const {
    hostRef, contentRef, historyTriggerRef, historyPanelRef, narrow, workbenchDrawer, compactHeader,
    historyOpen, toggleHistory, dismissDrawer,
  } = useAgentDialogPanels(workbenchOpen);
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

  const replayableEvents = useMemo(() => {
    if (!workbenchEnabled || restoredSession?.sessionId !== sessionId) {
      return [];
    }
    return getReplayablePresentationToolEvents({
      host: 'agent', restoredSession, policy: createWorkbenchPolicy(),
    });
  }, [createWorkbenchPolicy, restoredSession, sessionId, workbenchEnabled]);
  const hasWorkbench = canRenderWorkbench || replayableEvents.length > 0;

  useLayoutEffect(() => {
    if (workbenchEnabled && restoredSession?.sessionId === sessionId) {
      closeWorkbench(sessionId);
    }
  }, [closeWorkbench, restoredSession, sessionId, workbenchEnabled]);

  useEffect(() => {
    if (!sessionId) {
      return;
    }
    const present = (event: PresentationToolEndEvent): void => {
      consumePresentationToolEvent({ host: 'agent', sessionId, event, policy: createWorkbenchPolicy() });
    };
    // A first task can finish before the Agent.md request. Only replay results
    // from this session once the agent's preference is known.
    if (workbenchEnabled) {
      pendingToolResults.current.forEach(present);
    }
    if (workbenchMode !== undefined) {
      pendingToolResults.current = [];
    }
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
        if (workbenchMode === undefined) {
          pendingToolResults.current.push(event);
        } else if (workbenchEnabled) {
          present(event);
        }
        setToolExecutions(prev => finishVisibleToolExecution(prev, event));
      } else if (event.type === 'turn_end' || event.type === 'agent_end') {
        setToolExecutions(clearActiveToolExecution);
        if (event.type === 'agent_end') {
          void loadSessionHistory();
        }
      }
    });
    return unsubscribe || undefined;
  }, [createWorkbenchPolicy, loadSessionHistory, sessionId, subscribe, workbenchEnabled, workbenchMode]);

  const activateRestoredSession = useCallback((restored: RestoreAgentSessionResult): void => {
    const { sessionId: restoredId } = restored;
    setRestoredSession(restored);
    setToolExecutions(getPendingQuestionToolEvents(restored).map(({ event, timestamp }) => ({
      id: event.toolCallId!,
      name: event.toolName,
      status: 'completed',
      result: event.result,
      timestamp: timestamp ?? Date.now(),
    })));
    initializedSessionRef.current = restoredId;
    setActiveSessionId(restoredId);
  }, []);

  const historySessionId = runtimeReady && !switching ? sessionId : null;
  // A desktop stat can finish after switching sessions or closing the dialog.
  const openEpoch = useRef(0);
  useLayoutEffect(() => (): void => { openEpoch.current += 1; }, [historySessionId]);

  const desktop = isElectron();
  const messages: Message[] = agentMessages
    ?.map((msg, idx): Message => {
      const { id: messageId, display, historyDisplay } = msg;
      let caption: string | undefined;
      let userAttachments: JSX.Element | undefined;
      if (msg.role === 'user' && display?.files.length) {
        caption = display.text;
        userAttachments = (
          <SentAttachments
            files={display.files}
            onOpenFile={desktop ? (file): Promise<void> => openSentFile(workingDirectory, file.path) : undefined}
          />
        );
      } else if (msg.role === 'user' && historySessionId && messageId?.trim() && historyDisplay?.files.length) {
        const { files, text } = historyDisplay;
        const request = (index: number): SessionAttachmentRequest => ({
          sessionId: historySessionId, projectId: agentId, entryId: agentId,
          entryType: resolvedAgentType === 'role-agent' ? 'role-agent' : 'agent',
          messageId, index,
        });
        const statFile = (index: number): Promise<{ size: number }> => statSessionAttachment(request(index));
        const openFile = async (index: number): Promise<void> => {
          const file = files[index];
          const epoch = openEpoch.current;
          await statFile(index);
          if (file && epoch === openEpoch.current) {
            await openSentFile(workingDirectory, file.path);
          }
        };
        caption = text;
        userAttachments = (
          <HistoryAttachments
            files={files}
            scopeKey={`${historySessionId}:${messageId}`}
            statFile={statFile}
            getUrl={desktop ? undefined : (index): string => sessionAttachmentUrl(request(index))}
            readImage={(index) => readSessionImage(request(index))}
            onOpenFile={desktop ? openFile : undefined}
          />
        );
      }
      return {
        id: msg.id || `msg-${idx}`,
        role: msg.role as Message['role'],
        content: caption ?? [
          msg.content, ...(msg.images ?? []).map(image => `[图片: ${image.name ?? image.path}]`),
        ].filter(Boolean).join('\n'),
        userAttachments,
        timestamp: msg.timestamp,
        isStreaming: msg.isStreaming,
        usage: msg.usage,
        contextTokenEstimate: msg.contextTokenEstimate,
      };
    })
    // Hide only the user-side system trigger message
    .filter(msg => !(msg.role === 'user' && !msg.userAttachments && msg.content.startsWith('你好！请根据你的人设')))
    || [];

  // Presentation only: the greeting must not create a turn or make an empty
  // session non-reusable. Session lifecycle checks keep using real messages.
  const [welcomedSessionId, setWelcomedSessionId] = useState<string | null>(null);
  const showWelcome = welcome && sessionId && !switching
    && (!agentMessages?.length || welcomedSessionId === sessionId);
  useLayoutEffect(() => {
    // Keep a visible greeting through the first turn, but never add one to restored history.
    if (!switching) setWelcomedSessionId(showWelcome ? sessionId : null);
  }, [sessionId, showWelcome, switching]);

  const displayMessages: Message[] = showWelcome && welcome
    ? [{
      id: `assistant-welcome-${agentId}`,
      role: 'assistant',
      content: welcome,
    }, ...messages]
    : messages;

  const hasUserMessages = messages.some((message) => message.role === 'user');

  useEffect(() => {
    setTaskDraft(null);
  }, [sessionId]);

  // Resolve initial session on mount: reuse latest empty session if available
  useEffect(() => {
    let cancelled = false;
    const guard = transitionGuardRef.current;
    setActiveSessionId(null);

    const resolveInitialSession = async (): Promise<void> => {
      try {
        const sessions = await loadSessionHistory(true);
        if (cancelled) return;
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
          if (restored && restored.sessionId === reusableSession.sessionId) {
            activateRestoredSession(restored);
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
    return (): void => {
      cancelled = true;
      historyRequestRef.current += 1;
      guard.invalidate();
    };
  }, [activateRestoredSession, agentId, loadSessionHistory, resolvedAgentType, restoreSession]);

  // Pi switches its runtime before the desktop window acknowledges the binding.
  // Roll it back on failure so a draft cannot be sent to a different session.
  const bindWindowSession = useCallback(async (
    target: string, previous: string | null, token: SessionTransitionToken,
  ): Promise<void> => {
    try {
      const binding = await bindAgentWindowSession({ sessionId: target, projectId: agentId });
      if (!binding.success) {
        throw new Error('Failed to bind assistant session');
      }
    } catch (error) {
      if (previous && transitionGuardRef.current.isCurrent(token)) {
        await restoreSession({ sessionId: previous, projectId: agentId, entryId: agentId, entryType: 'agent' });
      }
      throw error;
    }
  }, [agentId, restoreSession]);

  // Select an existing session
  const selectSession = useCallback(async (selectedSessionId: string) => {
    dismissDrawer();
    if (selectedSessionId === activeSessionId) {
      return;
    }

    hasAutoStartedRef.current = true;
    const restoreToken = transitionGuardRef.current.begin(`restore:${selectedSessionId}`);
    pendingNewSessionRef.current = null;
    isInitializingSessionRef.current = null;
    setSwitchingSessionId(selectedSessionId);
    setToolExecutions(clearActiveToolExecution);

    const entryType = resolvedAgentType === 'role-agent' || resolvedAgentType === 'skill'
      ? resolvedAgentType : 'agent';
    try {
      const restored = await restoreSession({
        sessionId: selectedSessionId,
        projectId: agentId,
        entryType,
        entryId: agentId,
      });
      if (restored?.sessionId !== selectedSessionId || !transitionGuardRef.current.isCurrent(restoreToken)) {
        return;
      }
      if (entryType === 'agent') {
        await bindWindowSession(selectedSessionId, activeSessionId, restoreToken);
        if (!transitionGuardRef.current.isCurrent(restoreToken)) {
          return;
        }
      }
      activateRestoredSession(restored);
    } catch {
      if (transitionGuardRef.current.isCurrent(restoreToken)) {
        toast('切换会话失败，请重试。');
        void loadSessionHistory();
      }
    } finally {
      setSwitchingSessionId((current) => current === selectedSessionId ? null : current);
    }
  }, [activateRestoredSession, activeSessionId, agentId, bindWindowSession, dismissDrawer, loadSessionHistory, resolvedAgentType, restoreSession]);

  // Create a new session, reusing an already-empty current or latest session unless forced
  const createNewSession = useCallback((options?: { force?: boolean; excludeSessionId?: string }) => {
    dismissDrawer();
    if (!options?.force && activeSessionId && !hasUserMessages) {
      toast('当前已在新会话');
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
    hasAutoStartedRef.current = false;
  }, [activeSessionId, agentId, dismissDrawer, hasUserMessages, selectSession, sessionHistory]);

  const deleteSession = useCallback(async (sessionIdToDelete: string): Promise<void> => {
    setDeleting(true);
    try {
      const response = await deleteAgentSession(sessionIdToDelete, agentId);
      if (!response.success) {
        throw new Error('Delete failed');
      }
      clearWorkbenchSession(sessionIdToDelete);
      updateHistory(prev => prev.filter(s => s.sessionId !== sessionIdToDelete));
      if (activeSessionId === sessionIdToDelete) {
        createNewSession({ force: true, excludeSessionId: sessionIdToDelete });
      }
    } catch {
      toast('删除会话失败，请重试。');
    } finally {
      setDeleting(false);
    }
  }, [activeSessionId, agentId, clearWorkbenchSession, createNewSession, updateHistory]);

  // Initialize agent via Launcher API
  useEffect(() => {
    if (
      !sessionId
      || !settingsLoaded
      || (switchingSessionId && switchingSessionId !== sessionId)
      || isInitializingSessionRef.current === sessionId
      || (isInitialized && initializedSessionRef.current === sessionId)
    ) return;
    isInitializingSessionRef.current = sessionId;
    const initializationToken = transitionGuardRef.current.begin(`initialize:${sessionId}`);

    const initAgent = async (): Promise<void> => {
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
        if (!transitionGuardRef.current.isCurrent(initializationToken)) {
          return;
        }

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
          await bindWindowSession(sessionId, pendingNewSessionRef.current?.previous ?? null, initializationToken);
          if (!transitionGuardRef.current.isCurrent(initializationToken)) {
            return;
          }
        }
        initializedSessionRef.current = sessionId;

        setActiveSessionId(sessionId);
        setRestoredSession(null);
        const now = Date.now();
        updateHistory((history) => history.some((item) => item.sessionId === sessionId)
          ? history
          : [{ sessionId, createdAt: now, updatedAt: now, messageCount: 0 }, ...history]);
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
  }, [sessionId, settingsLoaded, switchingSessionId, isInitialized, initialize, setAgentStatus, agentId, resolvedAgentType, displayName, getEffectiveConfig, bindWindowSession, updateHistory]);

  useEffect(() => {
    if (
      !openingMessage
      || !shouldAutoStartSession({
        isInitialized: runtimeReady,
        isRestoring,
        switchingSessionId,
        hasAutoStarted: hasAutoStartedRef.current,
        messageCount: messages.length,
        isThinking,
      })
    ) {
      return;
    }

    hasAutoStartedRef.current = true;
    const sendOpeningMessage = async (): Promise<void> => {
      try {
        await sendMessageStream(openingMessage);
      } catch (error) {
        console.error('[AgentDialogContent] Failed to send opening message:', error);
      }
    };
    void sendOpeningMessage();
  }, [
    openingMessage,
    runtimeReady,
    isRestoring,
    isThinking,
    messages.length,
    sendMessageStream,
    switchingSessionId,
  ]);

  const handleSendMessage = useCallback(async (...args: Parameters<typeof sendMessageStream>) => {
    const [content, images] = args;
    if (!runtimeReady || sessionBusy || (!content.trim() && !images?.length)) {
      return false;
    }
    setToolExecutions(clearActiveToolExecution);
    try {
      await sendMessageStream(...args);
    } finally {
      setToolExecutions(clearActiveToolExecution);
    }
    return true;
  }, [runtimeReady, sendMessageStream, sessionBusy]);

  const attachments = useChatAttachments(workingDirectory ?? '', sessionId || agentId);

  const [answeredQuestions, setAnsweredQuestions] = useState<Set<number | string>>(new Set());

  const handleQuestionAnswer = useCallback((messageIndex: number | string, selectedLabels: string[]) => {
    if (sessionBusy) {
      return;
    }
    setAnsweredQuestions(prev => new Set([...prev, messageIndex]));
    void handleSendMessage(`已回答上一个问题：${selectedLabels.join('、')}。请基于这个选择继续执行，不要重复提问。`).catch(console.error);
  }, [handleSendMessage, sessionBusy]);

  const wrappedSendMessage = (text: string): Promise<boolean> => attachments.submit(text, (content, images) => {
    const files = attachments.sentFiles;
    return files?.length
      ? handleSendMessage(content, images, { text, files })
      : handleSendMessage(content, images);
  });

  const handleOpenWorkspace = useCallback((): void => {
    dismissDrawer();
    const entryType = resolvedAgentType === 'project' || resolvedAgentType === 'role-agent' ? resolvedAgentType : 'agent';
    const projectId = entryType === 'project' ? agentId : `agent-${agentId}`;
    const windowManager = AppWindowManager.getInstance();
    windowManager.openComponentWindow(
      `workspace-${projectId}`,
      `${displayName} 的工作区`,
      WorkspaceWindow,
      {
        projectId,
        projectName: displayName,
        basePath: entryType === 'project' ? undefined : `data/agents/${agentId}`,
        entryType,
        entryId: agentId,
      },
      {
        position: {
          width: 1200,
          height: 800,
        },
      }
    );
  }, [agentId, dismissDrawer, displayName, resolvedAgentType]);

  const handleToggleHistory = (): void => {
    if (!historyOpen && sessionId) {
      if (workbenchDrawer && workbenchOpen) {
        closeWorkbench(sessionId);
      }
      void loadSessionHistory();
    }
    toggleHistory();
  };

  const handleToggleWorkbench = (): void => {
    if (!hasWorkbench || !sessionId) {
      return;
    }
    if (workbenchOpen) {
      closeWorkbench(sessionId);
      return;
    }
    if (workbenchDrawer) {
      dismissDrawer();
    }
    if (hasViews || replayableEvents.length === 0) {
      openWorkbench(sessionId);
      return;
    }
    // Closed tabs leave action keys in the store. A deliberate replay must be
    // able to recreate their views instead of focusing a missing tab.
    if (workbenchState?.handledActionKeys.length) {
      clearWorkbenchSession(sessionId);
    }
    const policy = createWorkbenchPolicy();
    for (const receipt of replayableEvents) {
      if (receipt.sessionId === sessionId) {
        consumePresentationToolEvent({ host: 'agent', sessionId, event: receipt.event, policy });
      }
    }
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

  const historyLabel = historyOpen ? '收起会话列表' : '展开会话列表';
  const workbenchLabel = workbenchOpen ? '收起工作台' : '展开工作台';

  return (
    <div ref={hostRef} className="flex h-full min-h-0 min-w-0 flex-col text-gray-800 dark:text-gray-200">
      <header className={`native-drag-region relative z-50 flex h-12 shrink-0 items-center whitespace-nowrap border-b border-black/5 bg-white/30 backdrop-blur-acrylic dark:border-white/10 dark:bg-gray-900/30 ${compactHeader ? 'gap-1 px-2' : 'gap-2 px-3'}`}>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            ref={historyTriggerRef}
            onClick={handleToggleHistory}
            aria-label={historyLabel}
            title={historyLabel}
            aria-expanded={historyOpen}
            className={`${headerButton} w-8 ${historyOpen ? 'bg-black/5 dark:bg-white/10' : ''}`}
          >
            <HeaderIcon name="panel-left" />
          </button>
          <button
            type="button"
            onClick={() => createNewSession()}
            disabled={sessionBusy}
            aria-label="新建会话"
            title="新建会话"
            className={`${headerButton} w-8`}
          >
            <HeaderIcon name="new-session" />
          </button>
        </div>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-gray-400/40" />
        <span aria-hidden="true" className="shrink-0 text-xl">{agent?.icon || (resolvedAgentType === 'role-agent' ? '🎭' : '🤖')}</span>
        <h2 className="min-w-0 max-w-56 truncate text-sm font-bold text-gray-900 dark:text-white" title={displayName}>
          {displayName}
        </h2>
        <StatusIndicator status={agent?.status || AgentStatus.RUNNING} isThinking={isThinking} />
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-gray-400/40" />
        <span className="min-w-0 flex-1 truncate text-sm text-gray-600 dark:text-gray-300" title={sessionTitle}>
          {sessionTitle}
        </span>
        {exportEntryType && (
          <EntryExportButton entryType={exportEntryType} entryId={agentId} />
        )}
        {hasWorkbench && (
          <button
            type="button"
            ref={workbenchTriggerRef}
            onClick={handleToggleWorkbench}
            disabled={sessionBusy}
            title={workbenchLabel}
            aria-label={workbenchLabel}
            aria-expanded={workbenchOpen}
            className={`${headerButton} text-sm font-medium ${compactHeader ? 'w-8' : 'gap-1.5 px-2'} ${workbenchOpen ? 'bg-black/5 dark:bg-white/10' : ''}`}
          >
            <HeaderIcon name="panel-right" />
            {!compactHeader && '工作台'}
          </button>
        )}
      </header>

      <div className="relative flex min-h-0 flex-1">
        {historyOpen && narrow && (
          <button
            type="button"
            aria-label="关闭会话列表"
            tabIndex={-1}
            onClick={dismissDrawer}
            className="native-no-drag absolute inset-0 z-30 bg-black/20"
          />
        )}
        {historyOpen && (
          <div
            ref={historyPanelRef}
            tabIndex={narrow ? -1 : undefined}
            data-layout={narrow ? 'drawer' : 'split'}
            className={`native-no-drag min-h-0 w-56 shrink-0 backdrop-blur-acrylic ${narrow
              ? 'absolute inset-y-0 left-0 z-40 bg-white/95 shadow-xl dark:bg-gray-900/95'
              : ''}`}
          >
            <AgentSessionSidebar
              sessions={sessionHistory}
              activeSessionId={activeSessionId}
              switchingSessionId={switchingSessionId}
              loading={isLoadingHistory}
              disabled={sessionBusy}
              error={historyError}
              onRetry={retryHistory}
              onSelect={selectSession}
              onDelete={deleteSession}
              onOpenWorkspace={handleOpenWorkspace}
            />
          </div>
        )}
        <div ref={contentRef} className="relative flex min-w-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <ChatComposerLayout composer={
              <ChatInputBar
                draftKey={sessionId || agentId}
                allowFileOnly
                supportsVision={supportsVision}
                onPasteFiles={attachments.handleUpload}
                onSubmit={wrappedSendMessage}
                lightBg
                disabled={!runtimeReady || isRunning || sessionBusy || taskRuntime.blocksChat}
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
                  onQuestionAnswer={handleQuestionAnswer}
                  answeredQuestions={answeredQuestions}
                  taskContent={taskPanel}
                />
              </div>
            </ChatComposerLayout>
            {settingsLoadFailed && <div className="px-4 py-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20">无法加载当前模型配置，会话未启动。请检查设置服务后重新打开窗口。</div>}
            {uiState.errorMessage && <div className="px-4 py-2 text-sm text-red-500 bg-red-50 dark:bg-red-900/20">{uiState.errorMessage}</div>}
          </div>
          {workbenchOpen && (
            <WorkbenchSidebar
              key={sessionId}
              sessionId={sessionId}
              keepOpenWhenEmpty={keepWorkbenchOpenWhenEmpty}
              triggerRef={workbenchTriggerRef}
              onOpenLegacyWorkspace={handleOpenWorkspace}
            />
          )}
        </div>
      </div>
    </div>
  );
};
