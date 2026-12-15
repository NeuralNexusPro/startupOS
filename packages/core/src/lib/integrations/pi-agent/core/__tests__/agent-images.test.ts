// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@originos/pi-agent-adapter';
import { OriginOSAgent } from '../agent';
import { updateUserConfig } from '../../../../features/user-config';

let root: string;
let previous: string | undefined;
let agent: OriginOSAgent;
const ref = { path: 'image.png', mimeType: 'image/png' as const };
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-runtime-'));
  previous = process.env['DATA_ROOT']; process.env['DATA_ROOT'] = root;
  await fs.writeFile(path.join(root, ref.path), bytes);
  updateUserConfig({ llm: { provider: 'anthropic', model: 'vision', supportsVision: true } });
  agent = new OriginOSAgent({ systemPrompt: 'test', sessionId: 'image-session', completionGuardEnabled: false,
    model: { id: 'vision', name: 'vision', provider: 'anthropic', api: 'anthropic-messages', baseUrl: 'https://example.test', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 } });
  agent.setChatImageRoot(root);
});
afterEach(async () => { agent.destroy(); if (previous === undefined) delete process.env['DATA_ROOT']; else process.env['DATA_ROOT'] = previous; await fs.rm(root, { recursive: true, force: true }); });

function runtime() { return (agent as unknown as { agent: { prompt: ReturnType<typeof vi.fn>; state: { messages: AgentMessage[] } } }).agent; }

it('passes real image blocks to Pi for image-only and text/image messages', async () => {
  await agent.prompt('', [ref]);
  const sent = runtime().prompt.mock.calls[0]?.[0] as { content: unknown[]; metadata: unknown };
  expect(sent.content).toContainEqual({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
  expect(sent.metadata).toEqual({ images: [ref] });
  expect(agent.getChatModelCapability().supportsVision).toBe(true);
  updateUserConfig({ llm: { supportsVision: false } });
  await expect(agent.prompt('new', [ref])).rejects.toMatchObject({ code: 'VISION_NOT_SUPPORTED' });
  expect(runtime().prompt).toHaveBeenCalledTimes(1);
});

it('restores references to image blocks and publishes history without base64', async () => {
  agent.replacePersistedMessages([{ role: 'user', content: '', timestamp: 1, metadata: { images: [ref] } }]);
  await agent.prompt('continue');
  expect(runtime().state.messages[0]?.content).toContainEqual({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
  expect(JSON.stringify(await agent.getSessionState())).not.toContain(bytes.toString('base64'));
  expect(JSON.stringify(await agent.getSessionState())).toContain('image.png');
});

it('attaches images to the visible reply in the task-runtime message array', async () => {
  await agent.prompt([{ role: 'user', content: 'internal', timestamp: 1 }, { role: 'user', content: '', timestamp: 2 }], [ref], { completionPolicy: 'task_runtime', internalMessageIndexes: [0] });
  const sent = runtime().prompt.mock.calls[0]?.[0] as Array<{ content: unknown }>;
  expect(sent[1]?.content).toContainEqual({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
});

it('keeps reference history but omits image bytes after disabling vision or deleting an upload', async () => {
  agent.replacePersistedMessages([{ role: 'user', content: '', timestamp: 1, metadata: { images: [ref] } }]);
  await agent.prompt('continue');
  updateUserConfig({ llm: { supportsVision: false } });
  await agent.prompt('text only');
  expect(JSON.stringify(runtime().state.messages)).not.toContain(bytes.toString('base64'));
  updateUserConfig({ llm: { supportsVision: true } });
  await fs.unlink(path.join(root, ref.path));
  await agent.prompt('still text only');
  expect(JSON.stringify(await agent.getSessionState())).toContain('image.png');
  expect(runtime().prompt).toHaveBeenCalledTimes(3);
});
