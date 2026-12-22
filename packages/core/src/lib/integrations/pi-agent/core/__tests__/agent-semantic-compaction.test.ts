// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentTool } from '@originos/pi-agent-adapter';
import {
  streamSimple, type AssistantMessage, type AssistantMessageEventStream, type Message, type Model,
} from '@originos/pi-agent-adapter/ai';
import { CONTEXT_TOO_LARGE } from '../../context-budget';
import { estimateTokens } from '../../token-usage';
import { OriginOSAgent } from '../agent';

// Exercise Pi's actual dispatch, tool continuation, retry and abort paths.
vi.unmock('@originos/pi-agent-adapter');

const model: Model<'openai-completions'> & { apiKey: string } = {
  api: 'openai-completions', id: 'first', name: 'test', provider: 'test', baseUrl: 'https://example.test',
  input: ['text'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_000, maxTokens: 4_096, apiKey: 'PRIVATE-key',
};
const decision = 'DECISION-A 根据离线要求采用本地文件';
const summary = 'HANDOFF-A 已选本地文件以便离线使用';
const question = 'CURRENT-QUESTION 为什么这样选？';
const bulk = 'x'.repeat(80_000);
const text = (value: string) => ({ type: 'text' as const, text: value });
const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
const call = (id: string) => ({ type: 'toolCall' as const, name: 'inspect', id, arguments: { key: 'PRIVATE-arg' } });
const execute = vi.fn<Parameters<AgentTool['execute']>, ReturnType<AgentTool['execute']>>();
const tool: AgentTool = {
  name: 'inspect', label: 'inspect', description: 'inspect evidence', execute,
  parameters: { type: 'object', properties: { key: { type: 'string' } } },
};

function reply(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 2, content, stopReason,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
    ...(stopReason === 'error' ? { errorMessage: '400 context_length_exceeded PRIVATE-error' } : {}),
  };
}

function stream(result: AssistantMessage | Promise<AssistantMessage>): AssistantMessageEventStream {
  return {
    async *[Symbol.asyncIterator]() {
      const message = await result;
      const reason = message.stopReason;
      if (reason === 'error' || reason === 'aborted') yield { type: 'error', reason, error: message };
      else yield { type: 'done', reason, message };
    },
    result: async () => result,
  } as unknown as AssistantMessageEventStream;
}

function trace(id: string, value: string, isError = false): [AssistantMessage, Extract<Message, { role: 'toolResult' }>] {
  return [
    reply([call(id)], 'toolUse'),
    { role: 'toolResult', toolCallId: id, toolName: tool.name, content: [text(value)], isError, timestamp: 3,
      details: { secret: 'PRIVATE-details' } },
  ];
}

const recent = [user('最近的任务'), reply([text('已核对目录')])];
const history = (choice = decision) => [user(choice), reply([text(bulk)]), ...recent];
const send = vi.mocked(streamSimple);
type StreamArgs = Parameters<typeof streamSimple>;
const summarize = vi.fn<StreamArgs, AssistantMessageEventStream>();
const main = vi.fn<StreamArgs, AssistantMessageEventStream>();

function expectRedactedLogs() {
  const logs = [console.info, console.warn, console.error].map(method => vi.mocked(method).mock.calls);
  expect(JSON.stringify(logs)).not.toMatch(/PRIVATE-|DECISION-A|HANDOFF-A|CURRENT-QUESTION/);
}

