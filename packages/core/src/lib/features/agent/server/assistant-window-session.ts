import { isDeepStrictEqual } from 'node:util';
import type { AgentSession } from '../../../../types/agent';
import type {
  AssistantExecutionV1, AssistantStreamEventV1, AssistantTaskEventV1, AssistantTurnV1,
  AssistantWindowErrorCode, AssistantWindowRequestV1, AssistantWindowScopeV1, AssistantWindowSessionV1,
} from '../../../integrations/pi-agent/assistant-window';
import type { AssistantRuntimeReservation } from '../../../integrations/pi-agent/agent-manager';
import type { OriginOSAgent } from '../../../integrations/pi-agent/core/agent';
import {
  createIdleAgentTaskExecutionState, type AgentTaskRuntimeCoordinator, type AgentTaskRuntimeSnapshotV1,
} from '../../../integrations/pi-agent/task-runtime';
import { agentManager } from '../runtime';
import { agentSessionService } from '../session-service';
import { processStopFailed } from './assistant-window-stream';
import type { AssistantWindowTurn } from './assistant-window-turn';

export interface AssistantWindowOptions {
  /** Inject the public features/services/launcher launch function. Only create needs it. */
  launch?(input: { entryType: 'agent'; entryId: string; sessionId: string; isWindowBound: true }):
    Promise<{ success: boolean; sessionId: string; entryId?: string; projectId?: string; entryType?: string }>;
  onEvent?(event: AssistantStreamEventV1): void;
  onTask?(event: AssistantTaskEventV1): void;
  /** Abort on SSE cancellation or request disconnect. A task watch never owns a turn. */
  signal?: AbortSignal;
  onEnd?(): void;
  /** Only needed for an interactive tool that actually suspends inside execute(). */
  answer?(turn: AssistantTurnV1, toolCallId: string, content: string): boolean;
  timeoutMs?: number;
}

export class WindowError extends Error {
  constructor(readonly code: AssistantWindowErrorCode) { super(code); }
}

export function requireWindow(condition: unknown, code: AssistantWindowErrorCode): asserts condition {
  if (!condition) throw new WindowError(code);
}

export function safeEnd(options: AssistantWindowOptions): void {
  try { options.onEnd?.(); } catch { /* The transport may already be closed. */ }
}

export function taskDisplay(snapshot: AgentTaskRuntimeSnapshotV1): AgentTaskRuntimeSnapshotV1 {
  const { execution, projection, sessionId } = snapshot;
  const { schemaVersion, mode, status, requestId, taskId, bridgeEpoch, expectedRevision, expectedCursor,
    continuationCount, noProgressCount, updatedAt, lastError } = execution;
  // Exclude the task draft, branch entries, mutation receipts and raw provider errors.
  return {
    version: 1, sessionId, projection,
    execution: {
      schemaVersion, mode, status, requestId, taskId, bridgeEpoch, expectedRevision, expectedCursor,
      continuationCount, noProgressCount, updatedAt, projection,
      ...(lastError ? { lastError: { code: 'TASK_EXECUTION_FAILED', message: '任务执行中断', retryable: lastError.retryable } } : {}),
    },
  };
}

export class AssistantWindowSession {
  bound = false;
  releasing = false;
  active?: AssistantWindowTurn;
  latest?: AssistantExecutionV1;
  question?: string;
  task?: AgentTaskRuntimeCoordinator;
  taskWriteFailed = false;
  pendingDisplay?: AssistantWindowSessionV1;
  readonly watchers = new Set<() => void>();
  readonly historyIds = new Set<string>();
  readonly streamIds = new Set<string>();
  readonly records = new Map<string, { fingerprint: string; execution: AssistantExecutionV1 }>();
  private nativeWatch?: () => void;
  private listeners = new Set<(snapshot: AgentTaskRuntimeSnapshotV1) => void>();
  private readonly idle = createIdleAgentTaskExecutionState();
  private preparation?: Promise<void>;
  title: string;

  constructor(
    readonly windowId: string,
    readonly scope: AssistantWindowScopeV1,
    readonly id: string,
    readonly agent: OriginOSAgent,
    initial: AgentSession,
    private readonly reservation: AssistantRuntimeReservation,
  ) {
    this.title = initial.summary?.trim().slice(0, 64) || initial.projectContext.projectName || scope.entryId;
    if (initial.taskRuntime?.execution.requestId) this.historyIds.add(initial.taskRuntime.execution.requestId);
    const stopped = new Set(initial.messages.filter(message => message.metadata?.['assistantTurnState'] === 'stopped')
      .map(message => message.metadata?.['assistantRequestId']));
    for (const message of initial.messages) {
      const request = message.metadata?.['assistantRequestId'];
      const stream = message.metadata?.['assistantStreamId'];
      if (typeof request === 'string') this.historyIds.add(request);
      if (typeof stream === 'string') this.streamIds.add(stream);
      if (message.role === 'user' || message.metadata?.['assistantTurnState'] === 'stopped') this.question = undefined;
      if (message.role === 'toolResult' && message.toolName === 'ask_user_question'
        && message.metadata?.['presentationReceipt'] && !message.isError && !stopped.has(request)) this.question = message.toolCallId;
    }
    // Pi can turn a rejected tool promise into a regular tool result. Observe the
    // original rejection, and retain every bound call through its managed drain.
    agent.setTools(agent.getTools().map(tool => ({
      ...tool,
      execute: (...args: Parameters<typeof tool.execute>) => {
        const turn = this.active;
        if (!turn || turn.terminal) return Promise.reject(new Error('STALE_EXECUTION'));
        const signal = turn.controller.signal;
        args[2] = args[2] ? AbortSignal.any([signal, args[2]]) : signal;
        const result = tool.execute(...args);
        turn.pending.add(result);
        void result.then(() => turn.pending.delete(result), (error: unknown) => {
          if (processStopFailed(error)) turn.stream.stopFailed = true;
          turn.pending.delete(result);
        });
        return result;
      },
    })));
  }

