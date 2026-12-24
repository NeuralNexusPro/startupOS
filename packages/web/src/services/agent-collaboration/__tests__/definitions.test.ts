// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { definitions } from '../definitions';

afterEach(() => { vi.unstubAllGlobals(); });

describe('ACB.7-C6 definition capabilities', () => {
  it('reads only explicit support from the host, independently of the legacy list', async () => {
    const { signal } = new AbortController();
    const items = [{ id: 'legacy', deliveries: [] }];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: items }))
      .mockResolvedValueOnce(Response.json({ data: { supportsForEach: true, extra: 'ignored' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(definitions.list(signal)).resolves.toEqual(items);
    await expect(definitions.capabilities(signal)).resolves.toEqual({ supportsForEach: true });
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/agent-collaborations', { signal });
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/agent-collaborations?view=capabilities', {
      signal, cache: 'no-store',
    });
  });

  it.each([
    {}, { data: null }, { data: {} }, { data: [{ supportsForEach: true }] },
    { data: { supportsForEach: 'true' } }, { data: { supportsForEach: 1 } },
    { error: '不可用', data: { supportsForEach: true } },
  ])('keeps forEach disabled for an old or invalid response %j', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body)));
    await expect(definitions.capabilities(new AbortController().signal)).resolves.toEqual({ supportsForEach: false });
  });

  it('falls back on HTTP, JSON and network errors without caching prior support', async () => {
    const { signal } = new AbortController();
    const enabled = { data: { supportsForEach: true } };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json(enabled))
      .mockResolvedValueOnce(Response.json(enabled, { status: 503 }))
      .mockResolvedValueOnce(new Response('invalid JSON'))
      .mockRejectedValueOnce(new TypeError('offline')));
    await expect(definitions.capabilities(signal)).resolves.toEqual({ supportsForEach: true });
    for (let i = 0; i < 3; i++) {
      await expect(definitions.capabilities(signal)).resolves.toEqual({ supportsForEach: false });
    }
  });

  it('propagates cancellation even if the host finishes after abort', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { supportsForEach: true } })));
    const pending = definitions.capabilities(controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });
});
