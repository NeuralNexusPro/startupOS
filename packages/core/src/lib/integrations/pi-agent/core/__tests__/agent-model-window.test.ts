// @vitest-environment node
import { setImmediate } from 'node:timers/promises';

import {
  completeSimple, getModel, streamSimple, type AssistantMessage, type AssistantMessageEventStream,
} from '@originos/pi-agent-adapter/ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONTEXT_TOO_LARGE, type ContextBudgetDiagnostic } from '../../context-budget';
import { createRuntimeModel } from '../../server-config';
import { OriginOSAgent } from '../agent';

import type { AgentTool } from '@originos/pi-agent-adapter';

// Keep Pi's real loop, tool execution and local registry. Both network boundaries are mocked.
vi.unmock('@originos/pi-agent-adapter');

const gateway = 'https://gateway.test/PRIVATE-tenant/v1';
const key = 'PRIVATE-key-a';
const maxTokens = 16_384;
const metadata = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
const send = vi.mocked(streamSimple);
const agents: OriginOSAgent[] = [];
const logs: unknown[][] = [];

type RuntimeModel = ReturnType<typeof createRuntimeModel>;
type Dispatch = { id: string; diagnostic: ContextBudgetDiagnostic | undefined };
type ExpectedBudget = Pick<ContextBudgetDiagnostic['budget'],
  'contextWindow' | 'triggerTokens' | 'fallbackWindow' | 'maxOutputTokens'>;

function runtimeModel(model: string, baseUrl = gateway, apiKey = key): RuntimeModel {
  return createRuntimeModel({ provider: 'openai-compatible', baseUrl, model, apiKey, maxTokens });
}

function session(model: RuntimeModel, tools: AgentTool[] = []): OriginOSAgent {
  const agent = new OriginOSAgent({
    model, tools, sessionId: `window-${agents.length}`, systemPrompt: 'PRIVATE-policy',
    completionGuardEnabled: false,
  });
  agents.push(agent);
  return agent;
}

function listing(...data: Record<string, unknown>[]): Response {
  return Response.json({ data });
}

function requests(): Request[] {
  return metadata.mock.calls.map(([input, init]) => new Request(input, init));
}

function budget(contextWindow: number, triggerTokens: number, fallbackWindow = false): ExpectedBudget {
  return { contextWindow, triggerTokens, fallbackWindow, maxOutputTokens: maxTokens };
}

type Stop = 'stop' | 'toolUse' | 'error';

