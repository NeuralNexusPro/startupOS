import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopProofStorage } from '../collaboration-standalone-recovery';
import { createLocalBatchHost } from '../local-batch-host';

const storage: DesktopProofStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async value => Buffer.from(value),
  decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
};
let base: string;
let root: string;
const confirmDirectory = vi.fn(async () => false);
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'local-batch-host-')));
  root = path.join(base, 'data');
  vi.stubEnv('DATA_ROOT', root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

it('C10 空数据根自动装配，忽略残留损坏配置，保持工具身份，逐次核对会话读取器', async () => {
  const first = (await createLocalBatchHost({ root, storage, confirmDirectory }))!;
  expect(first.capacity.available).toBe(8);
  expect(first.authorizeRun({ action: 'capabilities' })).toBe(true);
  expect(first.dependencies.standaloneBatchHost.toolName).toBe('submit_flow_manifest_v1');
  const item = first.dependencies.standaloneItemHost;
  if (item.executionMode !== 'agent-session-v1') throw new Error('缺少会话宿主');
  expect(item.toolName).toBe('flow_item_session_v1');
  expect(item.isSessionReader(first.sessionReader)).toBe(true);
  expect(item.executionTool).toBeUndefined();
  expect(item.authorizeSupplement).toBeUndefined();
  expect(await readdir(base)).toEqual(['data']);
  expect(await readdir(root)).toEqual([]);
  const file = path.join(base, 'batch-host.json');
  await writeFile(file, '{invalid');
  const second = (await createLocalBatchHost({ root, storage, confirmDirectory }))!;
  expect(second.dependencies.standaloneItemHost.toolName).toBe(item.toolName);
  expect(item.isSessionReader(second.sessionReader)).toBe(false);
  expect(await readFile(file, 'utf8')).toBe('{invalid');
  expect(confirmDirectory).not.toHaveBeenCalled();
  const runId = 'run-board-' + randomUUID();
  expect(first.authorizeRun({ definitionId: '../foreign', runId })).toBe(false);
  expect(first.authorizeRun({ definitionId: 'notes', runId: 'run-board-fake' })).toBe(false);
  vi.stubEnv('DATA_ROOT', base);
  expect(first.authorizeRun({ action: 'capabilities' })).toBe(false);
  expect(first.authorizeRun({ definitionId: 'notes', runId })).toBe(false);
  expect(item.isSessionReader(first.sessionReader)).toBe(false);
}, 30000);

it('C10 非当前根、目录链接或安全存储不可用时不登记', async () => {
  const unavailable = { ...storage, isAsyncEncryptionAvailable: async () => false };
  expect(await createLocalBatchHost({ root, storage: unavailable, confirmDirectory })).toBeUndefined();
  expect(await createLocalBatchHost({ root: base, storage, confirmDirectory })).toBeUndefined();
  await symlink(base, root);
  expect(await createLocalBatchHost({ root, storage, confirmDirectory })).toBeUndefined();
  expect(confirmDirectory).not.toHaveBeenCalled();
});
