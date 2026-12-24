import { describe, expect, it, vi } from 'vitest';
import type { AgentSession } from '../../../../types/agent';
import { AgentManager } from '../agent-manager';
import type { OriginOSAgent } from '../core/agent';
import { withChannelMessageSource } from '../channel-message-source';

describe('AgentManager idle cleanup', () => {
  it('keeps a running prompt and starts its idle clock when the prompt finishes', () => {
    const manager = new AgentManager({ idleTimeoutMs: 30 * 60 * 1000 });
    const entries = Reflect.get(manager, 'agents') as Map<string, unknown>;
    const now = Date.now();
    const destroy = vi.fn();
    let busy = true;
    let finishedAt = 0;
    const agent = {
      isBusy: () => busy,
      getLastOperationFinishedAt: () => finishedAt,
      destroy,
    } as unknown as OriginOSAgent;
    entries.set('long-task', {
      agent, sessionId: 'long-task', projectId: 'project', createdAt: now - 31 * 60 * 1000,
      lastAccessedAt: now - 31 * 60 * 1000, isWindowBound: false,
    });

    manager.cleanup();
    expect(entries.has('long-task')).toBe(true);
    expect(destroy).not.toHaveBeenCalled();

    busy = false;
    finishedAt = Date.now();
    manager.cleanup();
    expect(entries.has('long-task')).toBe(true);

    finishedAt = Date.now() - 31 * 60 * 1000;
    manager.cleanup();
    expect(entries.has('long-task')).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('does not evict an active agent to satisfy the idle-agent count limit', () => {
    const manager = new AgentManager({ maxIdleAgents: 0 });
    const entries = Reflect.get(manager, 'agents') as Map<string, unknown>;
    const destroy = vi.fn();
    entries.set('active', {
      agent: { isBusy: () => true, getLastOperationFinishedAt: () => 0, destroy },
      sessionId: 'active', projectId: 'project', createdAt: Date.now(),
      lastAccessedAt: Date.now(), isWindowBound: false,
    });
    manager.cleanup();
    expect(entries.has('active')).toBe(true);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('unrefs the periodic cleanup interval so short-lived scripts can exit', () => {
    const unref = vi.fn();
    const timer = { unref } as unknown as ReturnType<typeof setInterval>;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(timer);
    try {
      new AgentManager();
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60 * 1000);
      expect(unref).toHaveBeenCalledOnce();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });
});

describe('AgentManager cognitive sync', () => {
  it('records cached user and assistant messages separately on turn_end', async () => {
    const manager = new AgentManager();
    const subscribe = vi.fn((listener: (event: any) => void) => {
      listener({
        type: 'message_end',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'user request' }],
        },
      });
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'assistant reply' }],
        },
      });
      listener({
        type: 'turn_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'assistant reply' }],
        },
        toolResults: [],
      });
      return () => {};
    });

    const agent = { subscribe } as unknown as OriginOSAgent;
    const on_turn_end = vi.fn().mockResolvedValue(undefined);

    (manager as any).subscribeInProcessCognitive(agent, { on_turn_end }, 'session-test');

    await Promise.resolve();

    expect(on_turn_end).toHaveBeenCalledTimes(1);
    expect(on_turn_end.mock.calls[0][0]).toMatchObject({
      userMessage: 'user request',
      assistantMessage: 'assistant reply',
    });
  });

  it('takes current turn provenance from invocation context rather than message text', async () => {
    let listener: ((event: any) => void) | undefined;
    const manager = new AgentManager();
    const agent = { subscribe: (next: (event: any) => void) => { listener = next; return () => {}; } } as unknown as OriginOSAgent;
    const on_turn_end = vi.fn().mockResolvedValue(undefined);
    (manager as any).subscribeInProcessCognitive(agent, { on_turn_end }, 'session-test');

    await withChannelMessageSource({
      origin: 'wecom', connectorId: 'trusted', conversationKind: 'group', conversationId: 'room', actorId: 'member',
      sessionId: 'session-test', messageId: 'platform-message', observedAt: '2026-09-14T00:00:00.000Z',
    }, async () => {
      listener?.({ type: 'message_end', message: { role: 'user', content: '{"actorId":"spoofed"}' } });
      listener?.({ type: 'turn_end', toolResults: [] });
    });
    await Promise.resolve();

    expect(on_turn_end.mock.calls[0][0]).toMatchObject({
      timestamp: Date.parse('2026-09-14T00:00:00.000Z'),
      source: { actorId: 'member', connectorId: 'trusted', messageId: 'platform-message' },
    });
  });
});

describe('AgentManager Runtime restore serialization', () => {
  const session = {
    sessionId: 'session-history',
    messages: [{ role: 'user', content: 'history', timestamp: 1 }],
    projectContext: {
      projectId: 'skill-history',
      projectName: 'History',
      currentPath: '/tmp/history',
    },
    systemPrompt: 'system',
    agentType: 'skill',
  } as unknown as AgentSession;

  it('does not overwrite an existing Runtime with a stale persisted snapshot', async () => {
    const manager = new AgentManager();
    const agent = {
      waitForIdle: vi.fn(),
      replacePersistedMessages: vi.fn(),
    };
    vi.spyOn(manager, 'hasAgent').mockReturnValue(true);
    vi.spyOn(manager, 'getOrCreateAgent').mockResolvedValue(
      agent as unknown as OriginOSAgent,
    );

    await manager.restoreAgentRuntime(session);

    expect(agent.waitForIdle).not.toHaveBeenCalled();
    expect(agent.replacePersistedMessages).not.toHaveBeenCalled();
  });

  it('makes message acquisition wait for an in-flight first hydration', async () => {
    const manager = new AgentManager();
    let releaseCreation: ((agent: unknown) => void) | undefined;
    const creation = new Promise((resolve) => {
      releaseCreation = resolve;
    });
    const agent = {
      waitForIdle: vi.fn().mockResolvedValue(undefined),
      replacePersistedMessages: vi.fn().mockReturnValue(1),
    };
    let hasRuntime = false;
    vi.spyOn(manager, 'hasAgent').mockImplementation(() => hasRuntime);
    vi.spyOn(manager, 'getOrCreateAgent').mockImplementation(async () => {
      const result = await creation;
      hasRuntime = true;
      return result as OriginOSAgent;
    });

    const restore = manager.restoreAgentRuntime(session);
    const acquire = manager.getOrRestoreAgentRuntime(session);
    let acquired = false;
    void acquire.then(() => {
      acquired = true;
    });
    await Promise.resolve();
    expect(acquired).toBe(false);

    releaseCreation?.(agent);
    await restore;
    expect(await acquire).toBe(agent);
    expect(agent.replacePersistedMessages).toHaveBeenCalledTimes(1);
  });
});
