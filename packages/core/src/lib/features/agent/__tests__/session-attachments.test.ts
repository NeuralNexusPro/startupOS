// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSessionAttachment } from '../session-attachments';
import { CHAT_IMAGE_LIMITS } from '../../../../types/chat-image';

const request = { sessionId: 's1', projectId: 'p', entryType: 'agent', entryId: 'p', messageId: 'u', index: 0 };
const image = { path: 'image.png', mimeType: 'image/png' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const document = { name: '文档 (1).pdf', path: '文档 (1).pdf', size: 6 };
const message = {
  id: 'u', role: 'user', content: '[附件: 文档 (1).pdf (文档 (1).pdf)]\n',
  metadata: { images: [image], chatFiles: [document, { ...image, name: image.path, size: png.length }] },
};
let root: string;
let directory: string;
let sessionFile: string;

async function save(overrides: Record<string, unknown> = {}) {
  const data = {
    sessionId: 's1', agentType: 'assistant', messages: [message],
    projectContext: { projectId: 'p', entryType: 'agent', entryId: 'p', currentPath: directory },
    ...overrides,
  };
  await fs.writeFile(sessionFile, JSON.stringify({ data }));
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-session-'));
  vi.stubEnv('DATA_ROOT', root);
  directory = path.join(root, 'agents', 'p');
  sessionFile = path.join(root, 'projects', 'p', 'sessions', 's1.json');
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(path.dirname(sessionFile), { recursive: true });
  await save();
  await fs.writeFile(path.join(directory, document.path), '%PDF-2');
  await fs.writeFile(path.join(directory, image.path), png);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('scoped session attachments', () => {
  it('serves the exact indexed file, never reopens the path during streaming, and leaves history untouched', async () => {
    const before = await fs.readFile(sessionFile, 'utf8');
    const [stat, stream, preview] = await Promise.all([
      readSessionAttachment(request, 'stat'),
      readSessionAttachment(request, 'stream'),
      readSessionAttachment({ ...request, index: 1 }, 'image'),
    ]);
    expect(stat).toEqual({ size: 6 });
    expect(stream).toMatchObject({ size: 6, name: document.name, contentType: 'application/pdf' });
    const original = path.join(directory, document.path);
    await fs.rename(original, original + '.old');
    await fs.writeFile(original, 'forged');
    expect(await new Response(stream.body).text()).toBe('%PDF-2');
    expect(preview.mimeType).toBe('image/png');
    expect(Buffer.from(preview.bytes)).toEqual(png);
    await expect(readSessionAttachment(request, 'image')).rejects.toThrow('附件不存在');
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(before);
  });

  it('supports old project drawings and role-agent images without upload logs', async () => {
    await save({
      agentType: 'project', projectContext: { projectId: 'p', currentPath: 'data/projects/p' },
      messages: [{ id: 'u', role: 'user', content: '[附件: 图纸.dwg (图纸.dwg)]\n' }],
    });
    const drawing = path.join(root, 'projects', 'p', '图纸.dwg');
    await fs.writeFile(drawing, '');
    await fs.truncate(drawing, 100 * 1024 * 1024);
    expect(await readSessionAttachment(request, 'stat')).toEqual({ size: 100 * 1024 * 1024 });
    const stream = await readSessionAttachment(request, 'stream');
    expect(stream.contentType).toBe('application/octet-stream');
    await stream.body?.cancel();
    await save({
      agentType: 'role-agent', projectContext: { projectId: 'p', currentPath: 'agents/p' },
      messages: [{ id: 'u', role: 'user', content: '', metadata: { images: [image] } }],
    });
    expect(await readSessionAttachment({ ...request, entryType: 'role-agent' }, 'image'))
      .toMatchObject({ mimeType: 'image/png' });
  });

  it('checks every scope field, rejects extra paths, and revalidates session changes even after a cache hit', async () => {
    await readSessionAttachment(request, 'stat');
    for (const change of [
      { projectId: '../p' }, { projectId: 'other' }, { entryId: 'other' }, { entryType: 'role-agent' },
      { sessionId: '../s1' }, { sessionId: 's2' }, { messageId: 'other' }, { index: 2 },
      { index: -1 }, { index: 0.5 }, { index: '0' }, { path: document.path }, { basePath: directory },
    ]) {
      await expect(readSessionAttachment({ ...request, ...change }, 'stat')).rejects.toThrow('附件不存在');
    }
    for (const overrides of [
      { sessionId: 'other' }, { agentType: 'role-agent' }, { messages: [message, message] },
      { messages: [{ ...message, role: 'assistant' }] },
      { messages: [{ ...message, metadata: { ...message.metadata, internal: true } }] },
      { messages: [{ ...message, metadata: { chatFiles: [] } }] },
      { projectContext: { projectId: 'p', currentPath: path.join(root, 'agents', 'q') } },
      { projectContext: { projectId: 'p', currentPath: path.join(root, 'projects', 'p') } },
      { projectContext: { projectId: 'other', currentPath: directory } },
      { projectContext: { projectId: 'p', currentPath: 'data/agents/../agents/p' } },
      { projectContext: { projectId: 'p', currentPath: os.tmpdir() } },
    ]) {
      await save(overrides);
      await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    }
  });

  it('denies missing, resized, linked files and symlinked working directories or session snapshots', async () => {
    const filename = path.join(directory, document.path);
    const target = path.join(root, 'secret.pdf');
    await fs.writeFile(target, '%PDF-1');
    await fs.truncate(filename, 5);
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    await fs.unlink(filename);
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    await fs.symlink(target, filename);
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    await fs.unlink(filename);
    await fs.link(target, filename);
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    await fs.unlink(filename);
    await fs.writeFile(filename, '%PDF-1');
    await fs.rename(directory, directory + '-real');
    await fs.symlink(directory + '-real', directory, 'dir');
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
    await fs.unlink(directory);
    await fs.rename(directory + '-real', directory);
    await fs.rename(sessionFile, sessionFile + '-real');
    await fs.symlink(sessionFile + '-real', sessionFile);
    await expect(readSessionAttachment(request, 'stat')).rejects.toThrow('附件不存在');
  });

  it('rejects spoofed images, missing images and over-budget old images without breaking another attachment', async () => {
    const filename = path.join(directory, image.path);
    await fs.writeFile(filename, Buffer.alloc(png.length));
    await expect(readSessionAttachment({ ...request, index: 1 }, 'stream')).rejects.toThrow('附件不存在');
    await fs.unlink(filename);
    await expect(readSessionAttachment({ ...request, index: 1 }, 'image')).rejects.toThrow('附件不存在');
    await expect(readSessionAttachment(request, 'stat')).resolves.toEqual({ size: 6 });
    await save({ messages: [{ ...message, metadata: { images: [image] } }] });
    await fs.writeFile(filename, png);
    await fs.truncate(filename, CHAT_IMAGE_LIMITS.maxBytes + 1);
    await expect(readSessionAttachment(request, 'image')).rejects.toThrow('附件不存在');
  });
});
