import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readSessionImage, statSessionAttachment } from '@originos/core/lib/integrations/electron/services/workspace';
import { IPC_CHANNELS } from '../../ipc-protocol';
import { WorkspaceService } from '../workspace-service';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, request: unknown) => Promise<unknown>>());
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (event: unknown, request: unknown) => Promise<unknown>) => handlers.set(channel, fn) } }));
vi.mock('@originos/core/lib/integrations/electron/env', () => ({
  isElectron: () => true,
  getIpcRenderer: () => ({ invoke: (channel: string, request: unknown) => handlers.get(channel)!(null, request) }),
}));

const request = {
  sessionId: 's', projectId: 'p', entryType: 'agent' as const, entryId: 'p', messageId: 'u', index: 0,
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-ipc-'));
  vi.stubEnv('DATA_ROOT', root);
  const currentPath = path.join(root, 'agents', 'p');
  const sessions = path.join(root, 'projects', 'p', 'sessions');
  await fs.mkdir(currentPath, { recursive: true });
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(currentPath, '图.png'), png);
  await fs.writeFile(path.join(currentPath, '图纸.dwg'), Buffer.from([0, 1, 2, 255]));
  await fs.writeFile(path.join(sessions, 's.json'), JSON.stringify({
    data: {
      sessionId: 's', agentType: 'assistant', projectContext: { projectId: 'p', currentPath },
      messages: [{
        id: 'u', role: 'user', content: '[附件: 图纸.dwg (图纸.dwg)]\n',
        metadata: { images: [{ path: '图.png', mimeType: 'image/png' }] },
      }],
    },
  }));
  handlers.clear();
  new WorkspaceService();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it('uses matching renderer/main IPC channels and sends only image bytes or file size', async () => {
  expect(await statSessionAttachment({ ...request, index: 1 })).toEqual({ size: 4 });
  const blob = await readSessionImage(request);
  expect(blob.type).toBe('image/png');
  expect(Buffer.from(await blob.arrayBuffer())).toEqual(png);
  await expect(readSessionImage({ ...request, index: 1 })).rejects.toThrow('附件不存在');
});

it('fails closed for supplied paths, wrong scopes and missing files without leaking paths', async () => {
  const stat = handlers.get(IPC_CHANNELS.SESSION_ATTACHMENT_STAT)!;
  const rejected = await stat(null, { ...request, path: '图.png' });
  expect(rejected).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  expect(JSON.stringify(rejected)).not.toContain(root);
  await expect(statSessionAttachment({ ...request, entryId: 'other' })).rejects.toThrow('附件不存在');
  await fs.unlink(path.join(root, 'agents', 'p', '图.png'));
  await expect(readSessionImage(request)).rejects.toThrow('附件不存在');
});
