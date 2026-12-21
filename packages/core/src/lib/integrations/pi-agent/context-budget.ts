import type { AgentMessage } from '@originos/pi-agent-adapter';
import type { Message } from '@originos/pi-agent-adapter/ai';
import { getMessageText } from './core/agent-internals';
import { injectSessionContext } from './prompt-boundary';
import { estimateTokens } from './token-usage';

export const CONTEXT_TOO_LARGE = '上下文过大，已保留当前任务，可继续重试。';

export interface ContextRetry {
  reason: 'empty_length' | 'provider_context_error';
  previousTokens: number;
}

interface ProjectionInput {
  messages: readonly AgentMessage[];
  model: { contextWindow?: number; maxTokens?: number };
  stableSystem?: string;
  sessionContext?: string;
  tools?: readonly { name: string; description: string; parameters: unknown }[];
  turnRecall?: string;
  loopWarning?: string;
  retry?: ContextRetry;
}

function positive(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

export function contextBudget(model: ProjectionInput['model'], retry?: ContextRetry, required = 0) {
  const contextWindow = positive(model.contextWindow) ? model.contextWindow : 128_000;
  const maxOutputTokens = positive(model.maxTokens) ? model.maxTokens : 16_384;
  const safetyReserveTokens = Math.min(4_000, Math.ceil(contextWindow * 0.05));
  const usableTokens = Math.max(0, contextWindow - maxOutputTokens - safetyReserveTokens);
  const triggerTokens = Math.min(Math.floor(contextWindow * 0.75), usableTokens);
  // A provider can cut off well before its advertised window. Base recovery on the
  // failed request, not just the model limit. Keep a floor for small chat turns.
  const limit = retry
    ? Math.min(triggerTokens, Math.max(required + 512, Math.floor(retry.previousTokens * 0.6)))
    : triggerTokens;
  return {
    contextWindow, maxOutputTokens, safetyReserveTokens, usableTokens, triggerTokens, limit,
    fallbackWindow: !positive(model.contextWindow),
  };
}

export interface ContextBudgetDiagnostic {
  estimated: true;
  reason: 'within_budget' | 'pressure' | 'oversized_tool' | 'invalid_trace' | ContextRetry['reason'];
  budget: ReturnType<typeof contextBudget>;
  partitions: Record<'stableSystem' | 'sessionContext' | 'toolSchemas' | 'turnRecall' | 'history', number>;
  retainedTokens: number;
  omittedTokens: number;
  retainedMessages: number;
  omittedMessages: number;
  oversizedToolResults: number;
  retryCount: 0 | 1;
  blocked: boolean;
}

export class ContextBudgetError extends Error {
  constructor(readonly diagnostic: ContextBudgetDiagnostic) {
    super(CONTEXT_TOO_LARGE);
  }
}

type RestoredTool = Extract<Message, { role: 'user' }> & {
  runtimeRestoredToolResult: true;
  toolName?: string;
  toolCallId?: string;
  restoredMessageId?: string;
};
type ToolReceipt = Extract<Message, { role: 'toolResult' }> | RestoredTool;

function isReceipt(message: Message): message is ToolReceipt {
  return message.role === 'toolResult' || (message.role === 'user'
    && 'runtimeRestoredToolResult' in message && message.runtimeRestoredToolResult === true);
}

export function isHumanRequest(message: AgentMessage): boolean {
  return message.role === 'user' && !isReceipt(message) && !getMessageText(message).startsWith('[Internal ');
}

/** One assistant call batch and exactly one adjacent result per ID, or one ordinary message. */
export function groupHistory(history: readonly AgentMessage[]): Message[][] {
  const groups: Message[][] = [];
  for (let index = 0; index < history.length; index++) {
    const message = history[index]!;
    if (message.role === 'user') {
      groups.push([message]);
      continue;
    }
    // Also excludes old synthetic system summaries and orphan results.
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    const calls = message.content.filter(block => block.type === 'toolCall');
    if (!calls.length) {
      if (getMessageText(message).trim()) groups.push([message]);
      continue;
    }
    const pending = new Map(calls.map(call => [call.id, call.name]));
    let valid = pending.size === calls.length && calls.every(call => call.id && call.name);
    const group: Message[] = [message];
    while (history[index + 1]?.role === 'toolResult') {
      const result = history[++index]!;
      if (result.role !== 'toolResult') break;
      if (pending.get(result.toolCallId) !== result.toolName || !pending.delete(result.toolCallId)) valid = false;
      group.push(result);
    }
    if (valid && !pending.size) groups.push(group);
  }
  return groups;
}

function messageCost(message: AgentMessage): number {
  if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'toolResult') return 0;
  const toolHeader = message.role === 'toolResult'
    ? estimateTokens(message.toolName) + estimateTokens(message.toolCallId)
    : 0;
  return 4 + toolHeader + estimateTokens(message.content);
}

