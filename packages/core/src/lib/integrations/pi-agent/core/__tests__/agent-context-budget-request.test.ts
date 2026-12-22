// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage } from '@originos/pi-agent-adapter/ai';
import { createRuntimeModel } from '../../server-config';
import { OriginOSAgent } from '../agent';

// Pi can clamp the output again after transformContext. Inspect the serialized request.
vi.unmock('@originos/pi-agent-adapter');
vi.unmock('@originos/pi-agent-adapter/ai');

const maxTokens = 16_384;
const baseUrl = 'https://budget.test/v1';
async function capture(route: string, contextWindow: number, prompt: string, previous?: AssistantMessage, prefixSize = 560_000) {
  const requests: { max_tokens: number; messages: unknown[] }[] = [];
  const url = `${baseUrl}/${route}`;
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const model = createRuntimeModel({
    provider: 'openai-compatible', baseUrl: url, apiKey: 'test-only', model: 'gpt-4o', maxTokens,
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === `${url}/models`) {
      return Response.json({ data: [{ id: model.id, context_window: contextWindow }] });
    }
    if (request.url !== `${url}/chat/completions`) return new Response(null, { status: 404 });
    requests.push(await request.json());
    const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const agent = new OriginOSAgent({ model, systemPrompt: 'test-policy', completionGuardEnabled: false });
  try {
    if (previous) {
      agent.replaceMessages([
        { role: 'user', content: 'earlier decision ' + 'x'.repeat(prefixSize), timestamp: 1 },
        { role: 'user', content: 'latest question', timestamp: 2 }, previous,
      ]);
    }
    await agent.prompt(prompt);
    return {
      requests, diagnostic: agent.getContextBudgetDiagnostic(), configuredWindow: model.contextWindow,
      history: (await agent.getSessionState()).messages,
    };
  } finally {
    agent.destroy();
    vi.unstubAllGlobals();
    info.mockRestore();
  }
}

describe('OpenAI-compatible context budget at the HTTP boundary', () => {
  let expanded: Awaited<ReturnType<typeof capture>>;
  let compacted: Awaited<ReturnType<typeof capture>>;

  beforeAll(async () => {
    // Fits the gateway, but even Pi's 4 characters/token estimate exceeds the built-in 128k.
    expanded = await capture('expanded', 1_000_000, 'x'.repeat(520_000));
    compacted = await capture('compacted', 128_000, 'continue', {
      role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'wide',
      timestamp: 3, stopReason: 'stop', content: [{ type: 'text', text: 'ok' }],
      usage: { input: 140_000, output: 1, totalTokens: 140_001, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  });

  it('sends the configured output for a short prompt', async () => {
    const { requests } = await capture('short', 128_000, 'hello');
    expect(requests.map(body => body.max_tokens)).toEqual([maxTokens]);
  });

  it('dispatches directly on the wide gateway and summarizes only on the narrow one', () => {
    expect(expanded.diagnostic).toMatchObject({
      reason: 'within_budget', budget: { contextWindow: 1_000_000, windowSource: 'service', maxOutputTokens: maxTokens },
    });
    expect(expanded.requests).toHaveLength(1);
    expect(compacted.diagnostic).toMatchObject({
      semanticCompaction: 'generated', budget: { contextWindow: 128_000, maxOutputTokens: maxTokens },
    });
    expect(compacted.requests).toHaveLength(2);
    expect(compacted.requests[0]!.max_tokens).toBe(1_024);
    expect(JSON.stringify(compacted.requests[1]!.messages)).toContain('<originos_history_summary');
  });

  it('uses the larger service window when Pi determines the outgoing output cap', () => {
    expect(expanded.requests[0]!.max_tokens).toBe(maxTokens);
    expect(expanded.configuredWindow).toBe(128_000);
  });

  it('does not charge pre-compaction usage against the shorter projection', () => {
    expect(compacted.requests[1]!.max_tokens).toBe(maxTokens);
    expect(compacted.history[2]).toMatchObject({
      role: 'assistant', usage: { input: 140_000, output: 1, totalTokens: 140_001 },
    });
  });

  it('keeps Pi’s safety margin and measured usage when the gateway is smaller and the prefix is intact', async () => {
    const { requests, diagnostic } = await capture('smaller', 64_000, 'continue', {
      role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'gpt-4o',
      timestamp: 3, stopReason: 'stop', content: [{ type: 'text', text: 'ok' }],
      usage: { input: 49_999, output: 1, totalTokens: 50_000, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }, 100_000);
    expect(diagnostic).toMatchObject({ reason: 'within_budget', omittedMessages: 0 });
    // Measured prefix, two trailing tokens and Pi's own safety margin.
    expect(requests.map(body => body.max_tokens)).toEqual([64_000 - 50_000 - 2 - 4_096]);
  });
});
