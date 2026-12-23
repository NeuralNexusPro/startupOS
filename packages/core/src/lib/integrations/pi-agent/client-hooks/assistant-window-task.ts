import { requestAssistantWindow, watchAssistantWindowTask } from '../../electron/services/assistant-window';
import type { AgentTaskRuntimeSnapshotV1, ControlAgentTaskRequestV1 } from '../task-runtime/types';
import {
  command, isBusy, taskBlocksChat, type AssistantTaskDraft, type SessionChannel,
} from './assistant-window-state';

/** The bridge can change epoch on restore and reset revision on a new plan. */
function acceptsSnapshot(previous: AgentTaskRuntimeSnapshotV1 | null, snapshot: AgentTaskRuntimeSnapshotV1,
  planningId?: string): boolean {
  const next = snapshot.execution;
  if (snapshot.projection && snapshot.projection.cursor !== next.expectedCursor) return false;
  if (!previous) return true;
  const old = previous.execution;
  if (next.bridgeEpoch !== old.bridgeEpoch) return next.bridgeEpoch > old.bridgeEpoch;
  if (planningId && next.requestId === planningId && old.requestId !== planningId) return true;
  if (old.taskId && next.taskId !== old.taskId) return false;
  if (old.requestId && next.requestId && old.requestId !== next.requestId) return false;
  if (next.expectedRevision !== old.expectedRevision) return next.expectedRevision > old.expectedRevision;
  if (next.expectedCursor !== old.expectedCursor || next.updatedAt < old.updatedAt) return false;
  // Pause/resume can change execution state without mutating the task projection.
  return next.updatedAt !== old.updatedAt || next.status !== old.status;
}

export class AssistantTaskSubscription {
  private watchController?: AbortController;
  private disposed = false;
  private planningId?: string;
  private operation = 0;

  constructor(private readonly channel: SessionChannel) {}

  private receive(snapshot: AgentTaskRuntimeSnapshotV1): void {
    if (this.disposed || snapshot.sessionId !== this.channel.id) return;
    const { task, execution } = this.channel.read();
    if (!acceptsSnapshot(task, snapshot, this.planningId)) return;
    const status = snapshot.execution.status;
    const completed = Boolean(task && task.execution.status !== 'completed' && status === 'completed');
    this.channel.update({ task: snapshot, taskLoading: false, taskError: null }, completed);
    // A task projection alone cannot acknowledge a still-unsaved host execution.
    if (!this.channel.hasTurn() && execution?.kind === 'task' && !execution.saved &&
      execution.taskId === snapshot.execution.taskId && status !== 'planning' && status !== 'running') {
      this.channel.verifyExecution();
    }
  }

  async watch(): Promise<void> {
    if (this.disposed || this.watchController) return;
    const controller = new AbortController();
    this.watchController = controller;
    const { id, owner } = this.channel;
    const previous = this.channel.read().task;
    // IPC can deliver buffered events before the watch promise resolves. Establish
    // the authorized task identity from the receipt before comparing those revisions.
    let early: AgentTaskRuntimeSnapshotV1[] | undefined = [];
    const response = await watchAssistantWindowTask({
      ...command(owner), op: 'task-watch', sessionId: id,
    }, {
      signal: controller.signal,
      onEvent: event => {
        if (controller.signal.aborted) return;
        if (early) early.push(event.snapshot);
        else this.receive(event.snapshot);
      },
      onDisconnect: ({ error }) => {
        if (controller.signal.aborted) return;
        controller.abort();
        this.watchController = undefined;
        this.channel.update({ taskError: error, taskLoading: false });
        void this.refresh();
      },
    });
    if (controller.signal.aborted) return;
    if (response.success === false) {
      controller.abort();
      this.watchController = undefined;
      this.channel.update({ taskLoading: false, taskError: response.error });
      return;
    }
    if (this.channel.read().task === previous) {
      this.receive(response.data);
      if (this.channel.read().taskError) this.channel.update({ taskError: null });
    }
    const pending = early;
    early = undefined;
    for (const snapshot of pending) this.receive(snapshot);
    if (this.channel.read().taskLoading) this.channel.update({ taskLoading: false });
  }

  async refresh(): Promise<boolean> {
    if (this.disposed) return false;
    const previous = this.channel.read().task;
    const result = await requestAssistantWindow({
      ...command(this.channel.owner), op: 'task-get', sessionId: this.channel.id,
    });
    if (this.disposed) return false;
    if (this.channel.read().task === previous) {
      if (result.success === false) this.channel.update({ taskError: result.error });
      else {
        this.receive(result.data);
        if (this.channel.read().taskError) this.channel.update({ taskError: null });
      }
    }
    return result.success;
  }

  async create(draft: AssistantTaskDraft): Promise<boolean> {
    const session = this.channel.read();
    if (isBusy(session) || taskBlocksChat(session) || session.pendingQuestionId) return false;
    const operation = ++this.operation;
    this.planningId = draft.requestId;
    this.channel.update({ taskPending: 'create', taskError: null });
    const result = await requestAssistantWindow({
      ...command(this.channel.owner), op: 'task-create', sessionId: this.channel.id,
      requestId: draft.requestId, title: draft.title?.trim(), objective: draft.objective.trim(),
      context: draft.context?.trim(), acceptanceCriteria: draft.acceptanceCriteria?.map(s => s.trim()).filter(Boolean),
    });
    if (this.disposed || operation !== this.operation) return false;
    if (result.success) {
      this.receive(result.data);
      this.channel.update({ execution: null, error: null });
    }
    if (result.success === false && ['DISCONNECTED', 'INVALID_RESPONSE'].includes(result.error.code)) {
      this.channel.update({ taskError: result.error });
      await this.refresh();
      if (this.disposed || operation !== this.operation) return false;
      this.channel.update({ taskPending: null });
    } else this.channel.update({ taskPending: null, taskError: result.success === false ? result.error : null });
    this.planningId = undefined;
    return result.success && this.channel.read().task?.execution.status !== 'failed';
  }

  async control(action: ControlAgentTaskRequestV1['action']): Promise<boolean> {
    const { task, taskPending, execution } = this.channel.read();
    const interruptPlan = taskPending === 'create' && task?.execution.status === 'planning' &&
      (action === 'stop' || action === 'cancel');
    if (!task || task.execution.status === 'idle' || (taskPending && !interruptPlan) || this.channel.hasTurn()) return false;
    if (execution && !execution.saved && execution.kind === 'chat') return false;
    this.operation++;
    this.planningId = undefined;
    const { taskId, expectedRevision, expectedCursor, bridgeEpoch } = task.execution;
    this.channel.update({ taskPending: action, taskError: null });
    const result = await requestAssistantWindow({
      ...command(this.channel.owner), op: 'task-control', sessionId: this.channel.id, action,
      taskId, expectedRevision, expectedCursor, bridgeEpoch,
    });
    if (this.disposed) return false;
    if (result.success) this.receive(result.data);
    this.channel.update({ taskPending: null, taskError: result.success === false ? result.error : null });
    if (result.success === false) await this.refresh();
    return result.success;
  }

  dispose(): void {
    this.disposed = true;
    this.watchController?.abort();
  }
}