const failure = /失败|不存在|\berror:|not found|no such file|"success"\s*:\s*false|\bfailed\b/iu;
const correction = /不要|停止重复|不再沿用|换一种方式|改为|纠偏|别再|禁止|supervisor|do not repeat|don't repeat/iu;

function pinnedGroups(groups: Message[][]): Set<Message[]> {
  const pinned = new Set<Message[]>();
  let latestRequest: Message[] | undefined;
  let latestTrace: Message[] | undefined;
  let latestFailure: Message[] | undefined;
  let latestContract: Message[] | undefined;
  let completedRequest: Message[] | undefined;
  let completedReply: Message[] | undefined;
  for (const group of groups) {
    const first = group[0]!;
    const text = getMessageText(first);
    if (isHumanRequest(first)) latestRequest = group;
    if (first.role === 'user' && text.startsWith('[Internal Task Runtime]')) latestContract = group;
    if (!isReceipt(first) && !text.startsWith('[Internal ') && correction.test(text)) pinned.add(group);
    if (group.length > 1 || isReceipt(first)) {
      latestTrace = group;
    } else if (first.role === 'assistant' && text.trim()) {
      completedRequest = latestRequest;
      completedReply = group;
    }
    if (group.some(message => (message.role === 'toolResult' && message.isError)
      || (message.role !== 'user' || isReceipt(message)) && failure.test(getMessageText(message)))) {
      latestFailure = group;
    }
  }
  for (const group of [latestRequest, completedRequest, completedReply, latestTrace, latestFailure, latestContract, groups.at(-1)]) {
    if (group) pinned.add(group);
  }
  return pinned;
}

function summarizeReceipt(message: ToolReceipt, excerpt: number): Message {
  const text = getMessageText(message);
  const id = message.toolCallId || ('restoredMessageId' in message && message.restoredMessageId) || message.timestamp;
  const name = message.toolName || '历史工具';
  const failed = (message.role === 'toolResult' && message.isError) || failure.test(text);
  const images = Array.isArray(message.content) ? message.content.filter(block => block.type === 'image').length : 0;
  const marker = `[工具回执已截断：${name}，调用 ID ${id}，原文 ${text.length} 字符，${images} 张图${failed ? '，含失败信息' : ''}。按此标识查阅原会话，勿重复已成功的操作。]`;
  const snippet = excerpt ? `\n${text.slice(0, excerpt)}\n…\n${text.slice(-Math.ceil(excerpt / 3))}` : '';
  if (message.role === 'user') return { ...message, content: marker + snippet };
  // Details can duplicate the entire output. Keep them only on the original receipt.
  const { details: _details, ...receipt } = message;
  return { ...receipt, content: [{ type: 'text', text: marker + snippet }] };
}

