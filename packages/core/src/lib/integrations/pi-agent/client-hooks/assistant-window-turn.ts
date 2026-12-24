import type { ChatImageReference } from '../../../../types/chat-image';
import { requestAssistantWindow, sendAssistantWindowStream } from '../../electron/services/assistant-window';
import {
  assistantTurnRef, type AssistantExecutionV1, type AssistantStreamEventV1, type AssistantTurnV1,
  type AssistantWindowErrorV1, type AssistantWindowRequestV1,
} from '../assistant-window';
import { appendStreamDelta, reconcileFinalStreamContent } from '../stream-dedupe';
import { StreamRenderScheduler } from '../stream-render-scheduler';
import { normalizeAgentTokenUsage } from '../token-usage';
import {
  command, failure, requestId, type AssistantMessage, type SessionChannel,
} from './assistant-window-state';
import { chatFileReceipts } from './chat-file-receipts';
import type { ClientMessageDisplay } from './types';

type Reply = AssistantWindowRequestV1<'send'>['replyTo'];

export function sameTurn(left: AssistantTurnV1, right: AssistantTurnV1): boolean {
  return left.sessionId === right.sessionId && left.streamId === right.streamId && left.requestId === right.requestId;
}

function uncertain(error: AssistantWindowErrorV1): boolean {
  return ['DISCONNECTED', 'INVALID_RESPONSE', 'STOP_TIMEOUT', 'INTERNAL_ERROR'].includes(error.code);
}

/** One turn owns its transport and renderer. Foreground selection never invalidates either. */
export class AssistantTurn {
  private readonly controller = new AbortController();
  private readonly renderer: StreamRenderScheduler;
  private readonly calls = new Set<string>();
  private readonly target: AssistantTurnV1;
  private readonly first: number;
  private content = '';
  private segment = 0;
  private finalized = false;
  private done = false;
  private closed = false;
  private settled = false;
  private query?: Promise<boolean>;

  constructor(private readonly channel: SessionChannel, private readonly onEnd: () => void) {
    this.target = { sessionId: channel.id, streamId: requestId(), requestId: requestId() };
    this.first = channel.read().messages.length;
    this.renderer = new StreamRenderScheduler({
      // Browser timer methods must not receive the scheduler as their receiver.
      setTimer: (callback, delay) => globalThis.setTimeout(callback, delay),
      clearTimer: timer => globalThis.clearTimeout(timer),
      onCommit: (content, isStreaming) => {
        if (this.closed) return;
        const messages = channel.read().messages.slice();
        const id = this.target.streamId + '-' + this.segment;
        const last = messages[messages.length - 1];
        if (last && last.id === id) {
          messages[messages.length - 1] = { ...last, content, isStreaming };
        } else if (content) {
          messages.push({ id, role: 'assistant', content, isStreaming, timestamp: Date.now() });
        }
        channel.update({ messages });
      },
    });
  }

  async send(content: string, images?: ChatImageReference[], replyTo?: Reply, display?: ClientMessageDisplay): Promise<boolean> {
    const { channel, target } = this;
    const before = channel.read();
    const chatFiles = chatFileReceipts(content, images, display);
    const user: AssistantMessage = { id: target.requestId, role: 'user', content, images, display, timestamp: Date.now() };
    const execution: AssistantExecutionV1 = {
      ...target, state: 'submitting', kind: replyTo && 'taskId' in replyTo ? 'task' : 'chat', saved: false,
    };
    channel.update({
      messages: [...before.messages, user], tools: [], pendingQuestionId: null, error: null, execution,
    });
    channel.emit({ type: 'agent_start' });
    const response = await sendAssistantWindowStream({
      version: 1, op: 'send', window: channel.owner, ...target, content, images, replyTo,
      ...(chatFiles && { chatFiles }),
    }, {
      signal: this.controller.signal,
      onEvent: event => this.receive(event),
      onDisconnect: ({ error }) => { void this.verify(error); },
    });

    // IPC may have already delivered an entire batch before invoke resolves.
    if (this.closed) return response.success;
    if (response.success === false) {
      if (uncertain(response.error)) return this.verify(response.error);
      this.dispose();
      channel.update({
        messages: before.messages, execution: before.execution, tools: before.tools,
        pendingQuestionId: before.pendingQuestionId, error: response.error,
      });
      channel.emit({ type: 'agent_error', error: { message: response.error.message } });
      channel.emit({ type: 'agent_end' });
      return false;
    }
    if (channel.read().execution === execution || response.data.saved || response.data.state === 'save_failed') {
      this.apply(response.data);
      if (response.data.state === 'unknown') return this.status();
    }
    return true;
  }

