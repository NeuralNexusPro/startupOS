import { randomUUID } from 'node:crypto';
import type { AgentSession } from '../../../../types/agent';
import type { ChatImageReference } from '../../../../types/chat-image';
import {
  assistantTurnRef, type AssistantExecutionV1, type AssistantStreamItemV1, type AssistantTurnV1,
  type AssistantWindowErrorCode, type AssistantWindowRequestV1,
} from '../../../integrations/pi-agent/assistant-window';
import { withChannelMessageSource } from '../../../integrations/pi-agent/channel-message-source';
import { projectSessionMessageUsage } from '../../../integrations/pi-agent/session-restore';
import type { AgentTaskRuntimeSnapshotV1 } from '../../../integrations/pi-agent/task-runtime';
import { agentSessionService } from '../session-service';
import { AssistantWindowStream, processStopFailed } from './assistant-window-stream';
import { type AssistantWindowOptions, type AssistantWindowSession, requireWindow, safeEnd } from './assistant-window-session';

type Start = AssistantWindowRequestV1<'send' | 'task-create' | 'task-control'>;
type FinalState = 'stopped' | 'completed' | 'failed';
type Receipt = Parameters<typeof agentSessionService.saveAssistantTurn>[2];

export async function within<T>(work: Promise<T>, ms: number, timeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(timeout()), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The terminal decision is synchronous. A retry drains only unfinished writes, never a new prompt. */
export class AssistantWindowTurn {
  readonly ref: AssistantTurnV1;
  readonly stream: AssistantWindowStream;
  readonly controller = new AbortController();
  readonly pending = new Set<Promise<unknown>>();
  terminal?: FinalState;
  execution: AssistantExecutionV1;
  work!: Promise<void>;
  private imagesReady!: () => void;
  readonly prepared = new Promise<void>(resolve => { this.imagesReady = resolve; });
  private commandReady!: () => void;
  readonly command = new Promise<void>(resolve => { this.commandReady = resolve; });
  private readonly writes: Receipt[] = [];
  private userSaved?: AgentSession;
  private userMessageId?: string;
  private readonly kind: 'chat' | 'task';
  private taskId?: string;
  private cancelId?: string;
  private error?: AssistantWindowErrorCode;
  private submitted = false;
  private stopError = false;
  private finalPrepared = false;
  private initialWriteFailed = false;
  private answered = false;
  private disconnected = false;

  constructor(
    private readonly session: AssistantWindowSession,
    readonly request: Start,
    private readonly options: AssistantWindowOptions,
    fingerprint: string,
  ) {
    this.kind = request.op === 'send' && !(request.replyTo && 'taskId' in request.replyTo) ? 'chat' : 'task';
    this.taskId = this.kind === 'task' ? session.snapshot().execution.taskId : undefined;
    this.ref = assistantTurnRef({ ...request, streamId: request.op === 'send' ? request.streamId : randomUUID() });
    this.execution = { ...this.ref, kind: this.kind, state: 'accepted', saved: false };
    this.stream = new AssistantWindowStream(this.ref, session.windowId, item => this.emit(item),
      waiting => this.progress(waiting ? 'waiting_user' : 'running'));
    session.active = this;
    session.latest = this.execution;
    session.records.set(this.ref.requestId, { fingerprint, execution: this.execution });
    session.streamIds.add(this.ref.streamId);
  }

  private emit(item: AssistantStreamItemV1): void {
    if (this.request.op !== 'send' || this.disconnected) return;
    try {
      this.options.onEvent?.({ ...this.ref, version: 1, windowId: this.session.windowId, ...item });
    } catch { this.disconnect(); }
  }

  private disconnect = () => {
    if (this.disconnected) return;
    this.disconnected = true;
    if (this.session.active === this && !this.terminal) this.interrupt();
  };

  private update(state: AssistantExecutionV1): void {
    this.execution = state;
    this.session.latest = state;
    this.session.records.get(this.ref.requestId)!.execution = state;
    if (state.saved) this.session.active = undefined;
    this.emit({ type: state.saved ? 'settled' : 'status', data: state });
    // Save/stop failures are retryable. Keep a live subscriber through the
    // retry so the sole settled event still follows the successful receipt.
    if (state.saved) this.dispose();
  }

  dispose(): void {
    this.options.signal?.removeEventListener('abort', this.disconnect);
    if (!this.disconnected) safeEnd(this.options);
    this.disconnected = true;
  }

  private progress(state: 'running' | 'waiting_user' | 'scheduled' | 'saving' | 'stopping'): void {
    if (this.terminal && state !== 'saving' && state !== 'stopping') return;
    this.update({ ...this.ref, kind: this.kind, taskId: this.taskId, state, saved: false });
  }

  taskProgress(snapshot: AgentTaskRuntimeSnapshotV1): void {
    if (this.kind !== 'task' || this.terminal) return;
    this.taskId = snapshot.execution.taskId;
    if (snapshot.execution.status === 'running') this.progress('scheduled');
    if (snapshot.execution.status === 'waiting_user') this.progress('waiting_user');
  }

  answer(id: string, content: string): AssistantExecutionV1 {
    requireWindow(!this.terminal && !this.answered && this.stream.canAnswer(id)
      && this.options.answer?.(this.ref, id, content), 'STALE_EXECUTION');
    this.answered = true;
    return this.execution;
  }

  start(): void {
    if (this.request.op === 'send') {
      this.options.signal?.addEventListener('abort', this.disconnect, { once: true });
      if (this.options.signal?.aborted) this.disconnect();
    }
    this.work = this.run().catch(() => this.unsaved('SAVE_FAILED'));
  }

  private async run(): Promise<void> {
    const { agent } = this.session;
    const request = this.request;
    let images: ChatImageReference[] = [];
    if (request.op === 'send' && request.images?.length) {
      try {
        images = await agent.prepareChatImages(request.images);
      } catch (error) {
        this.error = error instanceof Error && 'code' in error && error.code === 'VISION_NOT_SUPPORTED'
          ? 'VISION_NOT_SUPPORTED' : 'INVALID_IMAGE';
        this.emit({ type: 'error', data: { code: this.error } });
        this.commandReady();
        this.session.active = undefined;
        this.session.latest = undefined;
        this.session.records.delete(this.ref.requestId);
        this.session.streamIds.delete(this.ref.streamId);
        this.dispose();
        return;
      } finally {
        this.imagesReady();
      }
    }
    if (request.op !== 'task-control') {
      this.writes.push({
        type: 'user', content: request.op === 'send' ? request.content : request.objective, images,
        ...(request.op === 'send' && request.chatFiles && { chatFiles: request.chatFiles }),
      });
    }
    let unsubscribe: (() => void) | undefined;
    try {
      await this.saveReceipts();
      if (!this.terminal) {
        unsubscribe = agent.subscribe(event => {
          if (this.session.active !== this) return;
          try { this.stream.consume(event, !!this.terminal); } catch { this.stream.failed = true; }
        });
        this.progress('running');
        // A restored runtime starts numbering turns at one again. The persisted user
        // message distinguishes repeated requests even when their contents are equal.
        await withChannelMessageSource({
          sessionId: this.ref.sessionId, messageId: this.userMessageId,
        }, () => this.dispatch(images));
      }
    } catch (error) {
      if (processStopFailed(error)) this.stream.stopFailed = true;
      if (this.writes.length) this.initialWriteFailed = true;
      if (!this.terminal) this.error = 'EXECUTION_FAILED';
    } finally {
      this.commandReady();
    }
    try {
      if (this.kind === 'task') await this.session.task?.waitForWindowIdle();
    } catch (error) {
      if (processStopFailed(error)) this.stream.stopFailed = true;
      this.error = 'EXECUTION_FAILED';
    }
    try {
      await agent.waitForIdle();
      await Promise.allSettled(this.pending);
    } catch (error) {
      if (processStopFailed(error)) this.stream.stopFailed = true;
      this.stopError = true;
    } finally {
      unsubscribe?.();
    }
    await this.finish();
  }

  get commandFailure() {
    return this.initialWriteFailed || this.session.taskWriteFailed ? 'SAVE_FAILED' : this.error;
  }

  get rejection() {
    return this.error === 'VISION_NOT_SUPPORTED' || this.error === 'INVALID_IMAGE' ? this.error : undefined;
  }

  private async dispatch(images: ChatImageReference[]): Promise<void> {
    const { session, request } = this;
    if (this.kind === 'task' && !session.task) {
      requireWindow(this.userSaved, 'TASK_CONFLICT');
      await session.initializeTask(this.userSaved);
    }
    if (this.terminal) return;
    this.submitted = true;
    if (request.op === 'task-create') {
      const { version, requestId, sessionId, objective, context, title, acceptanceCriteria } = request;
      await session.task!.createTask({ version, requestId, sessionId, objective, context, title, acceptanceCriteria });
    } else if (request.op === 'task-control') {
      const { version, requestId, sessionId, action, expectedRevision, expectedCursor, bridgeEpoch } = request;
      await session.task!.controlTask({ version, requestId, sessionId, action, expectedRevision, expectedCursor, bridgeEpoch });
    } else if (this.kind === 'task') {
      await session.task!.submitUserReply(request.content, images);
    } else {
      await session.agent.prompt(request.content, images);
    }
  }

  private interrupt(cancelId?: string): void {
    if (this.terminal) return;
    this.terminal = 'stopped';
    this.cancelId = cancelId;
    if (this.kind === 'task') this.session.task?.interruptWindowExecution();
    this.progress('stopping');
    this.abort();
  }

  private abort(): void {
    this.stopError = false;
    this.controller.abort();
    try {
      const agent = this.session.agent;
      agent.abort();
      // prompt() can still be reading image references before Pi has a signal.
      // Replacing its history invalidates that pending read via historyChanged.
      if (this.submitted && this.userSaved && !agent.isBusy()) agent.replacePersistedMessages(this.userSaved.messages);
    } catch { this.stopError = true; }
  }

  async stop(timeoutMs: number, cancelId?: string): Promise<AssistantExecutionV1> {
    if (this.session.active !== this) return this.execution;
    if (this.execution.state === 'save_failed' || this.execution.state === 'unknown') {
      this.progress(this.finalPrepared ? 'saving' : 'stopping');
      this.work = this.retry().catch(() => this.unsaved('SAVE_FAILED'));
    } else if (this.stopError && this.terminal === 'stopped') {
      // A synchronous abort failure can leave prompt() pending. An ordinary
      // timeout, on the other hand, must keep awaiting the original drain.
      this.abort();
    } else {
      this.interrupt(cancelId);
    }
    return within(this.work.then(() => this.execution), timeoutMs, () => ({
      ...this.ref, kind: this.kind, taskId: this.taskId, state: 'unknown', saved: false, code: 'STOP_TIMEOUT',
    }));
  }

  private async retry(): Promise<void> {
    if (this.stopError) {
      this.abort();
      try {
        await this.session.agent.waitForIdle();
        await Promise.allSettled(this.pending);
      } catch { this.stopError = true; }
    }
    this.initialWriteFailed = false;
    if (this.session.taskWriteFailed) await this.session.task?.retryWindowPersistence();
    await this.finish();
  }

  private async finish(): Promise<void> {
    const { session, stream } = this;
    if (this.stopError || stream.stopFailed) return this.unsaved('STOP_FAILED');
    if (!this.finalPrepared) {
      if (this.kind === 'task' && this.terminal === 'stopped') {
        try { await session.task?.finishWindowStop(this.cancelId); }
        catch { return this.unsaved(session.taskWriteFailed ? 'SAVE_FAILED' : 'STOP_FAILED'); }
      }
      const task = this.kind === 'task' ? session.snapshot().execution : undefined;
      this.taskId = task?.taskId;
      this.terminal ??= stream.failed || this.error || task?.status === 'failed' ? 'failed' : 'completed';
      this.progress('saving');
      const usage = projectSessionMessageUsage(stream.usage, this.submitted ? session.agent.getContextTokenEstimate() : undefined);
      const data = { content: stream.content, ...usage };
      if (this.terminal === 'failed') this.emit({ type: 'error', data: { code: 'EXECUTION_FAILED' } });
      this.emit({ type: 'done', data });
      if (this.request.op !== 'task-control') {
        this.writes.push(...stream.tools, { type: 'final', state: this.terminal, ...usage, content: stream.transcript });
      }
      this.finalPrepared = true;
    }
    if (session.taskWriteFailed || this.initialWriteFailed) return this.unsaved('SAVE_FAILED');
    await this.saveReceipts();
    if (this.request.op === 'task-control' && stream.transcript) await this.saveTaskOutput();
    if (this.userSaved && this.terminal !== 'completed') {
      // Keep Pi's next turn consistent with what the user can reopen.
      session.agent.replacePersistedMessages(this.userSaved.messages);
    }
    session.question = this.terminal === 'completed' && this.kind === 'chat' ? stream.question : undefined;
    const status = this.kind === 'task' ? session.snapshot().execution.status : undefined;
    const base = { ...this.ref, kind: this.kind, taskId: this.taskId, saved: true as const };
    if (this.terminal === 'failed') this.update({ ...base, state: 'failed', code: 'EXECUTION_FAILED' });
    else this.update({ ...base, state: status === 'paused' ? 'paused'
      : session.question || status === 'waiting_user' ? 'waiting_user' : this.terminal ?? 'completed' });
  }

  private unsaved(code: 'SAVE_FAILED' | 'STOP_FAILED'): void {
    this.update({ ...this.ref, kind: this.kind, taskId: this.taskId,
      state: code === 'SAVE_FAILED' ? 'save_failed' : 'unknown', code, saved: false });
  }

  private async saveReceipts(): Promise<void> {
    while (this.writes.length) {
      const receipt = this.writes[0]!;
      const saved = await agentSessionService.saveAssistantTurn(this.ref, this.session.scope.projectId, receipt);
      this.session.assertSaved(saved);
      const accepted = saved.messages.find(message => message.metadata?.['assistantRequestId'] === this.ref.requestId
        && message.metadata?.['assistantStreamId'] === this.ref.streamId
        && (receipt.type === 'user' ? message.role === 'user' && message.content === receipt.content
          : receipt.type === 'tool' ? message.role === 'toolResult' && message.toolCallId === receipt.toolCallId
          : message.metadata?.['assistantTurnState'] === receipt.state));
      requireWindow(accepted, 'SAVE_FAILED');
      if (receipt.type === 'user') this.userMessageId = accepted.id;
      this.userSaved = saved;
      this.writes.shift();
    }
  }

  /** A resume has no user message. Do not invent one to attach its final output. */
  private async saveTaskOutput(): Promise<void> {
    const { id, scope } = this.session;
    const saved = await agentSessionService.getSession(id, scope.projectId);
    this.session.assertSaved(saved);
    if (saved.messages.some(message => message.metadata?.['assistantRequestId'] === this.ref.requestId)) return;
    const written = await agentSessionService.addMessage(id, {
      role: 'assistant', content: this.stream.transcript, usage: this.stream.usage,
      contextTokenEstimate: this.session.agent.getContextTokenEstimate(),
      metadata: { assistantRequestId: this.ref.requestId, assistantStreamId: this.ref.streamId, assistantTurnState: this.terminal },
    }, scope.projectId);
    this.session.assertSaved(written);
  }
}
