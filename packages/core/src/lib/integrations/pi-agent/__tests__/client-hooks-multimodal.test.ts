import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runSendMessageStream, type SendMessageStreamDeps } from '../client-hooks/message-stream';
import type { ClientHookMessage } from '../client-hooks/types';
const mocks = vi.hoisted(() => ({ electron: false, send: vi.fn(), get: vi.fn() }));
vi.mock('../../electron/env', () => ({ isElectron: () => mocks.electron }));
vi.mock('../../electron/services/agent-session', () => ({ sendAgentMessageStream: mocks.send, getAgentSession: mocks.get, subscribeAgentEvents: () => () => {} }));
const images = [{ path: 'a.png', mimeType: 'image/png' as const }];
const display = {
  text: '  read',
  files: [
    { name: 'notes.pdf', path: 'notes.pdf', size: 3, source: new File(['pdf'], 'notes.pdf') },
    { name: 'a.png', path: 'a.png', size: 3, mimeType: 'image/png', source: new File(['png'], 'a.png') },
  ],
};
function setup() {
  let messages: ClientHookMessage[] = [];
  const deps: SendMessageStreamDeps = {
    sessionIdRef: { current: 's' }, projectContextRef: { current: { projectId: 'p', entryType: 'agent', entryId: 'p' } }, isInitializedRef: { current: true }, restoreTargetRef: { current: null },
    setMessages: update => { messages = typeof update === 'function' ? update(messages) : update; },
    setErrorMessage: vi.fn(), setIsRunning: vi.fn(), setIsThinking: vi.fn(), emitEvent: vi.fn(),
    activeStreamIdRef: { current: null }, streamSequenceRef: { current: 0 }, streamUnsubscribeRef: { current: null }, abortControllerRef: { current: null }, setProgressMessage: vi.fn(), setActiveTools: vi.fn(), setArtifactVersion: vi.fn(),
  };
  return { deps, messages: () => messages };
}
beforeEach(() => { mocks.electron = false; mocks.get.mockResolvedValue({ success: true, data: { modelCapability: { supportsVision: true } } }); vi.stubGlobal('fetch', vi.fn()); });
describe('message hook acceptance and images', () => {
  it('sends empty content plus images over HTTP and retains refs in local history', async () => {
    const state = setup();
    vi.mocked(fetch).mockResolvedValue({ ok: true, headers: new Headers(), json: async () => ({ data: { assistantMessage: { content: 'read' } } }) } as Response);
    await runSendMessageStream(state.deps, '', images);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toMatchObject({ content: '', images });
    expect(state.messages().find(message => message.role === 'user')?.images).toEqual(images);
    expect(state.messages()[0]).not.toHaveProperty('display');
  });
  it.each([true, false])('sends ordered receipts and keeps native files and display text local, Electron=%s', async electron => {
    mocks.electron = electron;
    mocks.send.mockResolvedValue({ success: true, data: { started: true } });
    vi.mocked(fetch).mockResolvedValue({ ok: true, headers: new Headers(), json: async () => ({ data: {} }) } as Response);
    const state = setup();
    const content = '[附件: notes.pdf (notes.pdf)]\n  read';
    await runSendMessageStream(state.deps, content, images, display);
    const [user, assistant] = state.messages();
    expect(user).toMatchObject({ role: 'user', content, images });
    expect(user?.display).toBe(display);
    expect(assistant).not.toHaveProperty('display');
    const chatFiles = [
      { name: 'notes.pdf', path: 'notes.pdf', size: 3 },
      { name: 'a.png', path: 'a.png', size: 3, mimeType: 'image/png' },
    ];
    const payload = { content, images, chatFiles, role: 'user', projectId: 'p', entryType: 'agent', entryId: 'p' };
    if (electron) {
      expect(mocks.send).toHaveBeenCalledWith({ ...payload, sessionId: 's', streamId: expect.any(String) });
    } else {
      expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toEqual(payload);
    }
  });
  it.each([true, false])('marks a typed attachment header but leaves ordinary text unchanged, Electron=%s', async electron => {
    mocks.electron = electron;
    mocks.send.mockResolvedValue({ success: true });
    vi.mocked(fetch).mockResolvedValue({ ok: true, headers: new Headers(), json: async () => ({}) } as Response);
    for (const content of ['[附件: a.txt (a.txt)]\n  literal', 'ordinary [附件: a.txt (a.txt)]']) {
      await runSendMessageStream(setup().deps, content, []);
      const payload = electron ? mocks.send.mock.calls.at(-1)?.[0]
        : JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.body));
      expect(payload.content).toBe(content);
      if (content.startsWith('[附件:')) expect(payload.chatFiles).toEqual([]);
      else expect(payload).not.toHaveProperty('chatFiles');
    }
  });
  it('rejects inconsistent receipts before changing local history or sending', async () => {
    const state = setup();
    await expect(runSendMessageStream(state.deps, 'missing header', images, display)).rejects.toThrow('不匹配');
    expect(state.messages()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each([true, false])('propagates rejection to composer without accepted user history, Electron=%s', async electron => {
    mocks.electron = electron;
    mocks.send.mockResolvedValue({ success: false, error: { message: '当前模型不支持图片识别' } });
    vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({ error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } }) } as Response);
    const state = setup();
    const imageOnly = { text: '', files: display.files.slice(1) };
    await expect(runSendMessageStream(state.deps, '', images, imageOnly)).rejects.toThrow(/^当前模型不支持图片识别$/);
    expect(state.messages().some(message => message.role === 'user')).toBe(false);
    expect(state.messages().some(message => message.display)).toBe(false);
    if (electron) expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ content: '', images }));
  });
  it('checks actual current-session capability before invoking the message boundary', async () => {
    mocks.get.mockResolvedValue({ success: true, data: { modelCapability: { supportsVision: false } } });
    await expect(runSendMessageStream(setup().deps, '', images)).rejects.toThrow('当前模型不支持图片识别');
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