function reply(model: Parameters<typeof streamSimple>[0], stopReason: Stop = 'stop'): AssistantMessageEventStream {
  const content: AssistantMessage['content'] = [];
  if (stopReason === 'toolUse') {
    content.push({ type: 'toolCall', id: 'call-1', name: 'inspect', arguments: {} });
  } else if (stopReason === 'stop') {
    content.push({ type: 'text', text: 'completed' });
  }
  const message: AssistantMessage = {
    api: model.api, provider: model.provider, model: model.id, role: 'assistant', stopReason, timestamp: Date.now(),
    content,
    ...(stopReason === 'error' ? { errorMessage: '400 context_length_exceeded' } : {}),
    usage: { input: 10, output: 1, totalTokens: 11, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  return {
    async *[Symbol.asyncIterator]() {
      if (stopReason === 'error') {
        yield { type: 'error', reason: stopReason, error: message };
      } else {
        yield { type: 'done', reason: stopReason, message };
      }
    },
    result: async () => message,
  } as unknown as AssistantMessageEventStream;
}

// A final diagnostic alone would miss an incorrect first projection or tool continuation.
function observeDispatches(agent: OriginOSAgent, ...stops: Stop[]): Dispatch[] {
  const calls: Dispatch[] = [];
  send.mockImplementation(model => {
    calls.push({ id: model.id, diagnostic: agent.getContextBudgetDiagnostic() });
    return reply(model, stops.shift());
  });
  return calls;
}

function expectRedacted(agent: OriginOSAgent): void {
  expect(JSON.stringify(logs)).not.toContain('PRIVATE-');
  expect(JSON.stringify(agent.getContextBudgetDiagnostic())).not.toMatch(/PRIVATE-|gateway\.test/);
}

describe('OriginOSAgent model windows with real Pi', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', metadata);
    logs.length = 0;
    for (const method of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args); });
    }
    const registry = await vi.importActual<typeof import('@originos/pi-agent-adapter/ai')>('@originos/pi-agent-adapter/ai');
    vi.mocked(getModel).mockImplementation(registry.getModel);
    send.mockImplementation(model => reply(model));
  });

  afterEach(() => {
    for (const agent of agents.splice(0)) {
      agent.destroy();
    }
    vi.unstubAllGlobals();
  });

  it('uses exact IDs and the gateway prefix before the first dispatch of each model', async () => {
    metadata.mockImplementation(async () => listing(
      { id: 'org/model-preview', context_window: 32_000, description: 'PRIVATE-list' },
      { id: 'ORG/MODEL', context_length: 100_000 },
      { id: 'org/model-mini', context_length: 272_000 },
      { id: 'org/model', context_window: 1_000_000 },
    ));
    const agent = session(runtimeModel('org/model'));
    const calls = observeDispatches(agent);
    await agent.prompt('PRIVATE-question');
    agent.setModel(runtimeModel('org/model-mini'));
    await agent.prompt('PRIVATE-next');

    expect(calls).toMatchObject([
      { id: 'org/model', diagnostic: { budget: budget(1_000_000, 750_000) } },
      { id: 'org/model-mini', diagnostic: { budget: budget(272_000, 204_000) } },
    ]);
    expect(send.mock.calls.map(([model]) => model.maxTokens)).toEqual([maxTokens, maxTokens]);
    expect(metadata).toHaveBeenCalled();
    for (const request of requests()) {
      expect(request).toMatchObject({ url: `${gateway}/models`, method: 'GET', body: null });
      expect(request.headers.get('authorization')).toBe(`Bearer ${key}`);
      expect(JSON.stringify([...request.headers])).not.toMatch(/PRIVATE-(policy|question|next)/);
      expect(request.redirect).not.toBe('follow');
    }
    expectRedacted(agent);
  });

  it('isolates the same ID across the official API, gateway hosts and path prefixes', async () => {
    const otherHost = 'https://other.test/PRIVATE-tenant/v1';
    const otherPath = 'https://other.test/PRIVATE-other/v1';
    const limits = new Map([[gateway, 64_000], [otherHost, 96_000], [otherPath, 272_000]]);
    metadata.mockImplementation(async (input, init) => {
      const baseUrl = new Request(input, init).url.replace(/\/models$/, '');
      return listing({ id: 'o3', context_window: limits.get(baseUrl) });
    });
    const agent = session(runtimeModel('o3', 'https://api.openai.com/v1'));
    const calls = observeDispatches(agent);
    await agent.prompt('official');
    for (const baseUrl of limits.keys()) {
      agent.setModel(runtimeModel('o3', baseUrl));
      await agent.prompt('proxy');
    }
    expect(calls.map(call => call.diagnostic?.budget)).toMatchObject([
      budget(200_000, 150_000), { ...budget(64_000, 44_416), safetyReserveTokens: 3_200 },
      budget(96_000, 72_000), budget(272_000, 204_000),
    ]);
    expect(requests().map(request => request.url)).toEqual([...limits.keys()].map(url => `${url}/models`));
  });

  it('prefers the smaller valid gateway declaration over the built-in gpt-4.1 window', async () => {
    metadata.mockImplementation(async () => listing({ id: 'gpt-4.1', context_window: 500_000, context_length: 64_000 }));
    const agent = session(runtimeModel('gpt-4.1'));
    await agent.prompt('check gateway limit');
    expect(send).toHaveBeenCalledTimes(1);
    expect(agent.getContextBudgetDiagnostic()?.budget).toMatchObject(budget(64_000, 44_416));
  });

  it('keeps a known 128k window without treating it as a default estimate', async () => {
    const agent = session(runtimeModel('gpt-4o', 'https://api.openai.com/v1'));
    await agent.prompt('known window');
    expect(send).toHaveBeenCalledTimes(1);
    expect(agent.getContextBudgetDiagnostic()?.budget).toMatchObject(budget(128_000, 96_000));
    expect(metadata).not.toHaveBeenCalled();
  });

  it('uses the built-in full ID on an unavailable custom gateway, without borrowing it for an alias', async () => {
    metadata.mockImplementation(async () => new Response('PRIVATE-denied', { status: 403 }));
    const agent = session(runtimeModel('gpt-4.1', 'https://denied.test/v1'));
    const calls = observeDispatches(agent);
    await agent.prompt('registered');
    agent.setModel(runtimeModel('team/gpt-4.1', 'https://denied.test/v1'));
    await agent.prompt('alias');
    expect(calls.map(call => call.diagnostic?.budget)).toMatchObject([
      budget(1_047_576, 785_682), budget(512_000, 384_000, true),
    ]);
    expect(metadata).toHaveBeenCalled();
    expectRedacted(agent);
  });

  it('uses the active credential for both the window lookup and inference', async () => {
    const otherKey = 'PRIVATE-key-b';
    metadata.mockImplementation(async (input, init) => {
      const auth = new Request(input, init).headers.get('authorization');
      return listing({ id: 'scoped', context_window: auth === `Bearer ${key}` ? 1_000_000 : 272_000 });
    });
    const agent = session(runtimeModel('scoped'));
    const calls = observeDispatches(agent);
    await agent.prompt('first account');
    agent.setModel(runtimeModel('scoped', gateway, otherKey));
    await agent.prompt('second account');
    expect(calls.map(call => call.diagnostic?.budget)).toMatchObject([
      budget(1_000_000, 750_000), budget(272_000, 204_000),
    ]);
    expect(requests().map(request => request.headers.get('authorization'))).toEqual([`Bearer ${key}`, `Bearer ${otherKey}`]);
    expect(send.mock.calls.map(([, , options]) => options?.apiKey)).toEqual([key, otherKey]);
    expectRedacted(agent);
  });

  it('summarizes only on the narrow route and sends original history again on the wide route without tools', async () => {
    metadata.mockImplementation(async () => listing(
      { id: 'wide', context_window: 1_000_000 }, { id: 'narrow', context_window: 128_000 },
    ));
    const agent = session(runtimeModel('wide'));
    const decision = '早期决定使用本地文件';
    const original = [
      { role: 'user' as const, content: decision, timestamp: 1 },
      { role: 'assistant' as const, content: '文'.repeat(105_000), timestamp: 2 },
      { role: 'user' as const, content: '最近任务', timestamp: 3 },
      { role: 'assistant' as const, content: '已完成', timestamp: 4 },
    ];
    agent.replacePersistedMessages(original);
    for (const id of ['wide', 'narrow', 'narrow', 'wide']) {
      agent.setModel(runtimeModel(id));
      await agent.prompt('继续');
    }

    expect(metadata).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([model]) => model.id)).toEqual(['wide', 'narrow', 'narrow', 'narrow', 'wide']);
    expect(send.mock.calls.map(([model]) => model.contextWindow)).toEqual([
      1_000_000, 128_000, 128_000, 128_000, 1_000_000,
    ]);
    const requests = send.mock.calls.map(([, context]) => JSON.stringify(context.messages));
    expect(requests[1]).toContain(decision);
    expect(send.mock.calls[1]![1].systemPrompt).not.toBe('PRIVATE-policy');
    for (const i of [2, 3]) {
      expect(requests[i]).toContain('<originos_history_summary');
      expect(requests[i]).not.toContain(decision);
    }
    for (const i of [0, 4]) {
      expect(requests[i]).toContain(decision);
      expect(requests[i]).not.toContain('<originos_history_summary');
    }
    const state = JSON.stringify(await agent.getSessionState());
    expect(state).toContain(original[1]!.content);
    expect(state).not.toContain('<originos_history_summary');
  });

  it('discards the old turn if history is replaced during window discovery', async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    metadata.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    }).mockImplementation(async () => listing({ id: 'replace-pending', context_window: 272_000 }));
    const agent = session(runtimeModel('replace-pending'));
    agent.replacePersistedMessages([
      { role: 'user', content: 'old decision' + '文'.repeat(105_000), timestamp: 1 },
      { role: 'user', content: 'recent question', timestamp: 2 },
      { role: 'assistant', content: 'recent answer', timestamp: 3 },
    ]);
    const turn = agent.prompt('previous request');
    await Promise.race([started.promise, turn]);
    const events: string[] = [];
    agent.subscribe(event => events.push(event.type));
    agent.replacePersistedMessages([{ role: 'user', content: 'new history', timestamp: 1 }]);
    pending.resolve(listing({ id: 'replace-pending', context_window: 128_000 }));
    await turn;
    const state = await agent.getSessionState();
    expect({
      dispatches: send.mock.calls.length,
      roles: state.messages.map(message => message.role),
    }).toEqual({ dispatches: 0, roles: ['user'] });
    expect(agent['agent']!.state.messages).toEqual([{ role: 'user', content: 'new history', timestamp: 1 }]);
    expect(events).toEqual([]);
    await agent.continue();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].contextWindow).toBe(272_000);
    expect(JSON.stringify(send.mock.calls[0]![1].messages)).not.toContain('previous request');
    expect((await agent.getSessionState()).messages.map(message => message.role)).toEqual(['user', 'assistant']);
  });

  it('invalidates usage only after a shortened receipt, including cache-only counts', async () => {
    const model = runtimeModel('shortened-receipt');
    metadata.mockImplementation(async () => listing({ id: model.id, context_window: 128_000 }));
    const agent = session(model);
    const call = await reply(model, 'toolUse').result();
    const answer = await reply(model).result();
    answer.usage = {
      ...answer.usage, totalTokens: 0, input: 0, output: 0, cacheRead: 130_000, cacheWrite: 10_000,
    };
    agent.replaceMessages([
      { role: 'user', content: 'inspect', timestamp: 1 }, call,
      { role: 'toolResult', toolName: 'inspect', toolCallId: 'call-1', isError: false, timestamp: 2,
        content: [{ type: 'text', text: 'x'.repeat(150_000) }] },
      answer,
    ]);
    await agent.prompt('continue');
    expect(agent.getContextBudgetDiagnostic()).toMatchObject({ oversizedToolResults: 1, omittedMessages: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    const assistants = send.mock.calls[0]![1].messages.filter(message => message.role === 'assistant');
    expect(assistants).toMatchObject([
      { usage: { totalTokens: 11 } },
      { usage: { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ]);
    expect((await agent.getSessionState()).messages[3]).toMatchObject({
      usage: { cacheRead: 130_000, cacheWrite: 10_000 },
    });
  });

  it('stops waiting for recall when history is cleared and ignores the late result', async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<string>();
    const agent = session(runtimeModel('recall-pending'));
    metadata.mockImplementation(async () => listing({ id: 'recall-pending', context_window: 128_000 }));
    agent.setTurnContextProvider(async query => {
      if (query === 'next request') return 'fresh recall';
      started.resolve();
      return pending.promise;
    });
    const turn = agent.prompt('previous request');
    await Promise.race([started.promise, turn]);
    agent.clearMessages();
    try {
      await vi.waitFor(() => expect(agent.isBusy()).toBe(false));
      expect(metadata).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(agent['agent']!.state.messages).toEqual([]);
      expect(agent.state.uiState.isThinking).toBe(false);
      await agent.prompt('next request');
    } finally {
      pending.resolve('stale recall');
      await turn;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0]![1].messages)).toContain('fresh recall');
    expect(JSON.stringify(send.mock.calls[0]![1].messages)).not.toMatch(/previous request|stale recall/);
  });

  it('isolates a cancelled summary from an immediate prompt on replacement history', async () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<AssistantMessage>();
    const model = runtimeModel('summary-pending');
    metadata.mockImplementation(async () => listing({ id: model.id, context_window: 128_000 }));
    const agent = new OriginOSAgent({ model, systemPrompt: 'initial policy' });
    agents.push(agent);
    agent.setSystemPrompt('updated policy');
    agent.replacePersistedMessages([
      { role: 'user', content: 'old decision' + '文'.repeat(105_000), timestamp: 1 },
      { role: 'user', content: 'recent question', timestamp: 2 },
      { role: 'assistant', content: 'recent answer', timestamp: 3 },
    ]);
    send.mockImplementationOnce(requestModel => {
      const summary = reply(requestModel);
      summary.result = () => {
        started.resolve();
        return pending.promise;
      };
      return summary;
    });
    const turn = agent.prompt('previous request');
    await Promise.race([started.promise, turn]);
    expect(send.mock.calls[0]![0].contextWindow).toBe(128_000);
    expect(send.mock.calls[0]![2]?.maxTokens).toBe(1_024);
    agent.replaceMessages([{ role: 'user', content: 'new history', timestamp: 1 }]);
    expect(send.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    const events: string[] = [];
    agent.subscribe(event => events.push(event.type));
    const recalled = Promise.withResolvers<string>();
    agent.setTurnContextProvider(() => recalled.promise);
    const next = agent.prompt('next request', undefined, { completionPolicy: 'task_runtime' });
    pending.resolve(await reply(model).result());
    await turn;
    recalled.resolve('new context');
    await next;
    expect(metadata).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    const [, request] = send.mock.calls[1]!;
    expect(request.systemPrompt).toBe('updated policy');
    expect(JSON.stringify(request.messages)).toContain('new history');
    expect(JSON.stringify(request.messages)).not.toMatch(/previous request|originos_history_summary/);
    expect(agent['agent']!.state.messages.map(message => message.role)).toEqual(['user', 'user', 'assistant']);
    expect(events.filter(type => type === 'agent_end')).toHaveLength(1);
    expect(agent.isBusy()).toBe(false);
  });

  it.each(['complete', 'incomplete', 'error'])('ignores a late completion decision (%s) after history replacement', async status => {
    const model = runtimeModel('pending-judge');
    metadata.mockImplementation(async () => listing({ id: model.id, context_window: 128_000 }));
    const agent = new OriginOSAgent({ model, systemPrompt: 'policy' });
    agents.push(agent);
    const started = Promise.withResolvers<void>();
    const decision = Promise.withResolvers<AssistantMessage>();
    const judge = vi.mocked(completeSimple);
    judge.mockImplementationOnce(() => {
      started.resolve();
      return decision.promise;
    });
    const turn = agent.prompt('old request');
    await Promise.race([started.promise, turn]);
    const events: string[] = [];
    agent.subscribe(event => events.push(event.type));
    const replacement = [{ role: 'user' as const, content: 'new history', timestamp: 1 }];
    agent.replacePersistedMessages(replacement);
    if (status === 'error') decision.reject(new Error('late error'));
    else decision.resolve({
      ...await reply(model).result(),
      content: [{ type: 'text', text: JSON.stringify({ status, reason: 'late' }) }],
    });
    await turn;

    expect(events).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0]![2]?.signal?.aborted).toBe(true);
    expect((await agent.getSessionState()).messages).toEqual(replacement);
    await agent.prompt('next request', undefined, { completionPolicy: 'task_runtime' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(send.mock.calls[1]![1].messages)).not.toContain('old request');
  });

  it('never dispatches the new model with a late response for the previous model', async () => {
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    metadata.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    }).mockImplementation(async () => listing({ id: 'new', context_length: 272_000 }));
    const agent = session(runtimeModel('old'));
    const calls = observeDispatches(agent);
    const first = agent.prompt('start lookup');
    try {
      await Promise.race([started.promise, first]);
      expect(metadata).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      agent.setModel(runtimeModel('new'));
    } finally {
      late.resolve(listing({ id: 'old', context_window: 1_000_000 }));
      await first;
    }
    await agent.prompt('after switch');
    expect(calls.at(-1)?.id).toBe('new');
    for (const call of calls.filter(call => call.id === 'new')) {
      expect(call.diagnostic?.budget).toMatchObject(budget(272_000, 204_000));
    }
  });

  it('reuses the declared window for a tool continuation, an overflow retry and the next turn', async () => {
    metadata.mockImplementation(async () => listing({ id: 'tools', context_length: 272_000 }));
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'checked' }], details: {} }));
    const agent = session(runtimeModel('tools'), [{
      name: 'inspect', label: 'inspect', description: 'inspect evidence', parameters: { type: 'object', properties: {} }, execute,
    }]);
    const calls = observeDispatches(agent, 'toolUse', 'error', 'stop', 'stop');
    await agent.prompt('inspect');
    await agent.prompt('continue');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[1]?.[1].messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'call-1' });
    expect(calls.map(call => call.diagnostic?.retryCount)).toEqual([0, 0, 1, 0]);
    for (const call of calls) {
      expect(call.diagnostic?.budget).toMatchObject(budget(272_000, 204_000));
    }
    expect(send.mock.calls.map(([model]) => model.contextWindow)).toEqual(Array(4).fill(272_000));
    expect(metadata).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty', listing()],
    ['mismatch', listing({ id: 'mismatch-preview', context_window: 1_000_000 })],
    ['invalid', listing({ id: 'invalid', context_window: -1, context_length: 12.5 })],
    ['partial', listing({ id: 'partial', max_tokens: 16_384, max_input_tokens: 272_000 })],
    ['denied', new Response('PRIVATE-denied', { status: 403 })],
    ['timeout', new DOMException('PRIVATE-timeout', 'TimeoutError')],
    ['redirect', Response.redirect('https://unrelated.test/PRIVATE-redirect')],
  ] as const)('continues with an estimated 512k window for %s metadata', async (id, response) => {
    if (response instanceof Response) {
      metadata.mockResolvedValue(response);
    } else {
      metadata.mockRejectedValue(response);
    }
    const agent = session(runtimeModel(id));
    await agent.prompt('PRIVATE-question');
    expect(send).toHaveBeenCalledTimes(1);
    expect(agent.getContextBudgetDiagnostic()?.budget).toMatchObject(budget(512_000, 384_000, true));
    const lookups = requests();
    expect(lookups.map(request => request.url)).toEqual([`${gateway}/models`]);
    expect(lookups[0]?.redirect).not.toBe('follow');
    expectRedacted(agent);
  });

  it('blocks locally if the declared window cannot accommodate the output reserve', async () => {
    metadata.mockImplementation(async () => listing({ id: 'small', context_window: 8_192 }));
    const agent = session(runtimeModel('small'));
    await expect(agent.prompt('test')).rejects.toThrow(CONTEXT_TOO_LARGE);
    expect(send).not.toHaveBeenCalled();
    expect(agent.getContextBudgetDiagnostic()).toMatchObject({ blocked: true, budget: budget(8_192, 0) });
  });

  it('stops waiting on abort while another session can still use the pending lookup', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    metadata.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return listing({ id: 'shared', context_window: 1_000_000 });
    });
    const cancelled = session(runtimeModel('shared'));
    const active = session(runtimeModel('shared'));
    const turns = Promise.all([cancelled.prompt('cancel me'), active.prompt('keep going')]);
    try {
      await Promise.race([started.promise, turns]);
      await setImmediate(); // Let the other session join before cancelling the first.
      expect(metadata).toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      cancelled.abort();
      await vi.waitFor(() => expect(cancelled.isBusy()).toBe(false));
      expect(active.isBusy()).toBe(true);
      expect(send).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await turns;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[0]?.[1].messages)).toContain('keep going');
    expect(active.getContextBudgetDiagnostic()?.budget).toMatchObject(budget(1_000_000, 750_000));
  });
});
