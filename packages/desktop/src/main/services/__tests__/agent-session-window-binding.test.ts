import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../ipc-protocol';

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const mocks = vi.hoisted(() => ({
  createSession: vi.fn(),
  getSession: vi.fn(),
  getStats: vi.fn(),
  finalizeAndRemoveAgent: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    }),
  },
}));
vi.mock('@originos/core/lib/features/agent', () => ({
  agentSessionService: { createSession: mocks.createSession, getSession: mocks.getSession },
}));
vi.mock('@originos/core/lib/features/agent/server', () => ({
  assistantWindowService: { acquireLegacy: () => () => undefined, isManaged: () => false },
  agentManager: { getStats: mocks.getStats, finalizeAndRemoveAgent: mocks.finalizeAndRemoveAgent },
}));
vi.mock('@originos/core/lib/features/user-config', () => ({ persistRuntimeLLMConfig: vi.fn() }));
vi.mock('../agent-task-runtime-ipc', () => ({
  AgentTaskRuntimeIpcController: class {
    registerHandlers() {}
    rememberSession() {}
    restoreForSession() {}
  },
  routeAgentSessionUserMessage: vi.fn(),
}));

import { AgentSessionService } from '../agent-session-service';

function handler(channel: string): (...args: unknown[]) => Promise<unknown> {
  const callback = handlers.get(channel);
  if (!callback) throw new Error(`Missing IPC handler: ${channel}`);
  return callback;
}

describe('assistant native window session binding', () => {
  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue(null);
    mocks.finalizeAndRemoveAgent.mockResolvedValue(true);
    mocks.getStats.mockReturnValue({ sessions: [
      { sessionId: 'reader-old', projectId: 'reader' },
      { sessionId: 'reader-current', projectId: 'reader' },
    ] });
    new AgentSessionService();
  });

  it('destroys the bound current session, not the first cached session for the assistant', async () => {
    const bound = await handler(IPC_CHANNELS.AGENT_SESSION_BIND_WINDOW)(undefined, {
      projectId: 'reader', sessionId: 'reader-current',
    });
    expect(bound).toMatchObject({ success: true });

    const destroyed = await handler(IPC_CHANNELS.AGENT_SESSION_DESTROY)(undefined, {
      projectId: 'reader', sessionId: 'reader', entryType: 'agent',
    });
    expect(destroyed).toMatchObject({ success: true, data: { sessionId: 'reader-current', agentDestroyed: true } });
    expect(mocks.finalizeAndRemoveAgent).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeAndRemoveAgent).toHaveBeenCalledWith('reader-current');
  });

  it('refuses to guess a runtime when the window has not bound its session', async () => {
    const destroyed = await handler(IPC_CHANNELS.AGENT_SESSION_DESTROY)(undefined, {
      projectId: 'reader', sessionId: 'reader', entryType: 'agent',
    });
    expect(destroyed).toMatchObject({ success: true, data: { agentDestroyed: false } });
    expect(mocks.finalizeAndRemoveAgent).not.toHaveBeenCalled();
  });
});
