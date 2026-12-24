import type { SessionListItem } from '../../../../types/agent';
import type { ChatImageReference } from '../../../../types/chat-image';
import { isElectron } from '../../electron/env';
import { detachAssistantWindowDocument, requestAssistantWindow } from '../../electron/services/assistant-window';
import { assistantTurnRef } from '../assistant-window';
import type {
  AssistantClosePreviewV1, AssistantTurnV1, AssistantWindowIdentityV1, AssistantWindowRequestV1,
  AssistantWindowScopeV1, AssistantWindowSessionV1,
} from '../assistant-window';
import type { ControlAgentTaskRequestV1 } from '../task-runtime/types';
import { AssistantWindowClose } from './assistant-window-close';
import {
  command, createAssistantWindowState, failure, hydrate, isBusy, requestId, sessionPatch, taskBlocksChat, validDisplay,
  type AssistantCreateOptions, type AssistantSession, type AssistantSessionEvent, type AssistantTaskDraft,
  type AssistantWindowState, type AssistantWindowStore, type SessionChannel,
} from './assistant-window-state';
import { AssistantTaskSubscription } from './assistant-window-task';
import { AssistantTurn, sameTurn } from './assistant-window-turn';
import type { ClientMessageDisplay } from './types';

export interface SessionManagerOptions {
  scope: AssistantWindowScopeV1;
  store: AssistantWindowStore;
  idleTimeoutMs?: number;
  maxIdleSessions?: number;
}

interface Controller {
  channel: SessionChannel;
  tasks: AssistantTaskSubscription;
  turn?: AssistantTurn;
  lastUsed: number;
}

type EventListener = (sessionId: string, event: AssistantSessionEvent) => void;

function hasUnfinishedWork(state: AssistantWindowState): boolean {
  for (const session of state.sessions.values()) {
    // Loading an idle history's task snapshot alone should not prompt on navigation.
    if (session.execution && !session.execution.saved) return true;
    if (!session.taskLoading && isBusy(session)) return true;
  }
  return false;
}

/** Only pagehide commits a navigation. A beforeunload prompt may be cancelled. */
function observeDocument(page: Window, store: AssistantWindowStore, dispose: () => void): () => void {
  if (typeof page.addEventListener !== 'function' || typeof page.removeEventListener !== 'function') return () => {};
  const hide = (event: PageTransitionEvent) => {
    if (!event.persisted) dispose();
  };
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  page.addEventListener('pagehide', hide);
  // Avoid keeping a beforeunload handler on idle documents eligible for BFCache.
  let warning = false;
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.sessions === previous.sessions) return;
    const busy = hasUnfinishedWork(state);
    if (busy === warning) return;
    warning = busy;
    if (warning) page.addEventListener('beforeunload', warn);
    else page.removeEventListener('beforeunload', warn);
  });
  return () => {
    unsubscribe();
    page.removeEventListener('pagehide', hide);
    if (warning) page.removeEventListener('beforeunload', warn);
  };
}

/**
 * One instance per ordinary assistant window. The injected store is the sole
 * display state. Controllers only own subscriptions, leases and pending work.
 */
export class SessionManager {
  private readonly store: AssistantWindowStore;
  private readonly controllers = new Map<string, Controller>();
  private readonly selections = new Map<string, Promise<boolean>>();
  private readonly releases = new Map<string, Promise<boolean>>();
  private readonly unused = new Set<string>();
  private selectionUnconfirmed = false;
  private readonly listeners = new Set<EventListener>();
  private readonly subscriptions = new Set<() => void>();
  private readonly close: AssistantWindowClose;
  private owner?: AssistantWindowIdentityV1;
  private unwatchDocument?: () => void;
  private issuing?: Promise<AssistantWindowIdentityV1 | null>;
  private sweep?: ReturnType<typeof setInterval>;
  private listSeq = 0;
  private disposed = false;

  constructor(private readonly options: SessionManagerOptions) {
    this.store = options.store;
    this.close = new AssistantWindowClose(
      this.store, () => this.authorize(), preview => this.verifyPreview(preview),
      receipt => this.reconcileClose(receipt), () => this.detachAll(),
    );
  }

