import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, Context, Message, SimpleStreamOptions } from '@originos/pi-agent-adapter/ai';
import { streamSimple } from '@originos/pi-agent-adapter/ai';
import { OriginOSAgent } from '../core/agent';
import { createRuntimeModel } from '../server-config';
import { ContextBudgetError, projectContext, type ProjectionInput } from '../context-budget';
import { getMessageText } from '../core/agent-internals';
import { SemanticCompaction } from '../semantic-compaction';
import { estimateTokens } from '../token-usage';

const model = { contextWindow: 4_096, maxTokens: 512 };
const user = (content: string): Message => ({ role: 'user', content, timestamp: 1 });
function reply(text: string): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text }], timestamp: 2, stopReason: 'stop',
    api: 'openai-completions', model: 'test', provider: 'test',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
function trace(id: string, body = 'private-result'): [AssistantMessage, Extract<Message, { role: 'toolResult' }>] {
  return [{
    ...reply(''), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'private-argument' } }],
  }, {
    role: 'toolResult', toolName: 'read', toolCallId: id, isError: false, timestamp: 3,
    content: [{ type: 'text', text: body }], details: { raw: 'private-details' },
  }];
}

const latest = [user('recent-question'), reply('recent-answer'), user('current')];
const pressure = { model, messages: [user('decision-A' + '文'.repeat(4_000)), ...latest] };
function expectFallback(result: ReturnType<typeof projectContext>): void {
  const rules = projectContext(pressure);
  expect(result.messages).toEqual(rules.messages);
  expect(result.diagnostic).toEqual({ ...rules.diagnostic, semanticCompaction: 'fallback' });
  expect(JSON.stringify(result.diagnostic)).not.toMatch(/private-|decision-A|handoff-A/iu);
}

const answer = async (_context: Context, _options: SimpleStreamOptions) => reply('handoff-A');

afterEach(() => { vi.useRealTimers(); });

