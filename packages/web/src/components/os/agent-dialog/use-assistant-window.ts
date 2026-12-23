import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { normalizeRuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/client';
import {
  SessionManager,
  assistantTaskBlocksChat,
  createAssistantWindowState,
  isAssistantSessionBusy,
  type AssistantCreateOptions,
  type AssistantSession,
  type AssistantWindowState,
} from '@originos/core/lib/integrations/pi-agent/hooks';
import { AgentStatus } from '@originos/core/types';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

import {
  consumePresentationToolEvent,
  createConversationWorkbenchPolicy,
  type PresentationToolEndEvent,
} from '@/services/conversation-workbench';
import { useAgentRegistryStore } from '@/store/agentRegistry';
import { useAppWindowStore } from '@/store/appWindowStore';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';
import { useSettingsStore } from '@/store/settingsStore';

import { AppWindowIdContext } from '../window/AppWindowContext';

import type { AgentDialogPresentation } from './agent-dialog-presentation';
import type { AgentTaskRuntimeViewState } from './use-agent-task-runtime';
import type { ChatImageReference } from '@originos/core/types/chat-image';

function createWindow(agentId: string) {
  const store = createStore<AssistantWindowState>(createAssistantWindowState);
  const scope = { entryType: 'agent' as const, entryId: agentId, projectId: agentId };
  return { store, manager: new SessionManager({ scope, store }) };
}

export type AssistantWindow = ReturnType<typeof createWindow>;

function useAssistantEvents(
  { store, manager }: AssistantWindow,
  agentId: string,
  mode?: AgentDialogPresentation['workbench']
): void {
  const pending = useRef(new Map<string, PresentationToolEndEvent[]>());
  useLayoutEffect(() => {
    const policy = createConversationWorkbenchPolicy({
      currentOrigin: window.location.origin,
      workspace: { entryType: 'agent', entryId: agentId },
    });
    const present = (id: string, event: PresentationToolEndEvent): void => {
      consumePresentationToolEvent({ host: 'agent', sessionId: id, event, policy });
    };
    if (mode !== undefined) {
      if (mode !== 'off') {
        pending.current.forEach((events, id) => events.forEach((event) => present(id, event)));
      }
      pending.current.clear();
    }
    return manager.subscribeEvents((id, event) => {
      if (event.type === 'agent_end') {
        void manager.list();
      }
      if (event.type !== 'tool_execution_end' || mode === 'off') {
        return;
      }
      if (mode === undefined) {
        const queue = pending.current.get(id) ?? [];
        queue.push(event);
        pending.current.set(id, queue);
      } else {
        present(id, event);
      }
    });
  }, [agentId, manager, mode]);

  useEffect(
    () =>
      store.subscribe((state, previous) => {
        if (state.sessions.size >= previous.sessions.size) {
          return;
        }
        for (const id of previous.sessions.keys()) {
          if (!state.sessions.has(id)) {
            pending.current.delete(id);
            useConversationWorkbenchStore.getState().clearSession(id);
          }
        }
      }),
    [store]
  );
}

function taskView(manager: SessionManager, session?: AssistantSession): AgentTaskRuntimeViewState {
  const snapshot = session?.task ?? null;
  const status = snapshot?.execution.status;
  const id = session?.sessionId ?? '';
  return {
    snapshot,
    error: session?.taskError?.message ?? snapshot?.execution.lastError?.message ?? null,
    loading: Boolean(session?.taskLoading),
    pendingAction: session?.taskPending ?? null,
    blocksChat: Boolean(session && assistantTaskBlocksChat(session) && status !== 'waiting_user'),
    hasActiveTask: Boolean(status && !['idle', 'completed', 'cancelled'].includes(status)),
    create: (draft) => manager.createTask(id, draft),
    control: (action) => manager.controlTask(id, action),
    // A host error is cleared by a successful command or refresh, not by editing a draft.
    clearError: () => undefined,
  };
}

export function useAssistantWindow(
  agentId: string,
  displayName: string,
  openingMessage?: string,
  mode?: AgentDialogPresentation['workbench']
) {
  const [runtime] = useState(() => createWindow(agentId));
  const { store, manager } = runtime;
  const windowId = useContext(AppWindowIdContext);
  const foreground = useAppWindowStore((state) => {
    const current = windowId && state.windows[windowId];
    return !current || (current.state !== 'minimized' && current.isFocused);
  });
  const activeSessionId = useStore(store, (state) => state.selectedId);
  const sessionId = activeSessionId ?? '';
  const session = useStore(store, (state) => state.sessions.get(sessionId));
  // Snapshot replayable receipts on entry, not on every streamed token.
  const restoredSession = useMemo(() => manager.state.sessions.get(sessionId), [manager, sessionId]);
  const welcomed = useStore(store, (state) => state.summaries.get(sessionId)?.welcomed);
  const sessionHistory = useStore(store, (state) => state.history);
  const switchingSessionId = useStore(store, (state) => state.switchingId);
  const deleting = useStore(store, (state) => Boolean(state.deletingId));
  const closing = useStore(store, (state) => state.close.phase !== 'open');
  const isLoadingHistory = useStore(store, (state) => state.listing);
  const listError = useStore(store, (state) => state.listError);
  const selectionError = useStore(store, (state) => state.selectionError);
  const operationError = useStore(store, (state) => state.operationError);
  const visible = useStore(store, (state) => state.visible);
  const setAgentStatus = useAgentRegistryStore((state) => state.setAgentStatus);
  const getEffectiveConfig = useSettingsStore((state) => state.getEffectiveConfig);
  const loadSettings = useSettingsStore((state) => state.loadFromServer);
  const [settingsLoadFailed, setSettingsLoadFailed] = useState(false);
  const options = useCallback((): AssistantCreateOptions => {
    const config = normalizeRuntimeLLMConfig(getEffectiveConfig());
    return { projectName: displayName.trim() || agentId, model: config?.model, provider: config?.provider };
  }, [agentId, displayName, getEffectiveConfig]);
  const mounted = useRef(false);
  const starting = useRef(false);
  const opened = useRef(false);

  useAssistantEvents(runtime, agentId, mode);

  const start = useCallback(async (): Promise<void> => {
    if (starting.current || manager.state.selectedId || manager.state.close.phase !== 'open') {
      return;
    }
    starting.current = true;
    try {
      const loaded = await loadSettings();
      if (!mounted.current) {
        return;
      }
      setSettingsLoadFailed(!loaded);
      if (!loaded) {
        return;
      }
      const history = await manager.list();
      if (!mounted.current || !history || manager.state.selectedId) {
        return;
      }
      if (manager.state.switchingId || manager.state.close.phase !== 'open') {
        return;
      }
      const ready = await manager.newSession(options());
      if (!mounted.current) {
        return;
      }
      setAgentStatus(agentId, manager.state.selectedId ? AgentStatus.RUNNING : AgentStatus.ERROR);
      const id = manager.state.selectedId;
      if (
        ready &&
        id &&
        openingMessage &&
        !opened.current &&
        !manager.state.sessions.get(id)?.messages.length
      ) {
        opened.current = true;
        await manager.send(id, openingMessage);
      }
    } catch {
      if (mounted.current) {
        setSettingsLoadFailed(true);
      }
    } finally {
      starting.current = false;
    }
  }, [agentId, loadSettings, manager, openingMessage, options, setAgentStatus]);

  useEffect(() => {
    mounted.current = true;
    void start();
    return () => {
      mounted.current = false;
      // React StrictMode immediately mounts the same window again. Only a real
      // unmount may abort the remaining subscriptions and release local views.
      queueMicrotask(() => {
        if (mounted.current) {
          return;
        }
        manager.state.sessions.forEach((_, id) => useConversationWorkbenchStore.getState().clearSession(id));
        manager.dispose();
      });
    };
  }, [manager, start]);

  // A close request can interrupt bootstrap before the first binding exists.
  const wasClosing = useRef(false);
  useEffect(() => {
    if (wasClosing.current && !closing) {
      if (!manager.state.selectedId) {
        void start();
      } else {
        void manager.list();
      }
    }
    wasClosing.current = closing;
  }, [closing, manager, start]);

  const loadSessionHistory = useCallback(() => manager.list(), [manager]);
  const retryHistory = useCallback(() => {
    if (manager.state.selectedId) {
      void manager.list();
    } else {
      void start();
    }
  }, [manager, start]);
  const selectSession = useCallback(
    (id: string) => {
      const { selectedId, switchingId } = manager.state;
      if (switchingId === id || (!switchingId && selectedId === id)) {
        return;
      }
      void manager.select(id);
    },
    [manager]
  );
  const createNewSession = useCallback(() => manager.newSession(options()), [manager, options]);
  const deleteSession = useCallback(
    async (id: string) => {
      if (!(await manager.deleteSession(id))) {
        return;
      }
      useConversationWorkbenchStore.getState().clearSession(id);
      if (!manager.state.selectedId) {
        await createNewSession();
      }
    },
    [createNewSession, manager]
  );

  const execution = session?.execution;
  const running = Boolean(execution && !execution.saved);
  const taskRuntime = taskView(manager, session);
  const sessionBusy = !session || Boolean(switchingSessionId) || closing || deleting;
  const handleSendMessage = (content: string, images?: ChatImageReference[]): Promise<boolean> => {
    if (session?.task?.execution.status === 'waiting_user') {
      return manager.replyToTask(sessionId, content, images);
    }
    return manager.send(sessionId, content, images);
  };
  const answer = (key: number | string, content: string): Promise<boolean> => {
    if (typeof key === 'string' && key.startsWith('tool-question-')) {
      return manager.answer(sessionId, key.slice('tool-question-'.length), content);
    }
    return handleSendMessage(content);
  };
  const status = execution?.state;
  const canStop = running && !sessionBusy && status !== 'stopping' && status !== 'saving';
  const notice = selectionError?.message ?? operationError?.message ?? session?.error?.message;
  return {
    runtime,
    session,
    restoredSession,
    foreground,
    visible,
    welcomed,
    activeSessionId,
    sessionHistory,
    switchingSessionId,
    isLoadingHistory,
    historyError: listError?.message,
    settingsLoadFailed,
    retryHistory,
    loadSessionHistory,
    selectSession,
    createNewSession,
    deleteSession,
    sessionBusy,
    navigationLocked: deleting || closing,
    taskRuntime,
    taskRuntimeSupported: true,
    handleSendMessage,
    answer,
    runtimeReady: Boolean(session),
    modelCapability: session?.modelCapability,
    workingDirectory: session?.workingDirectory,
    isRunning: !session || isAssistantSessionBusy(session) || Boolean(session.pendingQuestionId),
    isThinking: running,
    abort:
      canStop && execution
        ? () => {
            void manager.stop(sessionId, execution);
          }
        : undefined,
    agentMessages: session?.messages,
    toolExecutions: session?.tools ?? [],
    errorMessage: notice ?? (session ? undefined : listError?.message),
  };
}