  private reconcileClose(receipt: NonNullable<AssistantWindowState['close']['incomplete']>): void {
    for (const item of receipt.results) {
      const controller = this.controllers.get(item.sessionId);
      if (!controller || item.state === 'release_failed') continue;
      const execution = controller.channel.read().execution;
      if (execution && !execution.saved && sameTurn(item, execution)) {
        if (controller.turn && (item.state === 'completed' || item.state === 'stopped' || item.state === 'save_failed')) {
          controller.turn.closeResult(item, item.state);
        } else void this.queryStatus(item.sessionId);
      }
      if (controller.channel.read().task?.execution.taskId) void controller.tasks.refresh();
    }
  }

  /** A request in transit may not yet have reached the host when preflight runs. */
  private async verifyPreview(preview: AssistantClosePreviewV1): Promise<boolean> {
    const missing = () => [...this.state.sessions.values()].filter(session => {
      const execution = session.execution;
      if (execution && !execution.saved) return !preview.executions.some(turn => sameTurn(turn, execution));
      const status = session.task?.execution.status;
      return (session.taskPending || status === 'running' || status === 'planning') &&
        !preview.executions.some(turn => turn.sessionId === session.sessionId);
    });
    await Promise.all(missing().map(session => this.queryStatus(session.sessionId)));
    return missing().length === 0;
  }

  get state(): AssistantWindowState {
    return this.store.getState();
  }

  private get open(): boolean {
    return !this.disposed && this.state.close.phase === 'open';
  }

  private async authorize(): Promise<AssistantWindowIdentityV1 | null> {
    if (this.disposed || this.state.close.phase === 'closed') return null;
    if (this.owner) return this.owner;
    const page = typeof window !== 'undefined' && !isElectron() ? window : undefined;
    return this.issuing ??= requestAssistantWindow({
      version: 1, op: 'issue', requestId: requestId(), scope: this.options.scope,
    }).then(result => {
      if (this.disposed) {
        if (page && result.success) detachAssistantWindowDocument(result.data);
        return null;
      }
      if (result.success === false) {
        this.store.setState({ operationError: result.error });
        return null;
      }
      this.owner = result.data;
      if (page) this.unwatchDocument = observeDocument(page, this.store, () => this.dispose());
      this.store.setState({ operationError: null });
      return this.owner;
    }).finally(() => { this.issuing = undefined; });
  }

  subscribeSession(id: string, listener: (session: AssistantSession | undefined) => void): () => void {
    if (this.disposed) return () => undefined;
    const release = this.store.subscribe((state, previous) => {
      const session = state.sessions.get(id);
      if (session !== previous.sessions.get(id)) {
        listener(session);
        if (!session && this.subscriptions.delete(release)) release();
      }
    });
    this.subscriptions.add(release);
    return () => { if (this.subscriptions.delete(release)) release(); };
  }

