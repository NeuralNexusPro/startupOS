// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  readSessionImage, sessionAttachmentUrl, statSessionAttachment,
} from '@originos/core/lib/integrations/electron/services/workspace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GET, HEAD } from '../route';

const request = {
  projectId: '设计组', sessionId: 's', entryId: '设计组', entryType: 'agent' as const, messageId: 'u & 1', index: 0,
};
const context = { params: Promise.resolve({ sessionId: 's' }) };
const files = [
  ['文 档 (1).pdf', Buffer.from('%PDF-1.4')],
  ['说明.txt', Buffer.from('中文内容')],
  ['模型.glb', Buffer.from([0, 1, 2, 255])],
  ['坏.txt', Buffer.from([0xff, 0xfe])],
  ['假.pdf', Buffer.from('<html>')],
  ['空.txt', Buffer.alloc(0)],
] as const;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
let root: string;
const url = (index = 0): string => `http://localhost${sessionAttachmentUrl({ ...request, index })}`;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-http-'));
  vi.stubEnv('DATA_ROOT', root);
  const directory = path.join(root, 'agents', request.entryId);
  const sessions = path.join(root, 'projects', request.projectId, 'sessions');
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  for (const [name, content] of files) {
    await fs.writeFile(path.join(directory, name), content);
  }
  await fs.writeFile(path.join(directory, '图.png'), png);
  await fs.writeFile(path.join(sessions, 's.json'), JSON.stringify({
    data: {
      sessionId: 's', projectContext: { projectId: request.projectId, currentPath: directory }, agentType: 'assistant',
      messages: [{
        id: request.messageId, role: 'user',
        content: `[附件: ${files.map(([name]) => `${name} (${name})`).join('、')}]\n`,
        metadata: { images: [{ path: '图.png', mimeType: 'image/png' }] },
      }],
    },
  }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('round-trips URL, HEAD stat and image blob without exposing paths', async () => {
  vi.stubGlobal('fetch', (input: string, options?: RequestInit) =>
    (options?.method === 'HEAD' ? HEAD : GET)(new Request(`http://localhost${input}`, options), context));
  expect(sessionAttachmentUrl(request)).not.toContain('path');
  const head = await HEAD(new Request(url()), context);
  expect(head.status).toBe(200);
  expect(head.body).toBeNull();
  expect(head.headers.get('cache-control')).toBe('private, no-store');
  expect(await statSessionAttachment(request)).toEqual({ size: png.length });
  const blob = await readSessionImage(request);
  expect(blob.type).toBe('image/png');
  expect(Buffer.from(await blob.arrayBuffer())).toEqual(png);
  await expect(readSessionImage({ ...request, index: 1 })).rejects.toThrow('图片不存在');
  await expect(statSessionAttachment({ ...request, messageId: 'other' })).rejects.toThrow('附件不存在');
});

it('streams the original bytes with safe download and preview headers', async () => {
  for (const [offset, [name, bytes]] of files.entries()) {
    const response = await GET(new Request(url(offset + 1)), context);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(bytes.length));
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const inline = [0, 1, 5].includes(offset);
    const disposition = response.headers.get('content-disposition')!;
    expect(disposition.startsWith(inline ? 'inline;' : 'attachment;')).toBe(true);
    expect(decodeURIComponent(disposition)).toContain(name);
    const previewType = offset === 0 ? 'application/pdf' : 'text/plain; charset=utf-8';
    expect(response.headers.get('content-type')).toBe(inline ? previewType : 'application/octet-stream');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  }
});

it('rejects extra paths, ambiguous queries, and missing files without exposing the data root', async () => {
  for (const input of [`${url()}&path=Agent.md`, `${url()}&index=1`, url().replace('&index=0', ''), url(-1)]) {
    expect((await GET(new Request(input), context)).status).toBe(400);
  }
  await fs.unlink(path.join(root, 'agents', request.entryId, '图.png'));
  for (const handler of [GET, HEAD]) {
    const response = await handler(new Request(url()), context);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  }
});