  private receive(event: AssistantStreamEventV1): void {
    if (this.closed || !sameTurn(event, this.target) || event.windowId !== this.channel.owner.windowId) return;
    const { channel } = this;
    const { execution, tools, artifactVersion, toolExecutions = [] } = channel.read();
    if (event.type === 'settled' || event.type === 'status') {
      if (event.type === 'status' && event.data.saved) void this.status();
      else {
        this.apply(event.data);
        if (event.data.state === 'unknown') void this.status();
      }
      return;
    }
    if (event.type === 'error') {
      const error = failure(event.data.code);
      channel.update({ error });
      channel.emit({ type: 'agent_error', error: { message: error.message } });
      return;
    }
    if (event.type === 'artifact_changed') {
      channel.update({ artifactVersion: artifactVersion + 1 });
      channel.emit(event);
      return;
    }
    if (this.done) return;
    if (execution?.state === 'submitting' || execution?.state === 'accepted') {
      channel.update({ execution: { ...execution, state: 'running', saved: false } });
    }
    switch (event.type) {
      case 'text_delta':
        if (!event.data.delta) return;
        if (this.finalized) {
          this.segment++;
          this.content = '';
          this.finalized = false;
          this.renderer.flush('', true);
        }
        this.content = appendStreamDelta(this.content, event.data.delta);
        this.renderer.schedule(this.content);
        break;
      case 'assistant_message':
        if (this.finalized && event.data.content !== this.content) {
          this.segment++;
          this.content = '';
        }
        this.content = reconcileFinalStreamContent(this.content, event.data.content);
        this.finalized = true;
        this.renderer.flush(this.content);
        break;
      case 'tool_start': {
        const { toolCallId: id, toolName: name, args } = event.data;
        if (this.calls.has(id)) return;
        this.calls.add(id);
        channel.update({ tools: [...tools, { id, name, args, timestamp: Date.now(), status: 'running' }] });
        channel.emit({ type: 'tool_execution_start', ...event.data });
        break;
      }
      case 'tool_end': {
        const { toolCallId, toolName, result, isError = false } = event.data;
        const running = tools.find(tool => tool.id === toolCallId && tool.name === toolName && tool.status === 'running');
        if (!running) return;
        const remaining = tools.filter(tool => tool !== running);
        const question = toolName === 'ask_user_question' && !isError;
        if (question) remaining.push({ ...running, status: 'completed', result });
        channel.update({
          tools: remaining, ...(question ? { pendingQuestionId: toolCallId } : {}),
          toolExecutions: [...toolExecutions, { toolCallId, toolName, result, isError, timestamp: Date.now() }],
        });
        channel.emit({ type: 'tool_execution_end', ...event.data });
        break;
      }
      case 'done': {
        this.done = true;
        this.content = reconcileFinalStreamContent(this.content, event.data.content ?? '');
        this.renderer.flush(this.content);
        const messages = channel.read().messages.slice();
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') {
          messages[messages.length - 1] = {
            ...last, usage: normalizeAgentTokenUsage(event.data.usage),
            contextTokenEstimate: event.data.contextTokenEstimate,
          };
        }
        if (execution && !execution.saved && execution.state !== 'stopping') {
          channel.update({ messages, execution: { ...this.target, kind: execution.kind, state: 'saving', saved: false } });
        } else channel.update({ messages });
        break;
      }
    }
  }

  private apply(next: AssistantExecutionV1): void {
    if (this.closed || !sameTurn(next, this.target)) return;
    const current = this.channel.read();
    const error = 'code' in next && next.code ? failure(next.code) : null;
    if (!next.saved) {
      if (['stopping', 'saving'].includes(current.execution?.state ?? '') &&
        ['submitting', 'accepted', 'running', 'waiting_user'].includes(next.state)) return;
      if (next.state === 'save_failed') this.renderer.flush(this.content);
      this.channel.update({ execution: next, error });
      return;
    }
    this.renderer.flush(this.content);
    const { messages, tools } = this.channel.read();
    const last = messages[messages.length - 1];
    const stopped = next.state === 'stopped';
    const question = next.state === 'completed' || next.state === 'waiting_user';
    this.settled = true;
    this.dispose();
    this.channel.update({
      execution: next, error, answering: false,
      messages: stopped && last && messages.length > this.first
        ? [...messages.slice(0, -1), { ...last, stopped: true }] : messages,
      tools: question ? tools.filter(tool => tool.status === 'completed') : [],
      pendingQuestionId: question ? current.pendingQuestionId : null,
    }, next.state === 'completed');
    if (error && current.error?.code !== error.code) {
      this.channel.emit({ type: 'agent_error', error: { message: error.message } });
    }
    if (last?.role === 'assistant' && !error) {
      const { content, usage, contextTokenEstimate } = last;
      this.channel.emit({ type: 'message_end', message: { role: 'assistant', content, usage, contextTokenEstimate } });
    }
    this.channel.emit({ type: 'agent_end' });
  }

  private verify(error: AssistantWindowErrorV1): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.channel.update({ error, execution: {
      ...this.target, kind: this.channel.read().execution?.kind ?? 'chat', state: 'unknown', saved: false, code: error.code,
    } });
    return this.status();
  }

  status(): Promise<boolean> {
    return this.query ??= this.control('status').finally(() => { this.query = undefined; });
  }

  stop(): Promise<boolean> {
    const execution = this.channel.read().execution;
    if (!execution || execution.saved || execution.state === 'stopping') return Promise.resolve(false);
    this.channel.update({ execution: { ...this.target, kind: execution.kind, state: 'stopping', saved: false } });
    return this.control('stop');
  }

  async answer(toolCallId: string, content: string): Promise<boolean> {
    const { execution, answering, tools } = this.channel.read();
    if (execution?.state !== 'waiting_user' || answering ||
      !tools.some(tool => tool.id === toolCallId && tool.status === 'running')) return false;
    this.channel.update({ answering: true });
    const response = await requestAssistantWindow({
      ...command(this.channel.owner), op: 'answer', target: this.target, toolCallId, content,
    });
    if (this.closed) return response.success;
    this.channel.update({ answering: false });
    if (response.success === false) {
      if (uncertain(response.error)) await this.verify(response.error);
      else this.channel.update({ error: response.error });
      return false;
    }
    if (response.data.saved || this.channel.read().execution === execution) this.apply(response.data);
    return true;
  }

  private async control(op: 'stop' | 'status'): Promise<boolean> {
    const execution = this.channel.read().execution;
    const response = await requestAssistantWindow({ ...command(this.channel.owner), op, target: this.target });
    // The host emits settled before returning stop. This turn can already be
    // detached or replaced, so consult only its own verified saved receipt.
    if (this.closed) return this.settled;
    if (response.success === false) {
      if (op === 'stop') return this.verify(response.error);
      if (execution === this.channel.read().execution) {
        this.channel.update({ error: response.error, execution: {
          ...this.target, kind: execution?.kind ?? 'chat', state: 'unknown', saved: false, code: response.error.code,
        } });
      }
      return false;
    }
    if (response.data.saved || execution === this.channel.read().execution) this.apply(response.data);
    if (op === 'stop' && response.data.state === 'unknown') return this.status();
    return response.data.state !== 'unknown' && response.data.state !== 'save_failed';
  }

  closeResult(target: AssistantTurnV1, state: 'stopped' | 'completed' | 'save_failed'): void {
    if (this.closed || !sameTurn(target, this.target)) return;
    const ref = { ...assistantTurnRef(target), kind: this.channel.read().execution?.kind ?? 'chat' };
    this.apply(state === 'save_failed'
      ? { ...ref, state, saved: false, code: 'SAVE_FAILED' }
      : { ...ref, state, saved: true });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.renderer.cancel();
    this.controller.abort();
    this.onEnd();
  }
}
