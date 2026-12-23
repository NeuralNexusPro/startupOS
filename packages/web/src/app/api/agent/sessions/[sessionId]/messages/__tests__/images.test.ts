// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { ChatImageError } from '@originos/core/types/chat-image';
const mocks = vi.hoisted(() => ({ getSession: vi.fn(), addMessage: vi.fn(), prepare: vi.fn(), prompt: vi.fn(), subscribe: vi.fn(), state: vi.fn() }));
vi.mock('@originos/core/lib/features/agent', () => ({ agentSessionService: { getSession: mocks.getSession, addMessage: mocks.addMessage } }));
vi.mock('@originos/core/lib/features/agent/server', () => ({ assistantWindowService: { acquireLegacy: () => () => undefined }, agentManager: { getOrRestoreAgentRuntime: async () => ({ prepareChatImages: mocks.prepare, prompt: mocks.prompt, subscribe: mocks.subscribe, getSessionState: mocks.state, getContextTokenEstimate: () => undefined }) } }));
vi.mock('@originos/core/lib/integrations/pi-agent/session-restore', () => ({ assertSessionMessageOwnership: vi.fn(), toRestoreAgentSessionError: vi.fn() }));
import { POST } from '../route';
const image = { path: 'image.png', mimeType: 'image/png' };
beforeEach(() => {
  mocks.getSession.mockResolvedValue({ sessionId: 's', messages: [], projectContext: { projectId: 'p' } });
  mocks.addMessage.mockImplementation(async (_id, message) => ({ messages: [{ id: 'user', timestamp: 1, ...message }] }));
  mocks.prepare.mockResolvedValue([image]); mocks.prompt.mockResolvedValue(undefined);
  mocks.subscribe.mockReturnValue(() => undefined); mocks.state.mockResolvedValue({ messages: [] });
});
function request(content: string, images: unknown = [image]) { return POST(new NextRequest('http://localhost/api/agent/sessions/s/messages', { method: 'POST', body: JSON.stringify({ content, images }) }), { params: Promise.resolve({ sessionId: 's' }) }); }
it('rejects unsupported images before persisting or calling the model with a typed error', async () => {
  mocks.prepare.mockRejectedValue(new ChatImageError('VISION_NOT_SUPPORTED', '当前模型不支持图片识别'));
  const response = await request('');
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ success: false, error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } });
  expect(mocks.addMessage).not.toHaveBeenCalled(); expect(mocks.prompt).not.toHaveBeenCalled();
});
it('forwards image-only input and persists references without inline image bytes', async () => {
  await request('');
  expect(mocks.prompt).toHaveBeenCalledWith('', [image]);
  expect(mocks.addMessage).toHaveBeenCalledWith('s', expect.objectContaining({ content: '', metadata: { images: [image] } }), undefined);
});
it('preserves Markdown whitespace and line breaks', async () => {
  await request('  # Title\n\n    code\n');
  expect(mocks.prompt).toHaveBeenCalledWith('  # Title\n\n    code\n', [image]);
});
