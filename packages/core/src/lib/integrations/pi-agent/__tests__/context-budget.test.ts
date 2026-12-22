import { describe, it, expect, vi } from 'vitest';
import type { AgentMessage } from '@originos/pi-agent-adapter';
import type { AssistantMessage } from '@originos/pi-agent-adapter/ai';
import { contextBudget, projectContext, ContextBudgetError } from '../context-budget';
import { mapPersistedMessagesForRuntime } from '../core/runtime-history';
import { estimateTokens } from '../token-usage';

const model = { contextWindow: 128_000, maxTokens: 8_192 };
const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 0 });
function reply(text: string): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text }], timestamp: 1, stopReason: 'stop',
    api: 'openai-completions', model: 'test', provider: 'test',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
function call(...ids: string[]): AgentMessage {
  return {
    ...reply(''), stopReason: 'toolUse',
    content: ids.map(id => ({ type: 'toolCall' as const, name: 'read', id, arguments: { path: id } })),
  };
}
function receipt(toolCallId: string, text: string, isError = false): AgentMessage {
  return {
    role: 'toolResult', toolCallId, toolName: 'read', content: [{ type: 'text', text }], timestamp: 0,
    isError, details: { original: text },
  };
}

describe('Pi context budget', () => {
  it('triggers at exactly 75%, with a tighter cap when the output reserve dominates', () => {
    expect(contextBudget({})).toMatchObject({
      contextWindow: 512_000, triggerTokens: 384_000, windowSource: 'fallback', fallbackWindow: true,
    });
    expect(contextBudget(model)).toMatchObject({
      contextWindow: 128_000, triggerTokens: 96_000, windowSource: 'explicit', fallbackWindow: false,
    });
    expect(contextBudget({ ...model, maxTokens: 40_000 })).toMatchObject({
      triggerTokens: 84_000, usableTokens: 84_000, safetyReserveTokens: 4_000,
    });
    const messages = [user('old'), user('task')];
    const { retainedTokens } = projectContext({ messages, model }).diagnostic;
    const at = (count: number) => projectContext({ messages, model, stableSystem: 'a'.repeat((count - retainedTokens) * 3) });
    expect(at(95_999).diagnostic.reason).toBe('within_budget');
    expect(at(96_000).diagnostic).toMatchObject({ reason: 'pressure', omittedMessages: 1 });
    expect(at(96_000).messages).toEqual([messages[1]]);
  });

  it('distinguishes an explicit 512K window and never enlarges a small window to fit the output', () => {
    expect(contextBudget({ contextWindow: 512_000 })).toMatchObject({ windowSource: 'explicit', fallbackWindow: false });
    for (const contextWindow of [0, -1, 2.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(contextBudget({ contextWindow })).toMatchObject({ contextWindow: 512_000, fallbackWindow: true });
    }
    const small = { contextWindow: 16_384, maxTokens: 16_384 };
    expect(contextBudget(small)).toMatchObject({ contextWindow: 16_384, triggerTokens: 0, fallbackWindow: false });
    expect(() => projectContext({ messages: [user('task')], model: small })).toThrow(ContextBudgetError);
  });

  it('projects nine large results under budget before 20 messages, from unchanged originals each time', () => {
    const messages = [user('task')];
    for (let i = 1; i <= 9; i++) messages.push(call(String(i)), receipt(String(i), String(i).repeat(80_000)));
    const source = JSON.stringify(messages);
    const projection = projectContext({ messages, model });
    expect(projection.diagnostic.retainedTokens).toBeLessThan(96_000);
    expect(projection.diagnostic.oversizedToolResults).toBeGreaterThan(0);
    expect(projection.messages.at(-1)).toEqual(messages.at(-1));
    expect(JSON.stringify(projection.messages)).toContain('调用 ID 1，原文 80000 字符');
    expect(JSON.stringify(projection.messages)).not.toContain('1'.repeat(10_000));
    expect(projectContext({ messages, model })).toEqual(projection);
    expect(JSON.stringify(messages)).toEqual(source);
  });

  it('caps a single receipt only above 40% of the usable input limit, including its header', () => {
    const constrained = { contextWindow: 10_000, maxTokens: 4_500 };
    // The output reserve reduces the limit to 5,000. The receipt header costs 4 + 2 + 1.
    const project = (size: number) => projectContext({
      model: constrained, messages: [user('task'), call('abc'), receipt('abc', '文'.repeat(size))],
    });
    expect(project(1_993).diagnostic).toMatchObject({ reason: 'within_budget', oversizedToolResults: 0 });
    const above = project(1_994);
    expect(above.diagnostic).toMatchObject({ reason: 'oversized_tool', oversizedToolResults: 1 });
    expect(above.messages.at(-1)).not.toHaveProperty('details');
    expect(JSON.stringify(above.messages.at(-1))).toContain('调用 ID abc，原文 1994 字符');
  });

  it('keeps a parallel batch as markers when even the shortened excerpts cannot fit', () => {
    const original = '正文'.repeat(2_000);
    const messages = [user('task'), call('a', 'b'), receipt('b', original, true), receipt('a', original)];
    const result = projectContext({
      model: { contextWindow: 4_096, maxTokens: 512 }, stableSystem: '文'.repeat(2_500), messages,
    });
    expect(result.diagnostic).toMatchObject({ retainedMessages: 4, oversizedToolResults: 2, omittedMessages: 0 });
    expect(result.diagnostic.retainedTokens).toBeLessThan(result.diagnostic.budget.limit);
    expect(result.messages.slice(-3)).toMatchObject([
      messages[1], { toolCallId: 'b', isError: true }, { toolCallId: 'a', isError: false },
    ]);
    const projected = JSON.stringify(result.messages);
    expect(projected).toContain('调用 ID b，原文 4000 字符，0 张图，含失败信息');
    expect(projected).toContain('调用 ID a，原文 4000 字符');
    expect(projected).not.toContain('正文');
    expect(messages.slice(-2)).toEqual([receipt('b', original, true), receipt('a', original)]);
  });

  it('retains the last structured tool failure even after a later successful call', () => {
    const failed = { ...receipt('build', 'permission denied'), details: { success: false, exitCode: 1 } };
    const messages = [
      call('build'), failed, user('文'.repeat(4_000)),
      user('check status'), call('status'), receipt('status', 'ok'), reply('done'), user('continue'),
    ];
    const result = projectContext({ model: { contextWindow: 4_096, maxTokens: 512 }, messages });
    expect(result.messages).toEqual(expect.arrayContaining([call('build'), failed]));
  });

  it.each([
    { success: false }, { exitCode: 127 }, { error: 'permission denied' },
  ])('retains the full batch and marks a truncated failure on retry (%j)', details => {
    const body = JSON.stringify({ log: 'x'.repeat(100_000) });
    const failed = { ...receipt('build', body), details: { ...details, stderr: 'private-details' } };
    const check = { ...receipt('check', 'ok'), details: { success: true, exitCode: 0, error: ' ' } };
    const batch = [call('build', 'lint'), receipt('lint', 'ok'), failed];
    const messages = [...batch, user('文'.repeat(4_000)), user('task'), call('check'), check];
    const original = JSON.stringify(messages);
    const parse = vi.spyOn(JSON, 'parse');
    const result = projectContext({
      messages, model: { contextWindow: 4_096, maxTokens: 512 },
      retry: { reason: 'provider_context_error', previousTokens: 1_000 },
    });
    expect(parse.mock.calls.some(([text]) => text === body)).toBe(false);
    expect(result.messages.slice(0, 2)).toEqual(batch.slice(0, 2));
    const summary = result.messages[2];
    expect(summary).toMatchObject({ role: 'toolResult', toolCallId: 'build' });
    expect(summary).not.toHaveProperty('details');
    expect(JSON.stringify(summary)).toContain('含失败信息');
    expect(JSON.stringify(result)).not.toContain('private-details');
    expect(JSON.stringify(messages)).toBe(original);
  });

  it('keeps complete parallel batches and removes incomplete, duplicate, or unrelated results', () => {
    const valid = [user('task'), call('a', 'b'), receipt('b', 'b'), receipt('a', 'a')];
    expect(projectContext({ messages: valid, model }).messages).toEqual(valid);
    for (const bad of [
      [receipt('unowned', 'bad')],
      [call('c', 'd'), receipt('c', 'bad')],
      [call('c'), receipt('c', 'bad'), receipt('c', 'bad')],
      [call('c', 'c'), receipt('c', 'bad')],
      [call('c'), receipt('x', 'bad')],
    ]) {
      const messages = [...bad, ...valid];
      expect(projectContext({ messages, model }).messages).toEqual(valid);
    }
  });

  it('preserves corrections, latest failure, completed turn, human intent and current task contract in order', () => {
    const important = [
      user('不要重复读已有文件'), reply('Supervisor: 改为检查记录'),
      call('failed'), receipt('failed', 'missing path', true),
      user('last request'), reply('last reply'), user('new request'),
      user('[Internal Task Runtime] taskId=42'),
      call('x', 'y'), receipt('x', 'status X'), receipt('y', 'status Y'),
    ];
    const messages = [...important.slice(0, 4), user('z'.repeat(300_000)), ...important.slice(4)];
    const projection = projectContext({ messages, model });
    expect(projection.messages.filter(message => !JSON.stringify(message).includes('[Working Summary]'))).toEqual(important);
    expect(projection.diagnostic.omittedMessages).toBe(1);
  });

  it('counts schemas, session, recall, image, tool call arguments and signed thinking, without counting binary transport bytes', () => {
    const image = { type: 'image' as const, mimeType: 'image/jpeg', data: 'a'.repeat(1_000_000) };
    const messages = [{ role: 'user' as const, content: [image], timestamp: 1 }];
    const { diagnostic } = projectContext({
      messages, model, stableSystem: 'stable', sessionContext: 'memory', turnRecall: 'recall',
      tools: [{ name: 'read', description: 'tool', parameters: { abc: 'schema' } }],
    });
    for (const cost of Object.values(diagnostic.partitions)) expect(cost).toBeGreaterThan(0);
    expect(diagnostic.retainedTokens).toBe(Object.values(diagnostic.partitions).reduce((a, b) => a + b));
    expect(diagnostic.partitions.history).toBeLessThan(10_000);
    expect(estimateTokens([{ type: 'thinking', thinkingSignature: 'x'.repeat(300) }])).toBeGreaterThan(100);
    expect(estimateTokens([{ type: 'toolCall', arguments: { body: 'x'.repeat(300) } }])).toBeGreaterThan(100);
  });

  it('treats restored receipts as evidence, not a new user task, and keeps recovery identifiers', () => {
    const restored = mapPersistedMessagesForRuntime([
      { role: 'user', timestamp: 1, content: 'task' },
      { role: 'toolResult', timestamp: 2, content: 'e'.repeat(180_000), toolCallId: 'old-call', toolName: 'read' },
    ], { ...model, api: 'openai-completions', id: 'test', provider: 'test' } as never);
    const { messages, diagnostic } = projectContext({ messages: restored, model });
    expect(diagnostic.reason).toBe('oversized_tool');
    expect(messages.every(message => message.role === 'user')).toBe(true);
    expect(JSON.stringify(messages.at(-1)?.content)).toContain('read，调用 ID old-call');
    expect(JSON.stringify(restored.at(-1))).toContain('e'.repeat(180_000));
  });

  it('stops before dispatch if the system or current intent cannot fit, but lets small retries fit high fixed costs', () => {
    const messages = [user('request')];
    expect(() => projectContext({ messages, model, stableSystem: '文'.repeat(100_000) })).toThrow(ContextBudgetError);
    expect(() => projectContext({ messages: [user('文'.repeat(100_000))], model })).toThrow(ContextBudgetError);
    expect(projectContext({
      messages, model, stableSystem: 'x'.repeat(21_000), retry: { reason: 'empty_length', previousTokens: 7_100 },
    }).diagnostic).toMatchObject({ retryCount: 1, blocked: false });
  });
});
