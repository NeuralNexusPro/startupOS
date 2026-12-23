import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IPC_CHANNELS as CORE,
  assistantWindowSuccess,
  requestAssistantWindow,
  type AssistantWindowBridge,
  type AssistantWindowRequestV1,
} from '@originos/core/lib/integrations/electron';
import { IPC_CHANNELS as DESKTOP } from '../ipc-protocol';
import { IPC_CHANNELS as LOCAL } from '../../lib/integrations/electron/ipc-protocol';

const { exposeInMainWorld, invoke, on, removeListener } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(), invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke, on, removeListener },
}));

const windowIdentity = {
  windowId: 'instance', windowToken: 'token', projectId: 'p', entryType: 'agent', entryId: 'a',
} as const;
const target = { sessionId: 's', requestId: 'submission', streamId: 'turn' };
const request: AssistantWindowRequestV1<'stop'> = {
  version: 1, op: 'stop', requestId: 'stop', window: windowIdentity, target,
};

describe('assistant-window preload', () => {
  let api: { assistantWindow: AssistantWindowBridge };
  beforeEach(async () => {
    vi.resetModules();
    await import('../preload');
    expect(exposeInMainWorld).toHaveBeenCalledWith('electron', expect.any(Object));
    api = exposeInMainWorld.mock.calls[0]?.[1];
  });

  it('T05 sends a versioned stop only to the shared fixed channel, preserving the original target', async () => {
    for (const channel of ['AGENT_SESSION_WINDOW', 'AGENT_EVENT', 'AGENT_TASK_EVENT'] as const) {
      expect(DESKTOP[channel]).toBe(CORE[channel]);
      expect(LOCAL[channel]).toBe(CORE[channel]);
    }
    const result = assistantWindowSuccess(request, { ...target, kind: 'chat', state: 'stopping', saved: false });
    invoke.mockResolvedValueOnce(result);
    const input = { ...request, unused: undefined };
    expect(await api.assistantWindow.invoke(input)).toEqual(result);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(CORE.AGENT_SESSION_WINDOW, request);
    expect(invoke.mock.calls[0]?.[1]).not.toHaveProperty('unused');
  });

  it.each(['onEvent', 'onTask'] as const)('T05 limits %s to window envelopes and removes the exact listener', method => {
    const channel = method === 'onEvent' ? CORE.AGENT_EVENT : CORE.AGENT_TASK_EVENT;
    const listener = vi.fn();
    const release = api.assistantWindow[method](listener);
    expect(on).toHaveBeenCalledWith(channel, expect.any(Function));
    const receive = on.mock.calls[0]?.[1];
    const ipcEvent = { sender: 'private' };
    receive(ipcEvent, { sessionId: 's', type: 'legacy' });
    const payload = { version: 1, windowId: 'instance', ...target };
    receive(ipcEvent, payload);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(payload);
    release();
    expect(removeListener).toHaveBeenCalledWith(channel, receive);
  });

  it('T06 carries host denial through the client without exposing the IPC exception or using old abort', async () => {
    vi.stubGlobal('window', { electron: api });
    try {
      invoke.mockRejectedValueOnce(new Error('private session body'));
      const result = await requestAssistantWindow(request);
      expect(result).toMatchObject({ success: false, error: { code: 'DISCONNECTED' } });
      expect(JSON.stringify(result)).not.toContain('private');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith(CORE.AGENT_SESSION_WINDOW, request);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
