import { beforeEach, expect, it, vi } from 'vitest';
import { ChatImageError } from '@originos/core/types/chat-image';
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
function request(channel: string) { return handlers.get(channel)!({ sender: { isDestroyed: () => false, send: vi.fn() } }, { sessionId: 's', content: '', images: [image] }); }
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