  /** Includes background events. Route only by the supplied id, never by the current selection. */
  subscribeEvents(listener: EventListener): () => void {
    if (!this.disposed) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async list(): Promise<SessionListItem[] | null> {
    if (!this.open) return null;
    const seq = ++this.listSeq;
    this.store.setState({ listing: true, listError: null });
    const owner = await this.authorize();
    if (this.disposed || seq !== this.listSeq) return null;
    if (!owner) {
      this.store.setState({ listing: false, listError: this.state.operationError });
      return null;
    }
    const result = await requestAssistantWindow({ ...command(owner), op: 'list' });
    if (this.disposed || seq !== this.listSeq) return null;
    if (result.success === false) {
      this.store.setState({ listing: false, listError: result.error });
      return null;
    }
    const history = result.data.sessions;
    const listed = new Set(history.map(item => item.sessionId));
    const missing = this.state.history.filter(item => !listed.has(item.sessionId) && this.controllers.has(item.sessionId));
    this.store.setState({ listing: false, history: [...missing, ...history] });
    return this.state.history;
  }

  canReuse(id: string): boolean {
    if (!this.open || this.state.deletingId === id || this.releases.has(id)) return false;
    const summary = this.state.summaries.get(id);
    const item = this.state.history.find(row => row.sessionId === id);
    return Boolean(item && (item.userMessageCount ?? item.messageCount) === 0 && (!summary || summary.canReuse));
  }

  /** Call list() first on window open. Only the current or most recent empty session is reusable. */
  newSession(options: AssistantCreateOptions): Promise<boolean> {
    const { selectedId, history } = this.state;
    const latest = selectedId && this.canReuse(selectedId) ? selectedId : history[0]?.sessionId;
    if (latest && this.canReuse(latest)) return this.select(latest);
    return this.create('agent-' + this.options.scope.entryId + '-' + requestId(), options);
  }

  create(id: string, options: AssistantCreateOptions): Promise<boolean> {
    if (this.controllers.has(id) || this.state.history.some(item => item.sessionId === id)) return Promise.resolve(false);
    return this.switchTo(id, options);
  }

  select(id: string): Promise<boolean> {
    return this.switchTo(id);
  }

  private switchTo(id: string, options?: AssistantCreateOptions): Promise<boolean> {
    if (!this.open || this.state.deletingId || !id) return Promise.resolve(false);
    const seq = this.state.selectionSeq + 1;
    this.store.setState({ switchingId: id, selectionSeq: seq, selectionError: null });
    // Serialize work for the same binding only. A slow A never queues B behind it.
    const prior = this.selections.get(id) ?? this.releases.get(id);
    const pending = this.activate(id, seq, prior, options).finally(() => {
      if (this.selections.get(id) === pending) this.selections.delete(id);
    });
    this.selections.set(id, pending);
    return pending;
  }

  // A superseded select can already have committed on the host. Fence it
  // with a newer sequence before enabling input on the preserved foreground.
  private async repairSelection(error: AssistantWindowState['selectionError']): Promise<void> {
    const { selectedId, selectionSeq } = this.state;
    if (!this.selectionUnconfirmed || !this.open || !selectedId || !this.owner) {
      this.store.setState({ selectionError: error, switchingId: null });
      return;
    }
    const seq = selectionSeq + 1;
    this.store.setState({ selectionSeq: seq, switchingId: selectedId });
    const result = await requestAssistantWindow({
      ...command(this.owner), op: 'select', sessionId: selectedId, selectionSeq: seq,
    });
    if (this.disposed || this.state.selectionSeq !== seq || this.state.close.phase === 'closed') return;
    this.selectionUnconfirmed = !result.success;
    this.store.setState({ switchingId: null, selectionError: result.success === false ? result.error : error });
  }

  private async activate(id: string, seq: number, prior?: Promise<boolean>, options?: AssistantCreateOptions): Promise<boolean> {
    const current = () => !this.disposed && this.state.close.phase !== 'closed' && this.state.selectionSeq === seq;
    const fail = async (error: AssistantWindowState['selectionError']) => {
      if (current()) await this.repairSelection(error);
      return false;
    };
    if (prior) await prior;
    const owner = await this.authorize();
    if (!current()) return false;
    if (!owner || !this.open) return fail(this.state.operationError ?? failure('WINDOW_CLOSING'));
    const existing = this.controllers.get(id);
    let snapshot: AssistantWindowSessionV1 | undefined;
    let releasable = false;
    const abandon = async (error: AssistantWindowState['selectionError']) => {
      if (releasable) await this.releaseUnused(owner, id);
      return fail(error);
    };
    if (!existing) {
      if (this.unused.has(id)) {
        if (!await this.releaseUnused(owner, id)) return fail(failure('RELEASE_FAILED'));
        if (!current() || !this.open) return fail(failure('WINDOW_CLOSING'));
      }
      const base = { ...command(owner), sessionId: id };
      const load = await requestAssistantWindow(options
        ? { ...options, ...base, op: 'create' }
        : { ...base, op: 'restore' });
      if (load.success === false) return fail(load.error);
      // Successful load already reserved and pinned the runtime, before bind.
      releasable = true;
      if (!current() || !this.open) return abandon(failure('WINDOW_CLOSING'));
      if (!validDisplay(load.data)) return abandon(failure('CORRUPT_SESSION'));
      snapshot = load.data;
      const binding = await requestAssistantWindow({ ...command(owner), sessionId: id, op: 'bind' });
      if (binding.success === false) return abandon(binding.error);
      releasable = !binding.data.execution || binding.data.execution.saved;
      if (!current() || !this.open) return abandon(failure('WINDOW_CLOSING'));
    }

    this.selectionUnconfirmed = true;
    const result = await requestAssistantWindow({ ...command(owner), op: 'select', sessionId: id, selectionSeq: seq });
    if (!current() || result.success === false) {
      if (result.success && result.data.execution && !result.data.execution.saved) releasable = false;
      if (current() && existing && result.success === false && result.error.code === 'NOT_FOUND' &&
          !isBusy(existing.channel.read()) && this.state.selectedId !== id) this.forget(id);
      return abandon(result.success === false ? result.error : null);
    }
    this.selectionUnconfirmed = false;
    const previous = this.controllers.get(this.state.selectedId ?? '');
    if (previous) previous.lastUsed = Date.now();
    if (snapshot) {
      const session = hydrate(snapshot, result.data.execution);
      const controller = this.attach(id, owner);
      const patch = sessionPatch(this.state, session);
      const history = this.state.history;
      const now = Date.now();
      const entry: SessionListItem = {
        sessionId: id, projectId: owner.projectId, projectName: snapshot.projectContext.projectName ?? '',
        status: 'active', createdAt: now, updatedAt: now, messageCount: snapshot.messages.length,
      };
      if (options) this.listSeq++;
      this.store.setState({
        ...patch, selectedId: id, switchingId: null,
        ...(options ? { listing: false } : {}),
        history: history.some(row => row.sessionId === id) ? history : [entry, ...history],
      });
      await controller.tasks.watch();
      if (current()) void this.collectIdle();
    } else {
      // Binding receipts can predate a live delta or even settlement. Never replace the live store.
      this.store.setState({ selectedId: id, switchingId: null });
    }
    return current();
  }

  private releaseUnused(owner: AssistantWindowIdentityV1, id: string): Promise<boolean> {
    const pending = this.releases.get(id);
    if (pending) return pending;
    if (this.controllers.has(id) || this.state.close.phase === 'closed') return Promise.resolve(false);
    // Preflight freezes release too. Confirm owns all reservations, while
    // cancellation hands the outstanding ones back to the normal idle sweep.
    if (!this.open && !this.disposed) {
      this.unused.add(id);
      this.syncSweep();
      return Promise.resolve(false);
    }
    const release = requestAssistantWindow({ ...command(owner), op: 'release', sessionId: id }).then(result => {
      const gone = result.success === true || result.error.code === 'NOT_FOUND' || result.error.code === 'OWNERSHIP_MISMATCH';
      if (!this.disposed && this.state.close.phase !== 'closed') {
        if (gone) this.unused.delete(id);
        else this.unused.add(id);
        this.syncSweep();
      }
      return gone;
    }).finally(() => { this.releases.delete(id); });
    this.releases.set(id, release);
    return release;
  }

  private async releaseDeferred(): Promise<void> {
    const owner = this.owner;
    if (!owner || !this.open) return;
    await Promise.all([...this.unused].filter(id => !this.selections.has(id) && this.state.deletingId !== id)
      .map(id => this.releaseUnused(owner, id)));
  }

  private syncSweep(): void {
    if (!this.controllers.size && !this.unused.size) {
      clearInterval(this.sweep);
      this.sweep = undefined;
    } else this.sweep ??= setInterval(() => { void this.collectIdle(); }, 60_000);
  }

  private attach(id: string, owner: AssistantWindowIdentityV1): Controller {
    const channel: SessionChannel = {
      id, owner,
      read: () => this.state.sessions.get(id)!,
      hasTurn: () => Boolean(controller.turn),
      verifyExecution: () => { void this.queryStatus(id); },
      update: (patch, completed) => {
        if (this.controllers.get(id) !== controller) return;
        controller.lastUsed = Date.now();
        this.store.setState(sessionPatch(this.state, { ...channel.read(), ...patch }, completed));
      },
      emit: event => {
        if (this.controllers.get(id) === controller) this.listeners.forEach(listener => listener(id, event));
      },
    };
    const controller: Controller = { channel, tasks: new AssistantTaskSubscription(channel), lastUsed: Date.now() };
    this.controllers.set(id, controller);
    this.syncSweep();
    return controller;
  }

  /** Visibility affects unread indicators only. Minimize never detaches a stream. */
  setVisible(visible: boolean): void {
    if (!this.disposed && this.state.visible !== visible) this.store.setState({ visible });
  }

  /** Called from the foreground view after it has actually rendered this selection. */
  markDisplayed(id: string, welcomed = false): void {
    if (this.disposed || !this.state.visible || this.state.selectedId !== id || this.state.switchingId) return;
    const summary = this.state.summaries.get(id);
    if (!summary || (!summary.unread && (!welcomed || summary.welcomed))) return;
    this.store.setState({ summaries: new Map(this.state.summaries).set(id, {
      ...summary, unread: false, welcomed: summary.welcomed || welcomed,
    }) });
  }

  private foreground(id: string): Controller | undefined {
    if (!this.open || this.selectionUnconfirmed || this.state.selectedId !== id || this.state.switchingId || this.state.deletingId) return undefined;
    return this.controllers.get(id);
  }

  send(id: string, content: string, images?: ChatImageReference[], display?: ClientMessageDisplay): Promise<boolean> {
    return this.startTurn(id, content, images, undefined, display);
  }

  private startTurn(id: string, content: string, images?: ChatImageReference[],
    replyTo?: AssistantWindowRequestV1<'send'>['replyTo'], display?: ClientMessageDisplay): Promise<boolean> {
    const controller = this.foreground(id);
    if (!controller || controller.turn || (!content.trim() && !images?.length)) return Promise.resolve(false);
    const session = controller.channel.read();
    if (isBusy(session) || (taskBlocksChat(session) && !(replyTo && 'taskId' in replyTo)) ||
      (session.pendingQuestionId && !replyTo)) return Promise.resolve(false);
    const taskReply = replyTo && 'taskId' in replyTo;
    const turn = new AssistantTurn(controller.channel, () => {
      if (controller.turn !== turn) return;
      controller.turn = undefined;
      if (taskReply) controller.tasks.finishWebReply();
    });
    controller.turn = turn;
    const sending = turn.send(content, images, replyTo, display);
    if (taskReply) controller.tasks.followWebTask();
    return sending;
  }

  answer(id: string, toolCallId: string, content: string): Promise<boolean> {
    const controller = this.foreground(id);
    if (!controller || !content.trim()) return Promise.resolve(false);
    if (controller.turn) return controller.turn.answer(toolCallId, content);
    if (controller.channel.read().pendingQuestionId !== toolCallId) return Promise.resolve(false);
    return this.startTurn(id, content, undefined, { toolCallId });
  }

  replyToTask(id: string, content: string, images?: ChatImageReference[], display?: ClientMessageDisplay): Promise<boolean> {
    const task = this.foreground(id)?.channel.read().task?.execution;
    if (task?.status !== 'waiting_user' || !task.taskId) return Promise.resolve(false);
    const { taskId, expectedRevision, bridgeEpoch } = task;
    return this.startTurn(id, content, images, { taskId, expectedRevision, bridgeEpoch }, display);
  }

  stop(id: string, target?: AssistantTurnV1): Promise<boolean> {
    const controller = this.foreground(id);
    if (!controller) return Promise.resolve(false);
    const { execution, task } = controller.channel.read();
    if (target && (!execution || !sameTurn(target, execution))) return Promise.resolve(false);
    if (controller.turn) return controller.turn.stop();
    if (execution && !execution.saved) return this.boundControl(controller, execution, 'stop');
    return task && ['planning', 'running'].includes(task.execution.status)
      ? controller.tasks.control('stop') : Promise.resolve(false);
  }

  queryStatus(id: string): Promise<boolean> {
    const controller = this.controllers.get(id);
    if (!controller || this.disposed) return Promise.resolve(false);
    if (controller.turn) return controller.turn.status();
    const execution = controller.channel.read().execution;
    return execution && !execution.saved ? this.boundControl(controller, execution, 'status') : controller.tasks.refresh();
  }

  // A cold binding can already have a task scheduled between model turns.
  private async boundControl(controller: Controller, target: AssistantTurnV1, op: 'status' | 'stop'): Promise<boolean> {
    const { channel } = controller;
    const result = await requestAssistantWindow({ ...command(channel.owner), op, target: assistantTurnRef(target) });
    if (this.controllers.get(channel.id) !== controller || channel.read().execution !== target) return false;
    if (result.success === false) {
      channel.update({ error: result.error });
      if (op === 'stop') return this.boundControl(controller, target, 'status');
      return false;
    }
    const execution = result.data;
    const error = 'code' in execution && execution.code ? failure(execution.code) : null;
    channel.update({ execution, error }, execution.state === 'completed');
    if (execution.kind === 'task' && execution.saved) await controller.tasks.refresh();
    return execution.state !== 'unknown' && execution.state !== 'save_failed';
  }

  createTask(id: string, draft: AssistantTaskDraft): Promise<boolean> {
    return this.foreground(id)?.tasks.create(draft) ?? Promise.resolve(false);
  }

  controlTask(id: string, action: ControlAgentTaskRequestV1['action']): Promise<boolean> {
    return this.foreground(id)?.tasks.control(action) ?? Promise.resolve(false);
  }

  async refreshTask(id: string): Promise<boolean> {
    const tasks = this.controllers.get(id)?.tasks;
    if (!tasks || !this.open) return false;
    await tasks.watch();
    return tasks.refresh();
  }

  canDelete(id: string): boolean {
    return this.open && !this.state.deletingId && !this.state.switchingId && !this.releases.has(id) &&
      !this.selections.has(id) && this.state.summaries.get(id)?.canDelete !== false;
  }

  async deleteSession(id: string): Promise<boolean> {
    if (!this.canDelete(id)) {
      if (this.open) this.store.setState({ operationError: failure('SESSION_BUSY') });
      return false;
    }
    this.store.setState({ deletingId: id, operationError: null });
    const owner = await this.authorize();
    if (this.disposed) return false;
    if (!owner || !this.open || this.state.summaries.get(id)?.canDelete === false) {
      this.store.setState({ deletingId: null });
      return false;
    }
    const result = await requestAssistantWindow({ ...command(owner), op: 'delete', sessionId: id });
    if (this.disposed) return false;
    if (result.success === false) {
      this.store.setState({ deletingId: null, operationError: result.error });
      return false;
    }
    this.listSeq++;
    this.unused.delete(id);
    this.forget(id, true);
    return true;
  }

  /** Release the binding only after the host has verified it is idle and saved. */
  release(id: string): Promise<boolean> {
    const pending = this.releases.get(id);
    if (pending) return pending;
    const controller = this.controllers.get(id);
    if (!controller || !this.open || this.state.selectedId === id || this.state.deletingId === id ||
      this.selections.has(id) || isBusy(controller.channel.read())) return Promise.resolve(false);
    const release = requestAssistantWindow({
      ...command(controller.channel.owner), op: 'release', sessionId: id,
    }).then(result => {
      if (this.controllers.get(id) !== controller || result.success === false) return false;
      this.forget(id);
      return true;
    }).finally(() => { this.releases.delete(id); });
    this.releases.set(id, release);
    return release;
  }

  async collectIdle(now = Date.now()): Promise<void> {
    if (!this.open) return;
    await this.releaseDeferred();
    const idle = [...this.controllers.values()].filter(({ channel }) =>
      channel.id !== this.state.selectedId && !isBusy(channel.read())).sort((a, b) => a.lastUsed - b.lastUsed);
    const { maxIdleSessions = 50, idleTimeoutMs = 30 * 60_000 } = this.options;
    await Promise.all(idle.filter(({ lastUsed }, i) => i < idle.length - maxIdleSessions ||
      now - lastUsed >= idleTimeoutMs).map(({ channel }) => this.release(channel.id)));
  }

  private detachAll(): void {
    this.unwatchDocument?.();
    this.unwatchDocument = undefined;
    this.unused.clear();
    this.controllers.forEach((_, id) => this.detach(id));
    this.syncSweep();
    this.owner = undefined;
  }

  private detach(id: string): void {
    const controller = this.controllers.get(id);
    this.controllers.delete(id);
    controller?.tasks.dispose();
    controller?.turn?.dispose();
    this.syncSweep();
  }

  private forget(id: string, deleted = false): void {
    this.detach(id);
    const sessions = new Map(this.state.sessions);
    sessions.delete(id);
    if (!deleted) {
      this.store.setState({ sessions });
      return;
    }
    const summaries = new Map(this.state.summaries);
    summaries.delete(id);
    this.store.setState({
      sessions, summaries, history: this.state.history.filter(item => item.sessionId !== id),
      selectedId: this.state.selectedId === id ? null : this.state.selectedId, deletingId: null, listing: false,
    });
  }

  preflightClose() { return this.close.preflight(); }
  confirmClose() { return this.close.confirm(); }
  retryClose() { return this.close.confirm(true); }
  async cancelClose(): Promise<boolean> {
    if (!await this.close.cancel()) return false;
    if (!this.state.switchingId && this.selectionUnconfirmed) await this.repairSelection(this.state.selectionError);
    await this.releaseDeferred();
    return true;
  }

  /** Final teardown after host close or actual unmount. Never use for switching/minimizing. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.close.dispose();
    // A successful normal close has already released the owner and listeners.
    if (this.owner && this.unwatchDocument) detachAssistantWindowDocument(this.owner);
    this.detachAll();
    this.listeners.clear();
    this.subscriptions.forEach(release => release());
    this.subscriptions.clear();
    this.store.setState(createAssistantWindowState());
  }
}
