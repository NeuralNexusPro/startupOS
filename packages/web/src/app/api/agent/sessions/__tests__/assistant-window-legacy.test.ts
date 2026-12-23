// @vitest-environment node
import { NextRequest } from 'next/server';

import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  release: vi.fn(), acquireLegacy: vi.fn(), prompt: vi.fn(), getSession: vi.fn(), addMessage: vi.fn(),
  restore: vi.fn(), remove: vi.fn(), getStats: vi.fn(),
}));
vi.mock('@originos/core/lib/features/agent/server', () => ({
  assistantWindowService: { acquireLegacy: mocks.acquireLegacy },
  agentManager: {
    getOrRestoreAgentRuntime: mocks.restore, finalizeAndRemoveAgent: mocks.remove, getStats: mocks.getStats,
  },
}));
vi.mock('@originos/core/lib/features/agent', () => ({
  agentSessionService: { getSession: mocks.getSession, addMessage: mocks.addMessage },
  createPresentationToolReceipt: vi.fn(),
}));
vi.mock('@originos/core/modules/collaboration-runtime/sandbox/agent-spawner', () => ({ getGlobalSpawner: vi.fn() }));

import { POST } from '../[sessionId]/messages/route';
import { POST as destroy } from '../destroy/route';

function request(fields: Record<string, unknown> = { content: 'hello' }) {
  return new NextRequest('http://localhost/api/agent/sessions/old/messages', {
    method: 'POST', headers: { Accept: 'text/event-stream' }, body: JSON.stringify(fields),
  });
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

const params = { params: { sessionId: 'old' } };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.acquireLegacy.mockReturnValue(mocks.release);
  mocks.getSession.mockResolvedValue({ sessionId: 'old', projectContext: { projectId: 'project' } });
  mocks.addMessage.mockResolvedValue({ messages: [{ role: 'user', content: 'hello' }] });
});

it('T06 checks before the body read and releases early returns', async () => {
  const input = request();
  const body = vi.spyOn(input, 'json');
  mocks.acquireLegacy.mockReturnValueOnce(null);
  expect((await POST(input, params)).status).toBe(409);
  expect(body).not.toHaveBeenCalled();
  expect(mocks.getSession).not.toHaveBeenCalled();
  expect(mocks.release).not.toHaveBeenCalled();
  const invalid = POST(request({ content: '' }), params);
  expect(mocks.acquireLegacy).toHaveBeenCalledTimes(2);
  expect((await invalid).status).toBe(400);
  expect(mocks.release).toHaveBeenCalledOnce();
});

it.each([false, true])('T06 holds the lease through legacy prompt and persistence after reader cancellation, bridge = %s', async bridge => {
  const finish = gate(), released = gate(), writing = gate(), commit = gate();
  const process = { getStatus: () => 'running', prompt: mocks.prompt, eventHandler: vi.fn() };
  const original = process.eventHandler;
  let emit: (event: unknown) => void = () => undefined;
  mocks.restore.mockResolvedValue({
    prepareChatImages: async () => [], prompt: mocks.prompt, getContextTokenEstimate: () => undefined,
    subscribe(listener: typeof emit) { emit = listener; return vi.fn(); },
    __bridgeProcess: bridge ? process : undefined,
  });
  mocks.prompt.mockImplementation(async () => {
    emit({ type: 'text_delta', delta: 'reply' });
    await finish.promise;
  });
  mocks.release.mockImplementation(released.open);
  const response = await POST(request(), params);
  expect(response.status).toBe(200);
  expect(mocks.prompt).toHaveBeenCalledOnce();
  expect(mocks.release).not.toHaveBeenCalled();
  await response.body!.cancel();
  expect(mocks.release).not.toHaveBeenCalled();
  mocks.addMessage.mockImplementationOnce(async () => { writing.open(); await commit.promise; });
  finish.open();
  if (!bridge) {
    await writing.promise;
    expect(mocks.release).not.toHaveBeenCalled();
    commit.open();
  }
  await released.promise;
  expect(mocks.release).toHaveBeenCalledOnce();
  expect(process.eventHandler).toBe(original);
});

it('T06 leases the resolved project fallback through finalization and releases on failure', async () => {
  const finalize = gate(), finish = gate();
  const alias = vi.fn(), target = vi.fn();
  mocks.acquireLegacy.mockImplementation((id: string) => id === 'old' ? alias : target);
  mocks.getStats.mockReturnValue({ sessions: [{ sessionId: 'actual', projectId: 'project' }] });
  mocks.remove.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
    finalize.open();
    await finish.promise;
    throw new Error('sensitive');
  });
  const pending = destroy(request({ sessionId: 'old' }));
  await finalize.promise;
  expect(mocks.acquireLegacy.mock.calls).toEqual([['old'], ['actual']]);
  expect(alias).not.toHaveBeenCalled();
  expect(target).not.toHaveBeenCalled();
  finish.open();
  const result = await pending;
  expect(result.status).toBe(500);
  expect(await result.text()).not.toContain('sensitive');
  expect(alias).toHaveBeenCalledOnce();
  expect(target).toHaveBeenCalledOnce();
});
