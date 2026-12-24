import type { AgentTokenUsage } from '../../../../types/agent';
import type { AssistantStreamItemV1, AssistantTurnV1 } from '../../../integrations/pi-agent/assistant-window';
import { mapSessionDisplayMessages } from '../../../integrations/pi-agent/session-restore';
import { appendStreamDelta } from '../../../integrations/pi-agent/stream-dedupe';
import { normalizeAgentTokenUsage, summarizeSessionTokenUsage } from '../../../integrations/pi-agent/token-usage';
import { createPresentationToolReceipt } from '../presentation';

type ToolReceipt = {
  type: 'tool'; toolCallId: string; toolName: string; result: unknown; isError: false;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function processStopFailed(value: unknown): boolean {
  const error = record(value);
  if (typeof value === 'string') return value.includes('TOOL_PROCESS_STOP_FAILED');
  return error?.['message'] === 'TOOL_PROCESS_STOP_FAILED' || error?.['code'] === 'TOOL_PROCESS_STOP_FAILED'
    || (Array.isArray(error?.['content']) && error['content'].some(block =>
      String(record(block)?.['text']).includes('TOOL_PROCESS_STOP_FAILED')));
}

/** Only the display projection crosses the host boundary or enters a receipt. */
export function displayToolResult(sessionId: string, toolCallId: string, toolName: string, result: unknown) {
  const tool = createPresentationToolReceipt({ sessionId, toolCallId, toolName, result });
  if (toolName !== 'ask_user_question') return tool?.toolResult;
  const details = record(record(tool?.toolResult)?.['details']);
  if (!details || !Array.isArray(details['options'])) return undefined;
  return { details: { ...details, options: details['options'].map(({ label, description }) => ({ label, description })) } };
}

/** One subscription per turn. Never fall back to the foreground or to a previous history item. */
export class AssistantWindowStream {
  readonly tools: ToolReceipt[] = [];
  private calls = new Map<string, string>();
  private ended = new Set<string>();
  private messages = new Set<string>();
  private usages: AgentTokenUsage[] = [];
  private raw = '';
  private lastSent = '';
  private previous: string[] = [];
  private nextMessage = false;
  content = '';
  question?: string;
  failed = false;
  stopFailed = false;

  constructor(
    private readonly turn: AssistantTurnV1,
    private readonly windowId: string,
    private readonly emit: (item: AssistantStreamItemV1) => void,
    private readonly waiting: (waiting: boolean) => void,
  ) {}

  get transcript(): string {
    return [...this.previous, this.content].filter(Boolean).join('\n\n');
  }

  private beginVisibleMessage(): void {
    if (!this.nextMessage) return;
    if (this.content) this.previous.push(this.content);
    this.content = '';
    this.lastSent = '';
    this.nextMessage = false;
  }

  get usage() {
    return summarizeSessionTokenUsage(this.usages.map(usage => ({ role: 'assistant', usage })));
  }

  canAnswer(id: string) {
    return this.calls.get(id) === 'ask_user_question' && !this.ended.has(id);
  }

  consume(input: unknown, stopping: boolean): void {
    const event = record(input);
    if (!event || ('windowId' in event && event['windowId'] !== this.windowId) || (['sessionId', 'streamId', 'requestId'] as const)
      .some(key => key in event && event[key] !== this.turn[key])) return;
    const type = event['type'];
    if (type === 'batch_events' && Array.isArray(event['events'])) {
      for (const item of event['events']) this.consume(item, stopping);
      return;
    }
    if (processStopFailed(event['error']) || (event['isError'] === true && processStopFailed(event['result']))) this.stopFailed = true;
    if (stopping) return;
    if (type === 'message_start' && record(event['message'])?.['role'] === 'assistant') {
      this.raw = '';
      this.nextMessage = true;
      return;
    }
    if (type === 'agent_error' || type === 'error') {
      this.failed = true;
      return;
    }
    const payload = record(event['data']) ?? event;
    if (type === 'tool_execution_start' || type === 'tool_execution_end' || type === 'tool_start' || type === 'tool_end') {
      this.tool(type === 'tool_execution_start' || type === 'tool_start', payload);
      return;
    }
    const update = type === 'message_update' ? record(event['assistantMessageEvent']) : payload;
    if (update?.['type'] === 'text_delta' || type === 'text_delta') {
      const delta = update?.['delta'];
      if (typeof delta !== 'string' || !delta) return;
      this.raw = appendStreamDelta(this.raw, delta);
      // A tag may be split across chunks. Hold its unfinished prefix until disambiguated.
      const visible = this.raw.replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/<think(?:ing)?\b[\s\S]*$/i, '').replace(/<[^>]*$/, '');
      if (visible) this.beginVisibleMessage();
      if (visible.startsWith(this.content) && visible !== this.content) {
        const addition = visible.slice(this.content.length);
        this.content = visible;
        this.emit({ type: 'text_delta', data: { delta: addition } });
      }
    } else if (type === 'message_end') {
      this.message(record(event['message']));
    } else if (type === 'completion_accepted' || type === 'assistant_message') {
      this.message({ role: 'assistant', content: payload['content'] });
    } else if (type === 'agent_end' && !this.lastSent) {
      const history = event['messages'];
      // OriginOSAgent can include the entire history in agent_end. Never search past a user turn.
      this.message(record(event['message']) ?? (Array.isArray(history) ? record(history.at(-1)) : undefined));
    }
  }

  private message(value?: Record<string, unknown>): void {
    if (value?.['role'] !== 'assistant') return;
    if (value['completionFailure'] || value['stopReason'] === 'error') {
      this.failed = true;
      return;
    }
    const [message] = mapSessionDisplayMessages([value]);
    const key = JSON.stringify([value['id'], value['timestamp'], message?.content, value['usage']]);
    if (this.messages.has(key)) return;
    this.messages.add(key);
    const usage = normalizeAgentTokenUsage(value['usage']);
    if (usage) this.usages.push(usage);
    if (!message?.content || this.lastSent === message.content) return;
    this.beginVisibleMessage();
    this.raw = this.content = this.lastSent = message.content;
    this.emit({ type: 'assistant_message', data: { content: this.content } });
  }

  private tool(start: boolean, event: Record<string, unknown>): void {
    const { toolCallId, toolName } = event;
    if (typeof toolCallId !== 'string' || !toolCallId.trim() || toolCallId.length > 128
      || typeof toolName !== 'string' || !toolName.trim() || toolName.length > 128 || this.ended.has(toolCallId)) return;
    if (start) {
      if (this.calls.has(toolCallId)) return;
      this.calls.set(toolCallId, toolName);
      this.emit({ type: 'tool_start', data: { toolCallId, toolName } });
      if (toolName === 'ask_user_question') this.waiting(true);
      return;
    }
    if (this.calls.get(toolCallId) !== toolName) return;
    this.ended.add(toolCallId);
    const result = event['isError'] === true ? undefined : displayToolResult(this.turn.sessionId, toolCallId, toolName, event['result']);
    const isError = event['isError'] === true || (toolName === 'ask_user_question' && !result);
    if (result) {
      this.tools.push({ type: 'tool', toolCallId, toolName, result, isError: false });
      if (toolName === 'ask_user_question') this.question = toolCallId;
    }
    if (toolName === 'ask_user_question' && !result) this.waiting(false);
    this.emit({ type: 'tool_end', data: { toolCallId, toolName, result, isError } });
    if (!isError && toolName === 'write_file') {
      const path = record(record(event['result'])?.['details'])?.['filePath'];
      if (typeof path === 'string' && /(?:^|\/)solutions\/.*manifest\.json$/.test(path)) {
        this.emit({ type: 'artifact_changed', data: { artifactType: 'solution', filename: 'manifest.json' } });
      }
    }
  }
}
