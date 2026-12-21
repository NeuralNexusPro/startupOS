import { describe, it, expect } from 'vitest';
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
    expect(contextBudget({})).toMatchObject({ contextWindow: 128_000, fallbackWindow: true });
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
