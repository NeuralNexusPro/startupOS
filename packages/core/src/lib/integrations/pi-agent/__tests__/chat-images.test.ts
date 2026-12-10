// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readChatImages, prepareChatImages, getChatModelCapability, CHAT_IMAGE_LIMITS } from '../chat-images';
import { hasChatMessage } from '../../../../types/chat-image';
import { updateUserConfig, readUserConfigWithProductDefaults, persistRuntimeLLMConfig } from '../../../features/user-config';
import { normalizeRuntimeLLMConfig } from '../llm-config';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const image = { path: 'a.png', mimeType: 'image/png' as const };
let root: string;
let previousRoot: string | undefined;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-images-'));
  previousRoot = process.env['DATA_ROOT'];
  process.env['DATA_ROOT'] = root;
  await fs.writeFile(path.join(root, image.path), png);
});
afterEach(async () => {
  if (previousRoot === undefined) delete process.env['DATA_ROOT']; else process.env['DATA_ROOT'] = previousRoot;
  await fs.rm(root, { recursive: true, force: true });
});

describe('multimodal image boundary', () => {
  it('defaults old configuration to false and accepts only an exact actual model match', () => {
    updateUserConfig({ llm: { provider: 'openai-compatible', model: 'model-a' } });
    expect(readUserConfigWithProductDefaults().llm?.supportsVision).toBe(false);
    expect(normalizeRuntimeLLMConfig({ model: 'old' })?.supportsVision).toBe(false);
    expect(getChatModelCapability({ provider: 'openai', id: 'model-a' }).supportsVision).toBe(false);
    updateUserConfig({ llm: { supportsVision: true } });
    expect(getChatModelCapability({ provider: 'openai', id: 'model-a' }).supportsVision).toBe(true);
    expect(getChatModelCapability({ provider: 'openai', id: 'different' }).supportsVision).toBe(false);
    expect(getChatModelCapability({ provider: 'anthropic', id: 'model-a' }).supportsVision).toBe(false);
  });

  it('keeps provider switches independent and resets changed models', () => {
    persistRuntimeLLMConfig({ provider: 'openai-compatible', model: 'a', supportsVision: true });
    updateUserConfig({ llm: { provider: 'anthropic', model: 'b', supportsVision: false } });
    expect(getChatModelCapability({ provider: 'openai', id: 'a' }).supportsVision).toBe(true);
    updateUserConfig({ llm: { supportsVision: true } });
    updateUserConfig({ llm: { model: 'c' } });
    expect(getChatModelCapability({ provider: 'anthropic', id: 'c' }).supportsVision).toBe(false);
  });

  it('uses the latest switch before reading images and supports image-only input', async () => {
    const model = { provider: 'openai', id: 'a' };
    updateUserConfig({ llm: { provider: 'openai-compatible', model: 'a', supportsVision: true } });
    expect(await prepareChatImages(root, model, [image])).toEqual([image]);
    const blocks = await readChatImages(root, [image]);
    expect(blocks).toEqual([{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]);
    updateUserConfig({ llm: { supportsVision: false } });
    await expect(prepareChatImages(root, model, [image])).rejects.toMatchObject({ code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' });
    expect(await prepareChatImages(undefined, model, [])).toEqual([]);
    expect(hasChatMessage('', [image])).toBe(true);
    expect(hasChatMessage('  ', [])).toBe(false);
    expect(hasChatMessage('[附件: report.pdf]', [])).toBe(true);
    expect(() => hasChatMessage('text', { path: 'bad' })).toThrow('图片引用格式无效');
  });

  it('rejects traversal, absolute paths, symlinks and another workspace', async () => {
    await fs.symlink(path.join(root, 'a.png'), path.join(root, 'link.png'));
    for (const file of ['../a.png', path.join(root, 'a.png'), 'link.png', '..\\a.png']) {
      await expect(readChatImages(root, [{ ...image, path: file }])).rejects.toMatchObject({ code: 'IMAGE_PATH_FORBIDDEN' });
    }
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await expect(readChatImages(other, [image])).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
  });

  it('rejects spoofed MIME, raw base64 and unsupported types', async () => {
    await fs.writeFile(path.join(root, 'fake.png'), 'not an image');
    for (const ref of [{ ...image, mimeType: 'image/jpeg' }, { ...image, data: 'raw' }, { ...image, mimeType: 'image/svg+xml' }, { ...image, path: 'fake.png' }]) {
      await expect(readChatImages(root, [ref])).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
    }
  });

  it('enforces count, per-image and aggregate limits', async () => {
    await expect(readChatImages(root, Array.from({ length: 11 }, () => image))).rejects.toMatchObject({ code: 'IMAGE_LIMIT_EXCEEDED' });
    await fs.truncate(path.join(root, 'a.png'), CHAT_IMAGE_LIMITS.maxBytes + 1);
    await expect(readChatImages(root, [image])).rejects.toMatchObject({ code: 'IMAGE_LIMIT_EXCEEDED' });
    await fs.truncate(path.join(root, 'a.png'), CHAT_IMAGE_LIMITS.maxBytes);
    await expect(readChatImages(root, [image, image, image])).rejects.toMatchObject({ code: 'IMAGE_LIMIT_EXCEEDED' });
    expect((await readChatImages(root, [image, image])).length).toBe(2);
  });
});

it('updates active provider capabilities through canonical or alias map keys', () => {
  updateUserConfig({ llm: { provider: 'openai-compatible', model: 'a', supportsVision: true } });
  updateUserConfig({ llmProviders: { openai: { supportsVision: false } } });
  expect(getChatModelCapability({ provider: 'openai', id: 'a' }).supportsVision).toBe(false);
  updateUserConfig({ llmProviders: { azure: { model: 'azure-model', supportsVision: true } } });
  expect(getChatModelCapability({ provider: 'azure-openai-responses', id: 'azure-model' }).supportsVision).toBe(true);
});
