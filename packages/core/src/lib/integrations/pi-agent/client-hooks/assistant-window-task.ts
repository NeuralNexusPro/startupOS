import { isElectron } from '../../electron/env';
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

// Web windows in this renderer share the browser's per-origin connection pool.
// Reserve at most one long-lived task connection. Other active tasks take
// short snapshots until that slot becomes available. Chat owns its own SSE.
const WEB_TASK_POLL_MS = 1_000;
let webWatchInUse = false;

export class AssistantTaskSubscription {
  private readonly web = !isElectron();
  private timer?: ReturnType<typeof setTimeout>;
  private refreshing?: Promise<boolean>;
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

  // Web starts watching before a mutation. Its first frame can already contain
  // the *next* revision even when the mutation receipt reached us first.
  private receiveSnapshot(previous: AgentTaskRuntimeSnapshotV1 | null, snapshot: AgentTaskRuntimeSnapshotV1): void {
    const current = this.channel.read().task;
    if (current === previous) {
      this.receive(snapshot);
      if (this.channel.read().taskError) this.channel.update({ taskError: null });
      return;
    }
    if (!this.web || !current) return;
    const next = snapshot.execution;
    const old = current.execution;
    if (next.bridgeEpoch > old.bridgeEpoch || next.expectedRevision > old.expectedRevision ||
      next.updatedAt > old.updatedAt) this.receive(snapshot);
  }

  async watch(): Promise<void> {
    if (this.disposed || this.watchController) return;
    if (!this.web) return this.openWatch();
    if (this.channel.read().taskLoading) await this.refresh();
  }

  private releaseWatch(): void {
    const controller = this.watchController;
    if (!controller) return;
    this.watchController = undefined;
    controller.abort();
    if (this.web) webWatchInUse = false;
  }

  private scheduleSnapshot(): void {
    if (this.timer || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, WEB_TASK_POLL_MS);
  }

  /** Also called for a user reply that can restart an otherwise dormant task. */
  followWebTask(): void {
    if (!this.web || this.disposed) return;
    const { task, taskPending, taskError, execution } = this.channel.read();
    const status = task?.execution.status;
    const active = status === 'planning' || status === 'running' ||
      taskPending === 'create' || taskPending === 'resume' || taskPending === 'retry' ||
      (execution?.kind === 'task' && !execution.saved &&
        (this.channel.hasTurn() || execution.state === 'scheduled' || execution.state === 'running'));
    const uncertain = taskError && ['DISCONNECTED', 'INVALID_RESPONSE', 'STOP_TIMEOUT'].includes(taskError.code);
    if (!active) {
      this.releaseWatch();
      if (!uncertain) {
        clearTimeout(this.timer);
        this.timer = undefined;
        return;
      }
    }
    if (this.watchController || this.timer) return;
    if (uncertain || webWatchInUse) this.scheduleSnapshot();
    else void this.openWatch();
  }

  finishWebReply(): void {
    if (this.web && !this.disposed) void this.refresh();
  }

  private async openWatch(): Promise<void> {
    if (this.web) webWatchInUse = true;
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
        else {
          this.receive(event.snapshot);
          this.followWebTask();
        }
      },
      onDisconnect: ({ error }) => {
        if (controller.signal.aborted) return;
        this.releaseWatch();
        this.channel.update({ taskError: error, taskLoading: false });
        // Check immediately but delay reopening, even on repeated clean EOFs.
        if (this.web) this.scheduleSnapshot();
        void this.refresh();
      },
    });
    if (controller.signal.aborted) return;
    if (response.success === false) {
      this.releaseWatch();
      this.channel.update({ taskLoading: false, taskError: response.error });
      if (this.web) this.scheduleSnapshot();
      return;
    }
    this.receiveSnapshot(previous, response.data);
    const pending = early;
    early = undefined;
    for (const snapshot of pending) this.receive(snapshot);
    if (this.channel.read().taskLoading) this.channel.update({ taskLoading: false });
    this.followWebTask();
  }

  refresh(): Promise<boolean> {
    if (!this.web) return this.readSnapshot();
    return this.refreshing ??= this.readSnapshot().finally(() => {
      this.refreshing = undefined;
      this.followWebTask();
    });
  }

  private async readSnapshot(): Promise<boolean> {
    if (this.disposed) return false;
    const previous = this.channel.read().task;
    const result = await requestAssistantWindow({
      ...command(this.channel.owner), op: 'task-get', sessionId: this.channel.id,
    });
    if (this.disposed) return false;
    if (result.success) this.receiveSnapshot(previous, result.data);
    else if (result.success === false && this.channel.read().task === previous) this.channel.update({ taskError: result.error });
    if (this.web && this.channel.read().taskLoading) this.channel.update({ taskLoading: false });
    return result.success;
  }

  async create(draft: AssistantTaskDraft): Promise<boolean> {
    const session = this.channel.read();
    if (isBusy(session) || taskBlocksChat(session) || session.pendingQuestionId) return false;
    const operation = ++this.operation;
    this.planningId = draft.requestId;
    this.channel.update({ taskPending: 'create', taskError: null });
    this.followWebTask();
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
    this.followWebTask();
    return result.success && this.channel.read().task?.execution.status !== 'failed';
  }

  async control(action: ControlAgentTaskRequestV1['action']): Promise<boolean> {
    const { task, taskPending, execution } = this.channel.read();
    const interruptPlan = (taskPending === 'create' || (this.web && taskPending === 'retry')) &&
      task?.execution.status === 'planning' &&
      (action === 'stop' || action === 'cancel');
    if (!task || task.execution.status === 'idle' || (taskPending && !interruptPlan) || this.channel.hasTurn()) return false;
    if (execution && !execution.saved && execution.kind === 'chat') return false;
    const operation = ++this.operation;
    const { taskId, expectedRevision, expectedCursor, bridgeEpoch } = task.execution;
    const base = command(this.channel.owner);
    // Retrying a failed draft starts a new plan with the control request ID.
    this.planningId = this.web && action === 'retry' && !task.projection ? base.requestId : undefined;
    this.channel.update({ taskPending: action, taskError: null });
    this.followWebTask();
    const result = await requestAssistantWindow({
      ...base, op: 'task-control', sessionId: this.channel.id, action,
      taskId, expectedRevision, expectedCursor, bridgeEpoch,
    });
    if (this.disposed || operation !== this.operation) return false;
    if (result.success) this.receive(result.data);
    this.channel.update({ taskPending: null, taskError: result.success === false ? result.error : null });
    if (result.success === false) await this.refresh();
    if (this.disposed || operation !== this.operation) return false;
    this.planningId = undefined;
    this.followWebTask();
    return result.success;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.releaseWatch();
  }
}
