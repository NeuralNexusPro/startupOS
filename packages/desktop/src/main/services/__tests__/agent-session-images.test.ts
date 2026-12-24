import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { ChatImageError } from '@originos/core/types/chat-image';
import { DefaultChannelMessageIngress, PiAgentChannelSessionGateway, StreamingSessionRuntimeAdapter } from '@originos/core/modules/channel-runtime';
import { IPC_CHANNELS } from '../../ipc-protocol';
const { handlers, mocks } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(), mocks: { getSession: vi.fn(), addMessage: vi.fn(), prepare: vi.fn(), prompt: vi.fn(), subscribe: vi.fn(), state: vi.fn() } }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn) } }));
vi.mock('@originos/core/lib/features/agent', () => ({ agentSessionService: { getSession: mocks.getSession, addMessage: mocks.addMessage } }));
vi.mock('@originos/core/lib/features/agent/server', () => ({
  assistantWindowService: { acquireLegacy: () => () => undefined, isManaged: () => false },
  agentManager: { getOrRestoreAgentRuntime: async () => ({ prepareChatImages: mocks.prepare, prompt: mocks.prompt, subscribe: mocks.subscribe, getSessionState: mocks.state, getContextTokenEstimate: () => undefined }) } }));
vi.mock('@originos/core/lib/integrations/pi-agent/session-restore', () => ({ assertSessionMessageOwnership: vi.fn(), toRestoreAgentSessionError: () => ({ code: "RESTORE_FAILED" }) }));
vi.mock('../agent-task-runtime-ipc', () => ({ AgentTaskRuntimeIpcController: class { registerHandlers() {} rememberSession() {} setUserMessagePending() {} setActiveStream() {} }, routeAgentSessionUserMessage: ({ promptChat }: { promptChat: () => Promise<void> }) => promptChat() }));
import { AgentSessionService } from '../agent-session-service';
const image = { path: 'image.png', mimeType: 'image/png' };
beforeEach(() => {
  handlers.clear(); new AgentSessionService();
  mocks.getSession.mockResolvedValue({ sessionId: 's', messages: [], projectContext: { projectId: 'p' } });
  mocks.addMessage.mockImplementation(async (_id, message) => ({ messages: [{ id: 'user', timestamp: 1, ...message }] }));
  mocks.prepare.mockResolvedValue([image]); mocks.prompt.mockResolvedValue(undefined);
  mocks.subscribe.mockReturnValue(() => undefined); mocks.state.mockResolvedValue({ messages: [] });
});
function request(channel: string, fields: Record<string, unknown> = {}) {
  return handlers.get(channel)!({ sender: { isDestroyed: () => false, send: vi.fn() } },
    { sessionId: 's', content: '', images: [image], ...fields });
}
it.each([IPC_CHANNELS.AGENT_SESSION_MESSAGE, IPC_CHANNELS.AGENT_SESSION_MESSAGE_STREAM])('returns structured image refusal before accepting %s', async (channel) => {
  mocks.prepare.mockRejectedValue(new ChatImageError('VISION_NOT_SUPPORTED', '当前模型不支持图片识别'));
  expect(await request(channel)).toMatchObject({ success: false, error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } });
  expect(mocks.addMessage).not.toHaveBeenCalled(); expect(mocks.prompt).not.toHaveBeenCalled();
});
it('passes image-only IPC input and retains its history reference', async () => {
  await request(IPC_CHANNELS.AGENT_SESSION_MESSAGE);
  expect(mocks.prompt).toHaveBeenCalledWith('', [image]);
  expect(mocks.addMessage).toHaveBeenCalledWith('s', expect.objectContaining({ content: '', metadata: { images: [image] } }), undefined);
});

function enableChannelIngress() {
  const gateway = new PiAgentChannelSessionGateway({
    launch: vi.fn(), getSession: mocks.getSession, addMessage: mocks.addMessage,
    getOrRestoreRuntime: async () => ({
      prepareChatImages: mocks.prepare, prompt: mocks.prompt, subscribe: mocks.subscribe, abort: vi.fn(),
    }),
  });
  new AgentSessionService(undefined, new DefaultChannelMessageIngress(new StreamingSessionRuntimeAdapter(gateway, gateway)));
}

const content = '[附件: a.pdf (a.pdf)、a-1.pdf (a-1.pdf)]\n  text\n';
const chatFiles = [
  { name: 'a.pdf', path: 'a.pdf', size: 4 },
  { ...image, name: image.path, size: 9 },
  { name: 'a-1.pdf', path: 'a-1.pdf', size: 5, mimeType: 'application/pdf' },
];
it.each([false, true])('streams mixed files in upload order without modifying the prompt, channel=%s', async channel => {
  const directory = await mkdtemp(join(tmpdir(), 'os24-session-'));
  vi.stubEnv('DATA_ROOT', directory);
  try {
    const { AgentSessionService: Store } = await vi.importActual<typeof import('@originos/core/lib/features/agent')>(
      '@originos/core/lib/features/agent',
    );
    const store = new Store();
    await store.createSession({ sessionId: 's', projectId: 'p', projectName: 'Project', agentType: 'assistant' });
    mocks.getSession.mockImplementation(store.getSession.bind(store));
    mocks.addMessage.mockImplementation(store.addMessage.bind(store));
    if (channel) enableChannelIngress();
    const result = await request(IPC_CHANNELS.AGENT_SESSION_MESSAGE_STREAM, { projectId: 'p', content, chatFiles });
    expect(result).toMatchObject({ success: true, data: { started: true } });
    await vi.waitFor(() => expect(mocks.prompt).toHaveBeenCalledWith(content, [image]));
    const saved = await new Store().getSession('s', 'p');
    expect(saved?.messages).toHaveLength(1);
    expect(saved?.messages[0]).toMatchObject({ role: 'user', content });
    expect(saved?.messages[0]?.metadata).toEqual({ images: [image], chatFiles });
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
it.each([false, true])('persists an explicit empty list for a typed marker, channel=%s', async channel => {
  if (channel) enableChannelIngress();
  mocks.prepare.mockResolvedValue([]);
  await request(IPC_CHANNELS.AGENT_SESSION_MESSAGE_STREAM, { content, images: [], chatFiles: [] });
  await vi.waitFor(() => expect(mocks.prompt).toHaveBeenCalledOnce());
  expect(mocks.prompt.mock.calls[0]?.[0]).toBe(content);
  expect(mocks.addMessage).toHaveBeenCalledOnce();
  expect(mocks.addMessage).toHaveBeenCalledWith('s', {
    role: 'user', content, metadata: { chatFiles: [] },
  }, channel ? 'p' : undefined);
});
it.each([false, true])('refuses mismatched file references before accepting a stream, channel=%s', async channel => {
  if (channel) enableChannelIngress();
  const result = await request(IPC_CHANNELS.AGENT_SESSION_MESSAGE_STREAM, { content, chatFiles: [...chatFiles].reverse() });
  expect(result).toMatchObject({ success: false, error: { code: 'INVALID_CHAT_FILES' } });
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.addMessage).not.toHaveBeenCalled();
  expect(mocks.prompt).not.toHaveBeenCalled();
});
