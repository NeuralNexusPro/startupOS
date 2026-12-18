import { describe, expect, it } from 'vitest';
import { mapPersistedMessagesForRuntime, type PersistedRuntimeMessage } from '../runtime-history';

const model = {
  id: 'test', name: 'test', provider: 'openai', api: 'openai-completions' as const,
  baseUrl: 'https://example.test', reasoning: false, input: ['text'] as 'text'[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
};
const control = { schema: 'originos-tool-termination-v1', version: 1, reason: 'tool_requested_stop', toolCallId: 'call-1', toolName: 'read' };
const source = (changes: Partial<PersistedRuntimeMessage> = {}): PersistedRuntimeMessage => ({
  role: 'toolResult', content: 'unchanged original text', timestamp: 42,
  toolCallId: 'call-1', toolName: 'read', runtimeTermination: control, ...changes,
});
const restore = (message: PersistedRuntimeMessage) => mapPersistedMessagesForRuntime([message], model)[0];

describe('persisted runtime termination protocol', () => {
  it('preserves exact tool binding without creating an orphan toolResult', () => {
    expect(restore(source())).toMatchObject({ role: 'user', runtimeRestoredToolResult: true, runtimeTermination: control,
      content: '[Tool result from restored history]\nunchanged original text', timestamp: 42 });
  });
  it('recovers a valid details marker when the optional top-level field was omitted', () => {
    expect(restore(source({ runtimeTermination: undefined, details: { runtimeTermination: control } }))).toMatchObject({ runtimeTermination: control });
  });
  it.each([
    { runtimeTermination: { ...control, version: 2 } },
    { runtimeTermination: { ...control, schema: 'arbitrary' } },
    { runtimeTermination: { ...control, reason: 'any arbitrary reason' } },
    { runtimeTermination: { ...control, toolCallId: 'other' } },
    { runtimeTermination: { ...control, toolName: 'other' } },
    { runtimeTermination: { ...control, observations: Number.NaN } },
    { runtimeTermination: { ...control, observations: 0 } },
    { runtimeTermination: Object.create(control) as unknown },
    { toolCallId: '' }, { toolName: undefined },
  ])('rejects malformed or mismatched controls %j', (change) => {
    expect(restore(source(change))).not.toHaveProperty('runtimeTermination');
  });
  it.each(['user', 'assistant', 'tool'] as const)('does not interpret %s content or metadata as a tool termination', (role) => {
    expect(restore(source({ role, content: JSON.stringify(control), metadata: { runtimeTermination: control } }))).not.toHaveProperty('runtimeTermination');
  });
  it('does not mutate stored data and drops unknown control fields', () => {
    const message = source({ runtimeTermination: { ...control, secret: 'must not propagate' } });
    const before = JSON.stringify(message);
    expect(restore(message)).toMatchObject({ runtimeTermination: control });
    expect(restore(message)).not.toHaveProperty('runtimeTermination.secret');
    expect(JSON.stringify(message)).toBe(before);
  });
});
