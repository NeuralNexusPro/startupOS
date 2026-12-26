import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { isUint8Array } from 'node:util/types';
import { z } from 'zod';

import { getDataRoot } from '../../paths';
import { boardAttachmentFileName, maxBoardFileBytes, validateBoardFile } from './board-attachment';
import { boardRequestDigest, requestFile, type BoardLaunchRequest } from './board-request';
import { getPublishedAgentCollaboration } from './definition';
import { collaborationIdPattern } from './editor';
import type { BoardAttachment } from './types';

const staging = '.board-uploads';
const ttl = 24 * 60 * 60 * 1000;
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const pin = z.string().regex(/^[a-f0-9]{64}$/);
const record = z.object({
  version: z.literal('1'), createdAt: z.string().datetime(), updatedAt: z.string().datetime(),
  data: z.object({ owner: pin, files: z.array(pin).min(1).max(100) }),
});

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError('附件已失效、被替换或不属于本次协作，请重新上传');
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof TypeError && !('code' in error)) throw error;
    throw new TypeError('附件无法核验，请重新上传');
  }
}

async function exists(file: string) {
  try { await fs.lstat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Resolve the configured root once, then refuse every linked component beneath it. */
async function directory(root: string, parts: string[], create = false) {
  check((await fs.lstat(root)).isDirectory());
  let current = await fs.realpath(root);
  for (const part of ['agent-collaborations', ...parts]) {
    check(part && part !== '.' && part !== '..' && !/[\\/]/.test(part));
    current = path.join(current, part);
    if (create) {
      try { await fs.mkdir(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    check((await fs.lstat(current)).isDirectory() && await fs.realpath(current) === current);
  }
  return current;
}

function identity(stat: BigIntStats) {
  check(stat.isFile() && stat.nlink === 1n && !(stat.mode & 0o111n));
  return digest([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('-'));
}

async function current(file: string) {
  check(await fs.realpath(file) === file);
  return identity(await fs.lstat(file, { bigint: true }));
}

/** Bound each read before allocation. Compare both the opened inode and its name across the read. */
async function read(file: string, receipt?: BoardAttachment, expected?: string) {
  const before = await current(file);
  check(constants.O_NOFOLLOW && (!expected || before === expected));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    check(identity(stat) === before && size > 0 && (receipt ? size === receipt.size : size <= 16 * 1024));
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      check(bytesRead);
      offset += bytesRead;
    }
    check(identity(await handle.stat({ bigint: true })) === before && await current(file) === before);
    if (receipt) check(digest(bytes) === receipt.sha256);
    return bytes;
  } finally { await handle.close(); }
}

async function write(file: string, bytes: Buffer | string) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    const version = identity(await handle.stat({ bigint: true }));
    check(await current(file) === version);
    return version;
  } finally { await handle.close(); }
}

async function savePins(file: string, owner: string, files: string[]) {
  const now = new Date().toISOString();
  await write(file, JSON.stringify({ version: '1', createdAt: now, updatedAt: now, data: { owner, files } }));
}

async function loadPins(file: string, owner: string, count: number, temporary = false) {
  const saved = record.parse(JSON.parse((await read(file)).toString('utf8')));
  check(saved.data.owner === owner && saved.data.files.length === count);
  if (temporary) check(Date.now() - Date.parse(saved.createdAt) < ttl);
  return saved.data.files;
}

// Only generated staging directories expire. A crash during copying leaves one such directory,
// while accepted inputs have already moved out of this tree.
async function collectExpired(parent: string) {
  const cutoff = Date.now() - ttl;
  for await (const entry of await fs.opendir(parent)) {
    if (!entry.isDirectory() || !z.string().uuid().safeParse(entry.name).success) continue;
    const folder = path.join(parent, entry.name);
    const stat = await fs.lstat(folder).catch(() => undefined);
    if (stat?.isDirectory() && stat.mtimeMs <= cutoff && await fs.realpath(parent) === parent) {
      await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

type Target = Pick<BoardLaunchRequest, 'definitionId' | 'version'>;

function uploadOwner({ definitionId, version }: Target, { id, name, size, sha256 }: BoardAttachment) {
  return digest(JSON.stringify([definitionId, version, id, name, size, sha256]));
}

export async function stageBoardAttachment(
  { definitionId, version, name, bytes }: Target & { name: string; bytes: Uint8Array }, root = getDataRoot(),
): Promise<BoardAttachment> {
  check(typeof definitionId === 'string' && collaborationIdPattern.test(definitionId) && Number.isSafeInteger(version)
    && version > 0 && typeof name === 'string' && isUint8Array(bytes));
  if (!bytes.byteLength || bytes.byteLength > maxBoardFileBytes) throw new TypeError('单个附件须大于 0 字节且不超过 32 MiB');
  const data = Buffer.from(bytes);
  return guarded(async () => {
    const versions = await directory(root, [definitionId, 'versions']);
    await current(path.join(versions, `v${version}.json`));
    const published = await getPublishedAgentCollaboration(definitionId, version, root);
    check(published?.id === definitionId && published.version === version && published.status === 'published');
    validateBoardFile(name, data, published.deliveries.some(step => step.execution?.mode === 'forEach'));
    const receipt = { id: randomUUID(), name, size: data.length, sha256: digest(data) };
    const parent = await directory(root, [staging], true);
    await collectExpired(parent);
    const folder = path.join(parent, receipt.id);
    await fs.mkdir(folder, { mode: 0o700 });
    try {
      const versionPin = await write(path.join(folder, boardAttachmentFileName(receipt)), data);
      await savePins(path.join(folder, 'receipt.json'), uploadOwner({ definitionId, version }, receipt), [versionPin]);
      return receipt;
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true });
      throw error;
    }
  });
}

export async function checkBoardInputPaths(input: BoardLaunchRequest, root: string, runId: string) {
  if (!input.attachments) return;
  await guarded(async () => {
    const versions = await directory(root, [input.definitionId, 'versions']);
    await current(path.join(versions, `v${input.version}.json`));
    const base = await fs.realpath(root);
    const index = requestFile(base, input.requestId);
    if (await exists(path.dirname(index))) await directory(base, ['.board-requests']);
    if (await exists(index)) await current(index);
    const binding = path.join(base, 'agent-collaborations', input.definitionId, 'runs', runId, 'binding.json');
    if (await exists(binding)) await current(binding);
  });
}

export async function prepareBoardInputs(
  input: BoardLaunchRequest, root: string, runId: string, batch: boolean,
) {
  const { attachments, definitionId } = input;
  if (!attachments) return;
  await guarded(async () => {
    const parent = await directory(root, [definitionId, 'runs'], true);
    const target = path.join(parent, runId);
    await directory(root, ['.board-requests'], true);
    if (await exists(target)) {
      // Recovery after copying, including a lost binding. Never fill gaps from a new upload.
      await openBoardInputs(input, root, runId);
      return;
    }
    const temp = path.join(await directory(root, [staging]), randomUUID());
    await fs.mkdir(temp, { mode: 0o700 });
    try {
      const inputs = path.join(temp, 'inputs');
      await fs.mkdir(inputs, { mode: 0o700 });
      const pins: string[] = [];
      for (const receipt of attachments) {
        const folder = await directory(root, [staging, receipt.id]);
        const [expected] = await loadPins(path.join(folder, 'receipt.json'), uploadOwner(input, receipt), 1, true);
        const name = boardAttachmentFileName(receipt);
        const bytes = await read(path.join(folder, name), receipt, expected);
        validateBoardFile(receipt.name, bytes, batch);
        pins.push(await write(path.join(inputs, name), bytes));
      }
      await savePins(path.join(temp, 'board-inputs.json'), boardRequestDigest(input), pins);
      check(await fs.realpath(parent) === parent && await fs.realpath(temp) === temp);
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      throw error;
    }
  });
}

/** The caller has checked the frozen request. The returned reader accepts only one of its IDs. */
export async function openBoardInputs(input: BoardLaunchRequest, root: string, runId: string) {
  return guarded(async () => {
    const attachments = input.attachments;
    check(attachments && runId === `run-board-${input.requestId}`);
    const folder = await directory(root, [input.definitionId, 'runs', runId, 'inputs']);
    const pins = await loadPins(path.join(path.dirname(folder), 'board-inputs.json'), boardRequestDigest(input), attachments.length);
    const allowed = new Map<string, () => Promise<Buffer>>();
    for (const [i, receipt] of attachments.entries()) {
      const file = path.join(folder, boardAttachmentFileName(receipt));
      const snapshot = { ...receipt };
      const load = () => read(file, snapshot, pins[i]);
      await load();
      allowed.set(receipt.id, load);
    }
    return (id: string) => guarded(async () => {
      const load = allowed.get(id);
      check(load);
      return load();
    });
  });
}
