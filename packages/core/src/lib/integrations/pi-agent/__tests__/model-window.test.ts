// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { contextBudget, projectContext } from '../context-budget';
import { resolveModelWindow } from '../model-window-probe';
import { createOpenAICompatibleModel, createRuntimeModel } from '../server-config';

vi.unmock('@originos/pi-agent-adapter/ai');

const request = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => Response.json({ data: [] }));
const gateway = (id: string, path = 'default', apiKey = 'private-token'): ReturnType<typeof createRuntimeModel> =>
  createRuntimeModel({ provider: 'openai-compatible', model: id, baseUrl: `https://gateway.test/${path}/v1/`, apiKey });
const row = (id: string, context_window: number): Response => Response.json({ data: [{ id, context_window }] });
const resolve = (model: ReturnType<typeof gateway>, signal = new AbortController().signal): Promise<ReturnType<typeof contextBudget>> =>
  resolveModelWindow(model, signal).then(contextBudget);
const info = vi.fn();
const fallback = { contextWindow: 512_000, windowSource: 'fallback', fallbackWindow: true };

describe('model window discovery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', request);
    vi.spyOn(console, 'info').mockImplementation(info);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('uses the official endpoint without discovery, and preserves explicitly supplied Pi models', async () => {
    const official = createOpenAICompatibleModel('gpt-5.4', { baseUrl: 'https://api.openai.com/v1/', apiKey: 'secret' });
    expect(await resolve(official)).toMatchObject({ contextWindow: 1_050_000, windowSource: 'builtin' });
    const explicit = {
      id: 'gpt-5.4', name: 'custom', provider: 'openai', api: 'openai-completions' as const,
      reasoning: false, input: official.input, cost: official.cost, maxTokens: 8192, contextWindow: 128_000,
      baseUrl: 'https://gateway.test/v1', apiKey: 'secret',
    };
    expect(await resolve(explicit)).toMatchObject({ contextWindow: 128_000, windowSource: 'explicit', fallbackWindow: false });
    expect(request).not.toHaveBeenCalled();
  });

  it('queries the exact service prefix with current auth and selects exact IDs before projecting', async () => {
    const large = gateway('team/M', 'private-prefix');
    const small = gateway('team/M:mini', 'private-prefix');
    expect(request).not.toHaveBeenCalled();
    request.mockImplementation(async () => Response.json({ data: [
      { id: 'M', context_window: 1000 }, { id: 'team/m', context_window: 1000 },
      { id: 'team/M:mini', context_length: 272_000 }, { id: 'team/M', context_window: 1_000_000 },
    ] }));
    for (const [model, trigger] of [[large, 750_000], [small, 204_000]] as const) {
      const resolved = await resolveModelWindow(model, new AbortController().signal);
      const { budget } = projectContext({ model: resolved, messages: [] }).diagnostic;
      expect(budget).toMatchObject({
        windowSource: 'service', fallbackWindow: false, triggerTokens: trigger, safetyReserveTokens: 4000, maxOutputTokens: 16_384,
      });
      expect(model.contextWindow).toBe(512_000);
      expect(model.maxTokens).toBe(16_384);
      expect(JSON.stringify(budget)).not.toMatch(/private-|gateway.test|team\//);
    }
    expect(request).toHaveBeenCalledTimes(2);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe('https://gateway.test/private-prefix/v1/models');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store' });
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer private-token');
    expect(init.body).toBeUndefined();
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/private-|gateway.test/);
  });

  it('prefers the smaller valid total over a built-in window and isolates service paths and credentials', async () => {
    const id = 'gpt-4.1';
    request.mockResolvedValueOnce(Response.json({ data: [{ id, context_window: 128_000, context_length: 64_000 }] }))
      .mockResolvedValueOnce(row(id, 180_000))
      .mockResolvedValueOnce(Response.json({ data: [{ id, max_tokens: 8192 }] }));
    expect(await resolve(gateway(id, 'a'))).toMatchObject({
      contextWindow: 64_000, windowSource: 'service', triggerTokens: 44_416, safetyReserveTokens: 3200,
    });
    expect(await resolve(gateway(id, 'a', 'rotated'))).toMatchObject({ contextWindow: 180_000, windowSource: 'service' });
    expect(await resolve(gateway(id, 'b'))).toMatchObject({ contextWindow: 1_047_576, windowSource: 'builtin', fallbackWindow: false });
    expect(await resolve(gateway(id, 'a'))).toMatchObject({ contextWindow: 64_000 });
    expect(request).toHaveBeenCalledTimes(3);
    expect(new Headers(request.mock.calls[1]![1].headers).get('authorization')).toBe('Bearer rotated');
  });

  it('ignores bad values, unrelated IDs, and input-only and output-only limits', async () => {
    const id = 'invalid-fields';
    const data = [
      null, {}, { id: id.toUpperCase(), context_length: 200_000 }, { id: 'other', context_window: 200_000 },
      { id, max_tokens: 64_000, max_input_tokens: 12_345, max_output_tokens: 6000 },
      ...['64000', true, null, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(value => ({ id, context_window: value })),
    ];
    request.mockResolvedValueOnce(Response.json({ data }))
      .mockResolvedValueOnce(Response.json({ data: [...data, { id, context_window: -1, context_length: 30_000 }] }));
    expect(await resolve(gateway(id))).toMatchObject(fallback);
    expect(await resolve(gateway(id, 'valid'))).toMatchObject({ contextWindow: 30_000, windowSource: 'service' });
  });

  it.each([
    'ftp://gateway.test/v1', 'https://gateway.test:secret@other.test/v1',
    'https://gateway.test/v1?key=secret', 'https://gateway.test/v1#fragment', 'bad-url',
  ])('skips ambiguous or unsafe bases (%s)', async baseUrl => {
    expect(await resolve(createOpenAICompatibleModel('unsafe', { baseUrl, apiKey: 'secret' }))).toMatchObject(fallback);
    expect(request).not.toHaveBeenCalled();
  });

  it('drops error bodies, malformed data, redirect responses, and declared or streamed oversized lists', async () => {
    const cancel = vi.fn();
    request.mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce(new Response('private-error', { status: 403 }))
      .mockResolvedValueOnce(new Response('private-error', { status: 302, headers: { location: 'https://other.test' } }))
      .mockResolvedValueOnce(new Response('private-invalid-json'))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'length', context_window: 64_000 }] }, {
        headers: { 'content-length': '2000000' },
      }))
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller): void {
          controller.enqueue(new Uint8Array(700_000));
          controller.enqueue(new Uint8Array(700_000));
        },
        cancel,
      })));
    for (const id of ['network', 'forbidden', 'redirect', 'malformed', 'length', 'chunked']) {
      expect(await resolve(gateway(id))).toMatchObject(fallback);
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(info.mock.calls)).not.toContain('private-');
  });

  it('times out unresponsive transports, backs off misses briefly and refreshes successful lookups', async () => {
    vi.useFakeTimers();
    const model = gateway('timeout');
    const late = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(late.promise).mockResolvedValueOnce(row(model.id, 128_000)).mockResolvedValueOnce(row(model.id, 64_000));
    const first = resolve(model);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await first).toMatchObject(fallback);
    expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(await resolve(model)).toMatchObject(fallback);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await resolve(model)).toMatchObject({ contextWindow: 128_000, fallbackWindow: false });
    late.resolve(row(model.id, 1_000_000));
    expect(await resolve(model)).toMatchObject({ contextWindow: 128_000 });
    await vi.advanceTimersByTimeAsync(301_000);
    expect(await resolve(model)).toMatchObject({ contextWindow: 64_000 });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('bounds the response body read even when the stream stalls after headers', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const pending = resolve(gateway('stalled'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject(fallback);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('evicts old entries when the process cache reaches its bound', async () => {
    request.mockImplementation(async () => Response.json({ data: [] }));
    const first = gateway('evict-first');
    await resolve(first);
    for (let i = 0; i < 128; i++) { await resolve(gateway(`evict-${i}`)); }
    await resolve(first);
    expect(request).toHaveBeenCalledTimes(130);
  });

  it('coalesces concurrent probes without letting one cancelled turn interrupt the other', async () => {
    const response = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(response.promise);
    const model = gateway('shared');
    const first = new AbortController();
    const interrupted = resolve(model, first.signal);
    const other = resolve(gateway(model.id));
    first.abort();
    await interrupted;
    expect(request.mock.calls[0]![1].signal?.aborted).toBe(false);
    response.resolve(row(model.id, 240_000));
    expect(await other).toMatchObject({ contextWindow: 240_000 });
    expect(request).toHaveBeenCalledOnce();
  });

  it('aborts the underlying read when the last caller leaves and allows a fresh retry', async () => {
    const model = gateway('only-waiter');
    const abort = new AbortController();
    request.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce(row(model.id, 100_000));
    const first = resolve(model, abort.signal);
    abort.abort();
    await first;
    expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(await resolve(model)).toMatchObject({ contextWindow: 100_000 });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