  /** A retry can reuse a pending or successful hook until the next admitted turn. */
  invalidatePreparation(): void {
    this.preparation = undefined;
  }

  canRelease(): boolean {
    return !this.active && !this.taskWriteFailed && agentManager.getAgent(this.id) === this.agent && !this.agent.isBusy();
  }

  prepareRelease(): Promise<void> {
    if (this.preparation) return this.preparation;
    // This promise can outlive a timeout and cancellation. It must never release a binding.
    const preparation = Promise.resolve().then(async () => {
      await this.agent.waitForIdle();
      requireWindow(this.preparation === preparation && this.canRelease(), 'RELEASE_FAILED');
      requireWindow(await agentManager.prepareAssistantRelease(this.id, this.agent), 'RELEASE_FAILED');
    }).catch(() => {
      if (this.preparation === preparation) this.preparation = undefined;
      throw new WindowError('RELEASE_FAILED');
    });
    this.preparation = preparation;
    return preparation;
  }

  assertSaved(session: AgentSession | null): asserts session is AgentSession {
    requireWindow(session?.sessionId === this.id && session.projectContext.projectId === this.scope.projectId
      && (!session.projectContext.entryId || session.projectContext.entryId === this.scope.entryId)
      && (!session.projectContext.entryType || session.projectContext.entryType === 'agent'), 'SAVE_FAILED');
    if (session.summary?.trim()) this.title = session.summary.trim().slice(0, 64);
  }

  async initializeTask(session: AgentSession): Promise<void> {
    this.task = await agentManager.getOrCreateTaskRuntime(session, {
      persist: async taskRuntime => {
        try {
          const saved = await agentSessionService.updateSession(this.id, { taskRuntime }, this.scope.projectId);
          this.assertSaved(saved);
          // JSON omits undefined properties. Compare the committed wire representation.
          requireWindow(isDeepStrictEqual(JSON.parse(JSON.stringify(saved.taskRuntime)),
            JSON.parse(JSON.stringify(taskRuntime))), 'SAVE_FAILED');
          this.taskWriteFailed = false;
        } catch {
          this.taskWriteFailed = true;
          throw new WindowError('SAVE_FAILED');
        }
      },
      onState: snapshot => {
        if (this.releasing || snapshot.sessionId !== this.id) return;
        this.active?.taskProgress(snapshot);
        for (const listener of this.listeners) listener(taskDisplay(snapshot));
      },
    }, this.reservation);
    // Reopening a history never restarts an interrupted task.
    const status = this.task.getSnapshot().execution.status;
    if (status === 'running' || status === 'planning') {
      this.task.interruptWindowExecution();
      await this.task.finishWindowStop();
    }
  }

  snapshot(): AgentTaskRuntimeSnapshotV1 {
    return this.task ? taskDisplay(this.task.getSnapshot()) : { version: 1, sessionId: this.id, execution: { ...this.idle } };
  }

  watch(options: AssistantWindowOptions): void {
    if (!options.onTask) return;
    const send = (snapshot: AgentTaskRuntimeSnapshotV1) => {
      try {
        options.onTask?.({ version: 1, type: 'agent_task_runtime_state', windowId: this.windowId, sessionId: this.id, snapshot });
      } catch { dispose(); }
    };
    const dispose = () => {
      if (!this.listeners.delete(send)) return;
      this.watchers.delete(dispose);
      options.signal?.removeEventListener('abort', dispose);
      safeEnd(options);
    };
    if (!options.signal) {
      this.nativeWatch?.();
      this.nativeWatch = dispose;
    }
    this.listeners.add(send);
    this.watchers.add(dispose);
    options.signal?.addEventListener('abort', dispose, { once: true });
    if (options.signal?.aborted) dispose();
  }

  checkTask(request: AssistantWindowRequestV1<'send' | 'task-create' | 'task-control'>): void {
    const state = this.snapshot().execution;
    if (request.op === 'task-control') {
      requireWindow(this.task && request.taskId === state.taskId
        && request.expectedRevision === state.expectedRevision && request.expectedCursor === state.expectedCursor
        && request.bridgeEpoch === state.bridgeEpoch, 'TASK_CONFLICT');
      const allowed = { stop: ['running', 'planning'], cancel: ['running', 'paused', 'waiting_user', 'failed', 'planning'],
        retry: ['failed'], resume: ['paused', 'waiting_user'] };
      requireWindow(allowed[request.action].includes(state.status), 'TASK_CONFLICT');
      return;
    }
    const reply = request.op === 'send' ? request.replyTo : undefined;
    if (reply && 'taskId' in reply) {
      requireWindow(state.status === 'waiting_user' && state.taskId === reply.taskId
        && state.expectedRevision === reply.expectedRevision && state.bridgeEpoch === reply.bridgeEpoch
        && state.projection?.blockers.some(blocker => !blocker.resolved), 'TASK_CONFLICT');
      return;
    }
    requireWindow(state.mode === 'chat' && ['idle', 'completed', 'cancelled'].includes(state.status), 'TASK_CONFLICT');
    const target = reply && 'toolCallId' in reply ? reply.toolCallId : undefined;
    requireWindow(this.question === target, 'STALE_EXECUTION');
  }
}