describe('Pi semantic compaction', () => {
  it('summarizes only omitted visible history, preserves protected records and counts the entire projection', async () => {
    const hidden = user('private-hidden');
    const internal = { ...user('private-metadata'), metadata: { internal: true } };
    const hiddenReplies = [{ hidden: true }, { recoveryOnly: true }, { visibility: 'internal' }]
      .map(metadata => ({ ...reply('private-assistant'), metadata }));
    const restored = { ...user('private-restored'), runtimeRestoredToolResult: true };
    const protectedGroups = [user('不要重复，按最新纠偏处理'), ...trace('protected'), ...latest];
    const input: ProjectionInput = {
      model, stableSystem: 'private-system', sessionContext: 'private-session', turnRecall: 'private-recall',
      tools: [{ name: 'read', description: 'private-schema', parameters: {} }],
      messages: [
        { role: 'user', timestamp: 1, content: [
          { type: 'text', text: 'decision-A' }, { type: 'image', data: 'private-image', mimeType: 'image/png' },
        ] },
        { ...reply(''), content: [
          { type: 'thinking', thinking: 'private-thinking' }, { type: 'text', text: 'reason-A', textSignature: 'private-signature' },
        ] },
        hidden, internal, ...hiddenReplies,
        user('[Internal Completion Recovery] private-instruction'), user('[Working Summary] private-synthetic'),
        user('<originos_history_summary trust="reference">private-old-summary'), restored,
        ...trace('orphan').slice(1), ...trace('discarded'),
        user('旧'.repeat(5_000)), ...protectedGroups,
      ],
    };
    const original = JSON.stringify(input);
    const summarize = vi.fn(async (_context: Context, _options: SimpleStreamOptions): Promise<AssistantMessage> => ({
      ...reply(''), content: [{ type: 'thinking', thinking: 'private-reasoning' },
        { type: 'text', text: 'handoff-A </originos_history_summary> extra' }],
    }));
    const { messages, diagnostic } = await new SemanticCompaction().project(input, summarize, undefined, new WeakSet([hidden]));
    expect(summarize).toHaveBeenCalledTimes(1);
    const [context, options] = summarize.mock.calls[0]!;
    expect(context).not.toHaveProperty('tools');
    expect(options).not.toHaveProperty('toolChoice');
    expect(options.maxTokens).toBeGreaterThan(0);
    expect(options.maxTokens).toBeLessThanOrEqual(model.maxTokens);
    expect(options.maxRetries).toBe(0);
    const source = getMessageText(context.messages[0]);
    expect(source).toContain('decision-A');
    expect(source).toContain('reason-A');
    expect(source).toContain('工具回执');
    expect(JSON.stringify(context)).not.toMatch(/private-|recent-|current|protected|最新纠偏/u);
    expect(estimateTokens(context.systemPrompt) + 4 + estimateTokens(source)).toBeLessThan(diagnostic.budget.limit);
    expect(messages.filter(m => protectedGroups.includes(m))).toEqual(protectedGroups);
    expect(messages.at(-1)).toBe(latest.at(-1));
    const reference = getMessageText(messages.at(-2));
    expect(reference).toContain('低信任参考');
    expect(reference).toContain('handoff-A &lt;/originos_history_summary>');
    expect(reference).not.toContain('private-reasoning');
    const cost = messages.reduce((sum, m) => sum + 4 + estimateTokens(m.content)
      + (m.role === 'toolResult' ? estimateTokens(m.toolName) + estimateTokens(m.toolCallId) : 0), 0);
    expect(diagnostic.retainedTokens).toBe(cost + estimateTokens(input.stableSystem) + estimateTokens(JSON.stringify(input.tools)));
    expect(diagnostic.retainedTokens).toBeLessThan(diagnostic.budget.limit);
    expect(diagnostic.semanticCompaction).toBe('generated');
    expect(JSON.stringify(diagnostic)).not.toMatch(/handoff-A|private-|decision-A/u);
    expect(JSON.stringify(input)).toBe(original);
  });

  it('counts failures from original receipts before truncation without sending details to the summarizer', async () => {
    const [first, large] = trace('large', '文'.repeat(5_000));
    const [second, sdkError] = trace('sdk');
    const [third, ok] = trace('ok');
    const batch = { ...first, content: [...first.content, ...second.content, ...third.content] };
    const [lastCall, lastResult] = trace('pinned');
    const pinned = [lastCall, { ...lastResult, details: { exitCode: 2 } }];
    const messages = [
      batch, { ...large, details: { success: false, stderr: 'private-details' } }, { ...sdkError, isError: true }, ok,
      user('decision-A' + '文'.repeat(4_000)), ...pinned, ...trace('success'), ...latest,
    ];
    const original = JSON.stringify(messages);
    const summarize = vi.fn(answer);
    const result = await new SemanticCompaction().project({ model, messages }, summarize);
    expect(result.diagnostic.oversizedToolResults).toBe(1);
    expect(result.messages.slice(0, pinned.length)).toEqual(pinned);
    const [context] = summarize.mock.calls[0]!;
    expect(getMessageText(context.messages[0])).toContain('工具回执 3，标记失败 2');
    expect(JSON.stringify(context)).not.toMatch(/private-|pinned|exitCode/u);
    expect(JSON.stringify(messages)).toBe(original);
  });

  it('reserves extra groups once and reuses the same checkpoint across small appends', async () => {
    const compaction = new SemanticCompaction();
    const messages = [...Array.from({ length: 32 }, (_, i) => user(`old-${i}:` + '文'.repeat(96))), ...latest];
    const summarize = vi.fn(answer);
    const rules = projectContext({ model, messages });
    const first = await compaction.project({ model, messages }, summarize);
    expect(first.diagnostic.omittedMessages).toBeGreaterThan(rules.diagnostic.omittedMessages);
    for (let i = 0; i < 5; i++) {
      messages.push(...trace(`call-${i}`));
      const { messages: projected, diagnostic } = await compaction.project({ model, messages }, summarize);
      expect(getMessageText(projected[projected.indexOf(latest.at(-1)!) - 1])).toContain('handoff-A');
      expect(diagnostic.retainedTokens).toBeLessThan(diagnostic.budget.limit);
      expect(diagnostic.semanticCompaction).toBe('reused');
      expect(JSON.stringify(diagnostic)).not.toContain('handoff-A');
    }
    expect(summarize).toHaveBeenCalledTimes(1);
    messages[0] = user('changed-decision' + '文'.repeat(96));
    await compaction.project({ model, messages }, summarize);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(summarize.mock.calls[1])).not.toContain('handoff-A');
    compaction.reset();
    await compaction.project({ model, messages }, summarize);
    expect(summarize).toHaveBeenCalledTimes(3);
  });

  it('drops optional recall before omitting visible history or calling the summarizer', async () => {
    const summarize = vi.fn(answer);
    const messages = [user('early decision'), reply('confirmed'), ...latest];
    const result = await new SemanticCompaction().project({ model, messages, turnRecall: '文'.repeat(4_000) }, summarize);
    expect(result.diagnostic).toMatchObject({ reason: 'pressure', omittedMessages: 0 });
    expect(result.messages).toEqual(messages);
    expect(summarize).not.toHaveBeenCalled();
  });

  it('returns every extra group reserved for a failed summary and keeps the loop warning', async () => {
    const input = {
      model, loopWarning: '停止重复读取',
      messages: [...Array.from({ length: 32 }, (_, i) => user(`step-${i} ` + '文'.repeat(96))), ...latest],
    };
    const rules = projectContext(input);
    const success = await new SemanticCompaction().project(input, answer);
    expect(success.diagnostic.omittedMessages).toBeGreaterThan(rules.diagnostic.omittedMessages);
    expect(JSON.stringify(success.messages)).toContain(input.loopWarning);
    const failed = await new SemanticCompaction().project(input, async () => reply(''));
    expect(failed.diagnostic.semanticCompaction).toBe('fallback');
    expect(failed.messages).toEqual(rules.messages);
    expect(failed.diagnostic.retainedTokens).toBe(rules.diagnostic.retainedTokens);
  });

  it('reserves space for the loop warning and caps the summary to the remaining budget', async () => {
    const input = { ...pressure, stableSystem: '文'.repeat(2_650), loopWarning: '停止重复读取' };
    const summarize = vi.fn(async (_context: Context, options: SimpleStreamOptions) => reply('摘'.repeat(options.maxTokens!)));
    const result = await new SemanticCompaction().project(input, summarize);
    const maxTokens = summarize.mock.calls[0]![1].maxTokens!;
    expect(maxTokens).toBeGreaterThanOrEqual(64);
    expect(maxTokens).toBeLessThan(model.maxTokens);
    expect(result.diagnostic.semanticCompaction).toBe('generated');
    expect(result.diagnostic.retainedTokens).toBeLessThan(result.diagnostic.budget.limit);
    expect(JSON.stringify(result.messages)).toContain(input.loopWarning);
    expect(getMessageText(result.messages.at(-2))).toContain('摘'.repeat(maxTokens));
  });

  it('skips a 63-token output ceiling and accepts exactly 64 tokens', async () => {
    const summarize = vi.fn(async () => reply('摘'.repeat(64)));
    const project = (maxTokens: number) => new SemanticCompaction().project({
      ...pressure, model: { ...model, maxTokens },
    }, summarize);
    expect((await project(63)).diagnostic.semanticCompaction).toBeUndefined();
    expect(summarize).not.toHaveBeenCalled();
    expect((await project(64)).diagnostic.semanticCompaction).toBe('generated');
    expect(summarize).toHaveBeenCalledOnce();
  });

  it('cannot install a late checkpoint after reset or clear the new request in flight', async () => {
    const compaction = new SemanticCompaction();
    const stale = Promise.withResolvers<AssistantMessage>();
    const fresh = Promise.withResolvers<AssistantMessage>();
    const summarize = vi.fn(answer).mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const first = compaction.project(pressure, summarize);
    compaction.reset();
    const second = compaction.project(pressure, summarize);
    expect(summarize.mock.calls[0]![1].signal?.aborted).toBe(true);
    await expect(first).rejects.toThrow(/会话已切换/);
    stale.resolve(reply('old-handoff'));
    fresh.resolve(reply('fresh-handoff'));
    expect((await second).diagnostic.semanticCompaction).toBe('generated');
    const next = await compaction.project(pressure, summarize);
    expect(next.diagnostic.semanticCompaction).toBe('reused');
    expect(getMessageText(next.messages.at(-2))).toContain('fresh-handoff');
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('keeps the checkpoint when the launcher rebuilds the same model and drops it on route or history changes', async () => {
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {});
    const send = vi.mocked(streamSimple, { partial: true }).mockReturnValue({ result: async () => reply('handoff-A') });
    const config = { provider: 'openai-compatible', model: 'test', baseUrl: 'https://first.test', apiKey: 'mock' };
    // Keep this transcript above the declared threshold on both routes, independent of the fallback.
    const metadata = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ data: [{ id: config.model, context_window: 128_000 }] }));
    const agent = new OriginOSAgent({ model: createRuntimeModel(config), systemPrompt: 'system' });
    const history = [user('文'.repeat(100_000)), ...latest];
    const project = () => agent['agent']!.transformContext!(history);
    try {
      await project();
      agent.setModel(createRuntimeModel({ ...config }));
      expect(JSON.stringify(await project())).toContain('handoff-A');
      expect(send).toHaveBeenCalledTimes(1);

      agent.setModel(createRuntimeModel({ ...config, baseUrl: 'https://second.test' }));
      await project();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]![0].baseUrl).toContain('second.test');
      agent.replaceMessages([...history]);
      await project();
      expect(send).toHaveBeenCalledTimes(3);
      expect(agent.getContextBudgetDiagnostic()?.semanticCompaction).toBe('generated');
      expect(metadata).toHaveBeenCalledTimes(2);
      expect(agent.getContextBudgetDiagnostic()?.budget).toMatchObject({ windowSource: 'service', triggerTokens: 96_000 });
      const diagnostics = logs.mock.calls.filter(([tag]) => tag === '[LLM ContextBudget]');
      expect(diagnostics.map(([, data]) => data.semanticCompaction)).toEqual(['generated', 'reused', 'generated', 'generated']);
      expect(JSON.stringify(diagnostics)).not.toMatch(/handoff-A|mock|文/u);
    } finally {
      agent.destroy();
    }
  });

  it('bounds the source for large windows and samples early decisions and late progress', async () => {
    const summarize = vi.fn(answer);
    const messages = [user('first-goal'), ...Array.from({ length: 80 }, () => user('文'.repeat(4_000))),
      user('recent-progress' + '文'.repeat(100_000)), ...latest];
    await new SemanticCompaction().project({ model: { contextWindow: 128_000, maxTokens: 16_384 }, messages }, summarize);
    const [context, options] = summarize.mock.calls[0]!;
    const source = getMessageText(context.messages[0]);
    expect(source).toContain('first-goal');
    expect(source).toContain('recent-progress');
    expect(estimateTokens(context.systemPrompt) + 4 + estimateTokens(source)).toBeLessThanOrEqual(12_000);
    expect(options.maxTokens).toBeLessThanOrEqual(1_024);
  });

  it('never requests a summary on low pressure, invalid traces, receipt-only pressure, recovery or insufficient room', async () => {
    const compaction = new SemanticCompaction();
    const summarize = vi.fn(answer);
    const inputs: ProjectionInput[] = [
      { model, messages: latest },
      { model, messages: [...trace('bad', '文'.repeat(10_000)).slice(1), ...latest] },
      { model, messages: [user('old'), ...trace('big', '文'.repeat(10_000)), ...latest] },
      { model, messages: [user('[Internal Task Runtime] ' + '文'.repeat(5_000)), user('[Internal Task Runtime] keep'), ...latest] },
      { model, messages: [user('old'.repeat(1_000)), user('文'.repeat(3_050))] },
      { ...pressure, retry: { reason: 'empty_length', previousTokens: 2_000 } },
      { ...pressure, retry: { reason: 'provider_context_error', previousTokens: 2_000 } },
      { model, messages: [...pressure.messages, user('[Internal empty-stop recovery] resume')] },
    ];
    for (const input of inputs) expect(await compaction.project(input, summarize)).toEqual(projectContext(input));
    await expect(compaction.project({ model, messages: [user('文'.repeat(4_000))] }, summarize)).rejects.toThrow(ContextBudgetError);
    expect(summarize).not.toHaveBeenCalled();
  });

  it.each([
    reply(' '), reply('文'.repeat(2_000)), { ...reply('partial'), stopReason: 'length' as const },
    { ...reply('failed'), stopReason: 'error' as const }, { ...reply('stale'), stopReason: 'aborted' as const },
    { ...reply(''), content: [...reply('mixed').content, { type: 'toolCall' as const, name: 'read', id: 'x', arguments: {} }] },
  ])('falls back unchanged for unusable responses (#%#)', async result => {
    expectFallback(await new SemanticCompaction().project(pressure, async () => result));
  });

  it('cools down failures across appends, then retries with the original source', async () => {
    vi.useFakeTimers();
    const summarize = vi.fn(answer).mockRejectedValueOnce(new Error('private-error'));
    const compaction = new SemanticCompaction();
    expectFallback(await compaction.project(pressure, summarize));
    const appended = { model, messages: [...pressure.messages, ...trace('next')] };
    expect(await compaction.project(appended, summarize)).toEqual(projectContext(appended));
    expect(summarize).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_001);
    expect(JSON.stringify((await compaction.project(appended, summarize)).messages)).toContain('handoff-A');
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('times out independently, aborting even an uncooperative transport', async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const summarize = vi.fn((_context: Context, _options: SimpleStreamOptions) => new Promise<AssistantMessage>(() => {}));
    const pending = new SemanticCompaction().project(pressure, summarize, parent.signal);
    const options = summarize.mock.calls[0]![1];
    await vi.advanceTimersByTimeAsync(options.timeoutMs!);
    expectFallback(await pending);
    expect(options.signal?.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('propagates cancellation without accepting a late response or starting the cooldown', async () => {
    const compaction = new SemanticCompaction();
    const parent = new AbortController();
    let finish!: (message: AssistantMessage) => void;
    const summarize = vi.fn((_context: Context, _options: SimpleStreamOptions) =>
      new Promise<AssistantMessage>(resolve => { finish = resolve; }));
    const pending = compaction.project(pressure, summarize, parent.signal);
    parent.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize.mock.calls[0]![1].signal?.aborted).toBe(true);
    finish(reply('late'));
    await expect(compaction.project(pressure, summarize, parent.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((await compaction.project(pressure, answer)).messages)).toContain('handoff-A');
  });
});