export function projectContext(input: ProjectionInput): {
  messages: Message[];
  diagnostic: ContextBudgetDiagnostic;
} {
  const { messages: history, retry } = input;
  const session = injectSessionContext([], input.sessionContext ?? '').filter(
    (message): message is Extract<Message, { role: 'user' }> => message.role === 'user',
  );
  const recall = input.turnRecall?.trim() ? input.turnRecall : '';
  const ephemeral = (text: string): Message => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 0 });
  const tools = input.tools?.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const partitions = {
    stableSystem: estimateTokens(input.stableSystem),
    sessionContext: session.reduce((sum, message) => sum + messageCost(message), 0),
    toolSchemas: tools?.length ? estimateTokens(JSON.stringify(tools)) : 0,
    turnRecall: recall ? messageCost(ephemeral(recall)) : 0,
    history: history.reduce((sum, message) => sum + messageCost(message), 0),
  };
  const original = Object.values(partitions).reduce((sum, part) => sum + part, 0);
  const groups = groupHistory(history);
  const pinned = pinnedGroups(groups);
  let retainedTokens = original - partitions.history;
  let validCount = 0;
  let required = retainedTokens - partitions.turnRecall;
  const receipts: { group: Message[]; index: number; original: ToolReceipt }[] = [];
  for (const group of groups) {
    group.forEach((message, index) => {
      const cost = messageCost(message);
      retainedTokens += cost;
      validCount++;
      if (isReceipt(message)) receipts.push({ group, index, original: message });
      if (retry && pinned.has(group)) {
        required += isReceipt(message) ? Math.min(cost, messageCost(summarizeReceipt(message, 0))) : cost;
      }
    });
  }
  const budget = contextBudget(input.model, retry, required);
  const pressure = retainedTokens >= budget.limit;
  const summarized = new Set<ToolReceipt>();
  function shrink({ group, index, original }: typeof receipts[number], excerpt: number) {
    const before = messageCost(group[index]!);
    if (before <= 64) return;
    const replacement = summarizeReceipt(original, excerpt);
    const savings = before - messageCost(replacement);
    if (savings <= 0) return;
    retainedTokens -= savings;
    summarized.add(original);
    group[index] = replacement;
  }
  // Cap a single outsized receipt even before the total pressure threshold.
  for (const item of receipts) {
    if (messageCost(item.original) > budget.limit * 0.4) shrink(item, 768);
  }
  // Give up old bulk evidence before the latest result. Rebuild every excerpt from the original.
  for (const item of receipts) {
    if (retainedTokens < budget.limit) break;
    shrink(item, 768);
  }
  const removed = new Set<Message[]>();
  const includeRecall = retainedTokens < budget.limit;
  if (!includeRecall) retainedTokens -= partitions.turnRecall;
  for (const group of groups) {
    if (retainedTokens < budget.limit) break;
    if (pinned.has(group)) continue;
    removed.add(group);
    for (const message of group) retainedTokens -= messageCost(message);
  }
  for (const item of receipts) {
    if (retainedTokens < budget.limit) break;
    if (!removed.has(item.group)) shrink(item, 0);
  }
  const messages = groups.filter(group => !removed.has(group)).flat();
  const retainedMessages = messages.length;
  const omittedMessages = history.length - retainedMessages;
  const ephemeralContext: Message[] = [];
  if (input.loopWarning || summarized.size || removed.size) {
    // Keep the working note ephemeral and never promote tool output to an instruction.
    const warning = ephemeral([
      '[Working Summary]',
      input.loopWarning,
      summarized.size ? `已截断 ${summarized.size} 条工具回执，完整记录保留在原会话。` : '',
      removed.size ? `已省略 ${removed.size} 组较早的记录。` : '',
    ].filter(Boolean).join('\n'));
    if (retainedTokens + messageCost(warning) < budget.limit) {
      ephemeralContext.push(warning);
      retainedTokens += messageCost(warning);
    }
  }
  if (includeRecall && recall) ephemeralContext.push(ephemeral(recall));
  const requestIndex = messages.map(isHumanRequest).lastIndexOf(true);
  messages.splice(requestIndex < 0 ? 0 : requestIndex, 0, ...ephemeralContext);
  const diagnostic: ContextBudgetDiagnostic = {
    estimated: true,
    reason: retry?.reason ?? (pressure ? 'pressure' : summarized.size ? 'oversized_tool'
      : validCount < history.length ? 'invalid_trace' : 'within_budget'),
    budget, partitions, retainedTokens,
    omittedTokens: Math.max(0, original - retainedTokens),
    retainedMessages, omittedMessages, oversizedToolResults: summarized.size,
    retryCount: retry ? 1 : 0,
    blocked: retainedTokens >= budget.limit,
  };
  if (diagnostic.blocked) throw new ContextBudgetError(diagnostic);
  return { messages: [...session, ...messages], diagnostic };
}

export function isProviderContextError(reason?: string): boolean {
  return !!reason && /context_length_exceeded|maximum context length|context window (?:exceeded|overflow)|(?:input|prompt)(?: is)? too long|(?:input|prompt) tokens? exceed|上下文(?:长度)?(?:超过|超出|过长)/iu.test(reason);
}
