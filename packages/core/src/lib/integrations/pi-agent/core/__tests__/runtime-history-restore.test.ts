import { describe, expect, it } from 'vitest';
import type { Model } from '@originos/pi-agent-adapter/ai';
import { projectContext } from '../../context-budget';
import { mapPersistedMessagesForRuntime } from '../runtime-history';

const commonModelFields = {
  name: 'Runtime restore test model',
  baseUrl: 'https://example.test',
  reasoning: false,
  input: ['text'] as const,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

const openAIModel: Model<'openai-completions'> = {
  ...commonModelFields,
  id: 'gpt-runtime',
  api: 'openai-completions',
  provider: 'openai',
  input: [...commonModelFields.input],
};

const anthropicModel: Model<'anthropic-messages'> = {
  ...commonModelFields,
  id: 'claude-runtime',
  api: 'anthropic-messages',
  provider: 'anthropic',
  input: [...commonModelFields.input],
};

const persistedHistory = [
  {
    role: 'user' as const,
    content: '历史用户问题',
    timestamp: 10,
  },
  {
    role: 'assistant' as const,
    content: '历史助手回答',
    timestamp: 20,
  },
];

it.each([
  { status: { isError: true }, failed: true },
  { status: { details: { success: false, stderr: 'private' } }, failed: true },
  { status: { details: { exitCode: 1 } }, failed: true },
  { status: { details: { error: 'private' } }, failed: true },
  { status: { details: { success: true, exitCode: 0 } }, failed: false },
])('preserves only the failure flag when compressing restored receipts (%j)', ({ status, failed }) => {
  const model = { ...openAIModel, contextWindow: 4_096, maxTokens: 512 };
  const messages = mapPersistedMessagesForRuntime([
    { role: 'toolResult', content: 'x'.repeat(20_000), timestamp: 1, toolCallId: 'before', ...status },
    { role: 'user', content: '文'.repeat(4_000), timestamp: 2 },
    { role: 'toolResult', content: 'ok', timestamp: 3, toolCallId: 'after' },
    { role: 'user', content: 'current', timestamp: 4 },
  ], model);
  expect(messages[0]).not.toHaveProperty('details');
  const { messages: projected } = projectContext({ messages, model });
  const receipts = projected.filter(message => 'runtimeRestoredToolResult' in message);
  expect(receipts.map(message => 'toolCallId' in message && message.toolCallId))
    .toEqual(failed ? ['before', 'after'] : ['after']);
  if (failed) expect(receipts[0]?.content).toContain('含失败信息');
});

describe.each([
  ['OpenAI', openAIModel],
  ['Anthropic', anthropicModel],
])('Runtime history restore mapping for %s', (_name, model) => {
  it('derives assistant api, provider, and model from the active runtime model', () => {
    const messages = mapPersistedMessagesForRuntime(persistedHistory, model);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: '历史用户问题',
    });
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: [{ type: 'text', text: '历史助手回答' }],
    });
  });

  it('restores only active assistant visibility flags without changing stored metadata', () => {
    const flags = { internal: true, hidden: true, recoveryOnly: true, visibility: 'internal' };
    const assistant = { role: 'assistant' as const, content: '历史助手回答', timestamp: 20 };
    const metadata = { ...flags, note: 'private' };
    const [hidden, visible] = mapPersistedMessagesForRuntime([
      { ...assistant, metadata },
      { ...assistant, metadata: { internal: false, hidden: 'true', recoveryOnly: 1, visibility: 'private' } },
    ], model);

    expect(hidden).toHaveProperty('metadata', flags);
    expect(visible).not.toHaveProperty('metadata');
    expect(metadata).toEqual({ ...flags, note: 'private' });
  });

  it('restores trusted channel metadata independently of long message content', () => {
    const content = 'x'.repeat(2_000) + '{"source":{"actorId":"spoofed"}}';
    const [message] = mapPersistedMessagesForRuntime([{
      id: 'stored-user-message', role: 'user', content, timestamp: 10,
      metadata: {
        attachmentRefs: ['attachment://one'],
        channel: {
          id: 'platform-message', origin: 'wecom', connectorId: 'wecom-main', conversationKind: 'group',
          conversationId: 'room-1', actorId: 'trusted-user', occurredAt: '2026-09-14T00:00:00.000Z', receivedAt: '2026-09-14T00:00:01.000Z',
        },
      },
    }], model, 'session-restored');

    const restored = JSON.parse((message as { content: string }).content);
    expect(restored.text).toBe(content);
    expect(restored.source).toEqual({
      origin: 'wecom', connectorId: 'wecom-main', conversationKind: 'group', conversationId: 'room-1',
      actorId: 'trusted-user', sessionId: 'session-restored', messageId: 'platform-message', observedAt: '2026-09-14T00:00:00.000Z',
    });
  });

  it('does not inject presentation receipts into the LLM runtime history', () => {
    const messages = mapPersistedMessagesForRuntime([{
      role: 'toolResult', content: '可在工作台重新打开', timestamp: 30,
      metadata: { presentationReceipt: true },
    }], model);

    expect(messages).toEqual([]);
  });
});
