import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getAgentCollaborationRunDirectory } from '../../../lib/features/agent-collaboration';
import { managedFileVersion } from '../../../lib/integrations/pi-agent/tools/managed-file';
import type { StandaloneItemFile, StandaloneItemOutput, StandaloneItemScope } from './standalone-item-receipt';

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项文件缺失、越界或已变更');
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Never normalize a supplied component away or follow a directory link, even within the grant. */
async function directory(root: string, parts: string[], create = false): Promise<string> {
  check(path.isAbsolute(root) && await fs.realpath(root) === root && (await fs.lstat(root)).isDirectory());
  let current = root;
  for (const part of parts) {
    check(part && part !== '.' && part !== '..' && !/[\\/:\p{Cc}]/u.test(part));
    current = path.join(current, part);
    if (create) {
      try { await fs.mkdir(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    check((await fs.lstat(current)).isDirectory() && await fs.realpath(current) === current);
  }
  return current;
}

export async function itemInputPath(root: string, relative: string): Promise<string> {
  const parts = relative.split('/');
  const name = parts.pop();
  check(name && name !== '.' && name !== '..' && !/[\\:\p{Cc}]/u.test(name));
  return path.join(await directory(root, parts), name);
}

/** The leaf is exclusive. A retry always has a different claim and cannot reuse old files. */
export async function itemOutputDirectory(
  dataRoot: string, source: StandaloneItemScope, create = false,
): Promise<string> {
  const base = await fs.realpath(dataRoot);
  const { definitionId, runId, workItemId, itemId, attemptId, claimOperationId } = source;
  const run = getAgentCollaborationRunDirectory(definitionId, runId, base);
  const parent = await directory(base, [
    ...path.relative(base, run).split(path.sep), 'artifacts', '.items', hash(workItemId), itemId,
  ], create);
  const leaf = hash([attemptId, claimOperationId]);
  if (create) await fs.mkdir(path.join(parent, leaf), { mode: 0o700 });
  return directory(parent, [leaf]);
}

function version(file: string, stat: BigIntStats): string {
  check(stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER));
  return hash([file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

/**
 * Offline recovery for an already accepted output whose extra export link was detached.
 * Never infer a repair from the bytes. Require the original creation identity (including
 * mtime), plus an operator pin for this exact post-detach ctime outside Worker artifacts.
 * No pins are written during execution, reads or replay. Inputs and submissions never use it.
 */
export async function acceptedOutputPin(root: string, file: string, output: StandaloneItemOutput) {
  const stat = await fs.lstat(file, { bigint: true });
  const current = version(file, stat);
  if (current === output.version) return output;
  check(path.basename(file) === output.ref && /^[a-f0-9]{64}$/.test(output.version)
    && stat.ctimeNs > stat.mtimeNs && stat.size === BigInt(output.bytes)
    && hash([file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.mtimeNs].map(String)) === output.version);
  const folder = await directory(await fs.realpath(root), ['.collaboration-file-repairs']);
  const owner = await fs.lstat(folder, { bigint: true });
  check(owner.isDirectory() && owner.uid === stat.uid && (owner.mode & 0o077n) === 0n);
  const pin = path.join(folder, output.version);
  const proof = hash(['detached-export-v1', output.version, current, output.digest]);
  check(constants.O_NOFOLLOW && (await fs.lstat(pin)).isFile() && await fs.realpath(pin) === pin);
  const handle = await fs.open(pin, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stamp = await handle.stat({ bigint: true });
    check(stamp.isFile() && stamp.nlink === 1n && stamp.size === BigInt(proof.length)
      && stamp.uid === stat.uid && (stamp.mode & 0o077n) === 0n);
    const bytes = Buffer.alloc(proof.length);
    check((await handle.read(bytes)).bytesRead === proof.length && bytes.toString() === proof);
    check(version(pin, stamp) === version(pin, await fs.lstat(pin, { bigint: true })));
  } finally { await handle.close(); }
  return { ...output, version: current };
}

export async function recheckItemFile(file: string, expected: Pick<StandaloneItemFile, 'version'>): Promise<void> {
  check(await fs.realpath(file) === file && version(file, await fs.lstat(file, { bigint: true })) === expected.version);
}

async function* chunks(handle: FileHandle, bytes: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  let offset = 0;
  while (offset < bytes) {
    signal.throwIfAborted();
    const buffer = Buffer.alloc(Math.min(128 * 1024, bytes - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    check(bytesRead > 0);
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

type ExpectedFile = Pick<StandaloneItemFile, 'bytes' | 'digest'> & {
  readonly version?: string;
  /** Version returned by the isolated file tool, checked on the descriptor before reading any bytes. */
  readonly managedVersion?: string;
};

/** Digest the opened inode, check both sides of the read and optionally spool exactly those bytes. */
async function inspect(
  file: string, handle: FileHandle, expected: ExpectedFile,
  signal: AbortSignal, snapshot?: FileHandle,
): Promise<StandaloneItemFile> {
  const stat = await handle.stat({ bigint: true });
  const identity = version(file, stat);
  check(expected.managedVersion === undefined || managedFileVersion(stat) === expected.managedVersion);
  check(stat.size === BigInt(expected.bytes) && (expected.version === undefined || identity === expected.version));
  const metadata = Object.freeze({ bytes: expected.bytes, digest: expected.digest, version: identity });
  await recheckItemFile(file, metadata);
  const sha = createHash('sha256');
  for await (const part of chunks(handle, metadata.bytes, signal)) {
    sha.update(part);
    if (snapshot) await snapshot.writeFile(part);
  }
  check(sha.digest('hex') === metadata.digest && version(file, await handle.stat({ bigint: true })) === identity);
  await recheckItemFile(file, metadata);
  return metadata;
}

export async function inspectItemFile(
  file: string, expected: ExpectedFile,
  signal: AbortSignal, snapshot?: FileHandle,
): Promise<StandaloneItemFile> {
  check(constants.O_NOFOLLOW && (await fs.lstat(file)).isFile() && await fs.realpath(file) === file);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return await inspect(file, handle, expected, signal, snapshot);
  } finally {
    await handle.close();
  }
}

/** Only the descriptor survives. No mutable path or writable handle reaches a consumer. */
export async function snapshotItemFile(
  file: string, expected: ExpectedFile,
  signal: AbortSignal,
) {
  const temporary = path.join(await fs.realpath(tmpdir()), `acb-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, 'wx+', 0o600);
  try {
    await fs.unlink(temporary);
    check((await handle.stat()).nlink === 0);
    const metadata = await inspectItemFile(file, expected, signal, handle);
    return { metadata, read: () => chunks(handle, metadata.bytes, signal), close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Only generated refs are used as names. Never open, truncate or overwrite a pre-existing entry. */
export async function writeItemFile(
  folder: string, ref: string, data: AsyncIterable<Uint8Array>, signal: AbortSignal,
): Promise<StandaloneItemFile> {
  check(/^file-[a-f0-9]{64}$/.test(ref) && await fs.realpath(folder) === folder);
  const file = path.join(folder, ref);
  const handle = await fs.open(file, 'wx+', 0o600);
  try {
    const sha = createHash('sha256');
    let bytes = 0;
    for await (const part of data) {
      signal.throwIfAborted();
      check(part instanceof Uint8Array);
      // The producer can suspend between chunks. Recheck the open inode after it resumes,
      // before writing any bytes, including when a parent was exchanged during open().
      const current = version(file, await handle.stat({ bigint: true }));
      await recheckItemFile(file, { version: current });
      signal.throwIfAborted();
      sha.update(part);
      bytes += part.byteLength;
      await handle.writeFile(part);
    }
    signal.throwIfAborted();
    return await inspect(file, handle, { bytes, digest: sha.digest('hex') }, signal);
  } finally {
    await handle.close();
  }
}
