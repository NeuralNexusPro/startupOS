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
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ sessionId: 's', messages: [], projectContext: { projectId: 'p' } });
  mocks.addMessage.mockImplementation(async (_id, message) => ({ messages: [{ id: 'user', timestamp: 1, ...message }] }));
  mocks.prepare.mockResolvedValue([image]); mocks.prompt.mockResolvedValue(undefined);
  mocks.subscribe.mockReturnValue(() => undefined); mocks.state.mockResolvedValue({ messages: [] });
});
function request(content: string, images: unknown = [image], fields: Record<string, unknown> = {}, stream = false): Promise<Response> {
  return POST(new NextRequest('http://localhost/api/agent/sessions/s/messages', {
    method: 'POST', headers: { Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify({ content, images, ...fields }),
  }), { params: Promise.resolve({ sessionId: 's' }) });
}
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

const document = { name: '笔记 (1).pdf', path: '笔记 (1).pdf', size: 12, mimeType: 'application/pdf' };
const content = '[附件: 笔记 (1).pdf (笔记 (1).pdf)]\n  # Title\n\n    code\n';
it('streams and persists validated top-level references alongside images without changing model input', async () => {
  const chatFiles = [{ ...image, name: image.path, size: 10 }, document];
  const response = await request(content, [image], { chatFiles, metadata: { channel: 'ui', chatFiles: [{ data: 'hidden' }] } }, true);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const events = await response.text();
  const firstEvent = JSON.parse(events.split('\n')[0]!.slice('data: '.length));
  expect(firstEvent).toMatchObject({ type: 'user_message', data: { content, metadata: { chatFiles, images: [image] } } });
  expect(events).not.toContain('hidden');
  expect(mocks.addMessage).toHaveBeenNthCalledWith(1, 's', expect.objectContaining({
    role: 'user', content, metadata: { channel: 'ui', images: [image], chatFiles },
  }), undefined);
  expect(mocks.prompt).toHaveBeenCalledWith(content, [image]);
});
it.each([true, false])('distinguishes typed headers from old clients and blocks nested metadata injection, marker=%s', async marker => {
  mocks.prepare.mockResolvedValue([]);
  await request(content, [], { ...(marker && { chatFiles: [] }), metadata: { chatFiles: [document] } });
  const saved = mocks.addMessage.mock.calls[0]?.[1];
  expect(saved.content).toBe(content);
  if (marker) {
    expect(saved.metadata.chatFiles).toEqual([]);
  } else {
    expect(saved.metadata).not.toHaveProperty('chatFiles');
  }
  expect(mocks.prompt).toHaveBeenCalledWith(content, []);
});
it.each([
  { chatFiles: [{ ...document, path: '../secret' }] },
  { chatFiles: [{ ...document, data: 'aW5saW5l' }] },
  { chatFiles: [document], role: 'assistant' },
  { chatFiles: [document], images: [image] },
  { chatFiles: [document], content: 'missing header' },
])('rejects invalid file metadata before saving or invoking the model', async fields => {
  const response = await request(content, [], fields);
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ success: false, error: { code: 'INVALID_CHAT_FILES' } });
  expect(mocks.addMessage).not.toHaveBeenCalled();
  expect(mocks.prompt).not.toHaveBeenCalled();
});