describe('OriginOSAgent semantic compaction with real Pi', () => {
  let agent: OriginOSAgent;
  beforeEach(() => {
    for (const method of ['info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    execute.mockResolvedValue({ content: [text('checked')], details: {} });
    summarize.mockImplementation(() => stream(reply([text(summary)])));
    main.mockImplementation(() => stream(reply([text('completed')])));
    send.mockImplementation((...args: StreamArgs) => (args[1].tools?.length ? main : summarize)(...args));
    agent = new OriginOSAgent({
      model, sessionId: 'semantic-test', tools: [tool], systemPrompt: 'PRIVATE-system',
      sessionContext: 'PRIVATE-session', turnContextProvider: async () => 'PRIVATE-recall',
    });
  });
  afterEach(() => agent.destroy());

  it('passes only eligible old text to the same model and keeps the handoff before the current request', async () => {
    const old = trace('old', 'PRIVATE-receipt');
    old[1].content.push({ type: 'image', data: 'PRIVATE-image', mimeType: 'image/png' });
    const protectedGroups = [user('不要重复写入'), ...trace('failed', '未找到目录', true), ...trace('latest', '已读取')];
    const original = [
      user(decision), reply([{ type: 'thinking', thinking: 'PRIVATE-thought' }, text('收到')]),
      user('[Internal Context Recovery] PRIVATE-internal'), ...old, ...protectedGroups,
      reply([text(bulk)]), ...recent,
    ];
    agent.replaceMessages(structuredClone(original));
    const events: AgentEvent[] = [];
    agent.subscribe(event => events.push(event));
    await agent.prompt(question);

    expect(main).toHaveBeenCalledTimes(1);
    const [, request] = main.mock.calls[0]!;
    expect(request.systemPrompt).toBe('PRIVATE-system');
    const messages = request.messages;
    expect(JSON.stringify(messages.at(-1)!.content)).toContain(question);
    expect(JSON.stringify(messages)).not.toContain(decision);
    expect(messages).toEqual(expect.arrayContaining([...protectedGroups, ...recent]));
    const diagnostic = agent.getContextBudgetDiagnostic()!;
    expect(diagnostic.retainedTokens).toBeLessThan(diagnostic.budget.limit);
    expect(diagnostic.retainedTokens).toBeGreaterThanOrEqual(
      messages.reduce((sum, message) => sum + estimateTokens(message.content), 0),
    );

    const state = await agent.getSessionState();
    expect(state.messages).toHaveLength(original.length + 2);
    expect(state.messages.slice(0, original.length)).toEqual(original);
    expect(events.filter(event => event.type === 'agent_end')).toHaveLength(1);
    expect(JSON.stringify([state, events, diagnostic])).not.toContain(summary);
    expectRedactedLogs();

    expect(summarize).toHaveBeenCalledTimes(1);
    const [usedModel, source, options] = summarize.mock.calls[0]!;
    expect(usedModel.id).toBe(model.id);
    expect(options?.apiKey).toBe(model.apiKey);
    const outputLimit = options?.maxTokens ?? usedModel.maxTokens;
    expect(outputLimit).toBeGreaterThan(0);
    expect(estimateTokens(JSON.stringify(source)) + outputLimit).toBeLessThan(model.contextWindow);
    expect(JSON.stringify(source.messages)).toContain(decision);
    expect(JSON.stringify(source)).not.toMatch(/PRIVATE-|CURRENT-QUESTION|不要重复写入|已核对目录/);
    const handoff = messages.findIndex(message => JSON.stringify(message.content).includes(summary));
    expect(handoff).toBeGreaterThanOrEqual(0);
    expect(handoff).toBeLessThan(messages.length - 1);
    expect(JSON.stringify(messages[handoff]!.content)).toMatch(/信任|可信|参考|trust|reference/iu);
  });

  it('reuses the covered prefix during a tool continuation and a short follow-up', async () => {
    agent.replaceMessages(history());
    main.mockReturnValueOnce(stream(reply([call('live')], 'toolUse')));
    await agent.prompt(question);
    await agent.prompt('再确认一次');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(main).toHaveBeenCalledTimes(3);
    expect(main.mock.calls[1]![1].messages.at(-1)).toMatchObject({
      role: 'toolResult', toolCallId: 'live', isError: false, content: [text('checked')],
    });
    expect(summarize).toHaveBeenCalledTimes(1);
    for (const [, request] of main.mock.calls) {
      expect(JSON.stringify(request.messages).split(summary)).toHaveLength(2);
    }
  });

  it('keeps the task contract on the main request only, including during tool continuation', async () => {
    const contract = user('[Internal Task Runtime] PRIVATE-contract');
    agent.replaceMessages(history());
    main.mockReturnValueOnce(stream(reply([call('task-read')], 'toolUse')));
    await agent.prompt([contract, user(question)], undefined, {
      completionPolicy: 'task_runtime', internalMessageIndexes: [0],
    });

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(summarize.mock.calls[0]![1])).not.toContain('PRIVATE-contract');
    expect(main).toHaveBeenCalledTimes(2);
    for (const [, request] of main.mock.calls) {
      const i = request.messages.findIndex(message => message.content === question);
      expect(i).toBeGreaterThan(0);
      expect(request.messages.slice(0, i)).toContainEqual(contract);
      expect(JSON.stringify(request.messages[i - 1])).toContain(summary);
    }
    expect(JSON.stringify(await agent.getSessionState())).not.toMatch(/PRIVATE-contract|HANDOFF-A/);
  });

  it('uses rules on explicit continue and summarizes on the following new prompt', async () => {
    agent.replaceMessages([...history(), user(question)]);
    await agent.continue();
    expect(main).toHaveBeenCalledTimes(1);
    expect(main.mock.calls[0]![1].messages.at(-1)).toEqual(user(question));
    expect(summarize).not.toHaveBeenCalled();
    await agent.prompt('继续核对');
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(main.mock.calls[1]![1].messages)).toContain(summary);
  });

  it.each([
    { hidden: true }, { internal: true }, { recoveryOnly: true }, { visibility: 'internal' },
  ])('excludes assistant text marked %j from the summary after session restore', async metadata => {
    agent.replacePersistedMessages([
      user(decision),
      { role: 'assistant', content: 'PRIVATE-restore', metadata, timestamp: 2 },
      user('选择的理由是什么？'),
      { role: 'assistant', content: '离线可用', metadata: { hidden: false }, timestamp: 3 },
      user(bulk), { role: 'assistant', content: '旧回答', timestamp: 4 },
      user('最近的任务'), { role: 'assistant', content: '已核对目录', metadata: { note: 'PRIVATE-note' }, timestamp: 5 },
    ]);
    await agent.prompt(question);
    expect(summarize).toHaveBeenCalledTimes(1);
    const source = JSON.stringify(summarize.mock.calls[0]![1].messages);
    expect(source).toContain(decision);
    expect(source).toContain('离线可用');
    expect(source).not.toContain('PRIVATE-');
    expect(main).toHaveBeenCalledTimes(1);
    const request = JSON.stringify(main.mock.calls[0]![1].messages);
    expect(request).toContain('已核对目录');
    expect(request).not.toContain('PRIVATE-note');
  });

  it.each(['model', 'replace', 'restore'])('invalidates the handoff on %s without summarizing it again', async change => {
    agent.replaceMessages(history());
    await agent.prompt(question);
    const next = change === 'model' ? decision : 'DECISION-B 根据共享要求采用云端文件';
    if (change === 'model') agent.setModel({ ...model, id: 'second' });
    if (change === 'replace') agent.replaceMessages(history(next));
    if (change === 'restore') {
      agent.clearMessages();
      agent.replacePersistedMessages([
        user(next), { role: 'assistant', content: bulk, timestamp: 2 },
        user('最近的任务'), { role: 'assistant', content: '已核对目录', timestamp: 3 },
      ]);
    }
    summarize.mockReturnValueOnce(stream(reply([text('HANDOFF-B')])));
    await agent.prompt('继续');
    expect(summarize).toHaveBeenCalledTimes(2);
    const [secondModel, source] = summarize.mock.calls[1]!;
    expect(secondModel.id).toBe(change === 'model' ? 'second' : model.id);
    expect(JSON.stringify(source.messages)).toContain(next);
    expect(JSON.stringify(source)).not.toContain(summary);
    const request = JSON.stringify(main.mock.calls[1]![1].messages);
    expect(request).toContain('HANDOFF-B');
    expect(request).not.toContain(summary);
  });

  it.each(['error', 'timeout', 'empty', 'tool', 'exception'])('falls back safely on summary failure (%s)', async kind => {
    agent.replaceMessages(history());
    summarize.mockImplementationOnce(() => {
      if (kind === 'exception') throw new Error('PRIVATE-exception');
      if (kind === 'error') return stream(reply([], 'error'));
      if (kind === 'timeout') return stream({ ...reply([], 'aborted'), errorMessage: 'PRIVATE-timeout' });
      if (kind === 'empty') return stream(reply([text('  ')]));
      return stream(reply([text(summary), call('injected-operation')], 'toolUse'));
    });
    await agent.prompt(question);
    expect(main).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    const request = JSON.stringify(main.mock.calls[0]![1].messages);
    expect(request).toContain(question);
    expect(request).not.toMatch(/DECISION-A|HANDOFF-A|injected-operation|PRIVATE-(error|timeout|exception)/);
    expectRedactedLogs();
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('never summarizes twice or retries a second overflow under pressure', async () => {
    agent.replaceMessages(history());
    main.mockImplementation(() => stream(reply([], 'error')));
    await expect(agent.prompt(question)).rejects.toThrow(CONTEXT_TOO_LARGE);
    expect(main).toHaveBeenCalledTimes(2);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(agent.getContextBudgetDiagnostic()?.retryCount).toBe(1);
  });

  it('skips compaction for short chat, a large receipt, and history dropped only on retry', async () => {
    await agent.prompt('hello');
    agent.replaceMessages([user('inspect'), ...trace('large', bulk)]);
    await agent.prompt(question);
    expect(agent.getContextBudgetDiagnostic()?.oversizedToolResults).toBe(1);
    agent.replaceMessages([user(decision), reply([text(bulk.slice(0, 32_000))]), ...recent]);
    main.mockReturnValueOnce(stream(reply([], 'error')));
    await agent.prompt(question);
    expect(main).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(main.mock.calls[2]![1].messages)).toContain(decision);
    expect(JSON.stringify(main.mock.calls[3]![1].messages)).not.toContain(decision);
    expect(summarize).not.toHaveBeenCalled();
  });

  it('blocks locally when the current question alone exceeds the window', async () => {
    agent.replaceMessages(history());
    await expect(agent.prompt(bulk)).rejects.toThrow(CONTEXT_TOO_LARGE);
    expect(send).not.toHaveBeenCalled();
  });

  it('propagates cancellation during compaction and ignores a late success', async () => {
    agent.replaceMessages(history());
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<AssistantMessage>();
    summarize.mockImplementationOnce(() => {
      started.resolve();
      return stream(late.promise);
    });
    const turn = agent.prompt(question);
    await Promise.race([started.promise, turn]);
    agent.abort();
    late.resolve(reply([text(summary)]));
    await turn;
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(summarize.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect(main).not.toHaveBeenCalled();
    expect(JSON.stringify(await agent.getSessionState())).not.toContain(summary);
    summarize.mockReturnValueOnce(stream(reply([text('FRESH-HANDOFF')])));
    await agent.prompt('继续');
    expect(main).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(main.mock.calls[0]![1].messages)).not.toContain(summary);
  });
});
