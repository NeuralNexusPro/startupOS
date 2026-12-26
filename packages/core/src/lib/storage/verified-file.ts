import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('文件路径或内容已变更');
}

/** Only canonical, absolute names. realpath also rejects aliases through ancestor junctions. */
export async function statCanonicalFile(file: string): Promise<BigIntStats> {
  check(path.isAbsolute(file));
  if (process.platform === 'win32') check(!file.slice(path.win32.parse(file).root.length).includes(':'));
  const stat = await fs.lstat(file, { bigint: true });
  check(stat.isFile() && stat.ino !== 0n && stat.nlink > 0n);
  // Only lstat may report an absent optional file. Disappearance after that is a failed check.
  check(await fs.realpath(file).catch(() => undefined) === file);
  return stat;
}

function readFlags() {
  // Windows has neither POSIX flag. Never silently drop either one on POSIX.
  if (process.platform === 'win32') return constants.O_RDONLY;
  check(constants.O_NOFOLLOW && constants.O_NONBLOCK);
  return constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
}

function sameIdentity(a: BigIntStats, b: BigIntStats) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
    && a.birthtimeNs === b.birthtimeNs && a.nlink === b.nlink && a.mode === b.mode && a.uid === b.uid
    && a.size === b.size;
}

export function sameFileVersion(a: BigIntStats, b: BigIntStats) {
  return sameIdentity(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** A pin can outlive its initial inspection. Check the name again before open and bind it
 * to the descriptor both before releasing any bytes and after consuming the exact length. */
export async function* readVerifiedFileChunks(file: string, expected: BigIntStats, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const before = await statCanonicalFile(file);
  check(sameFileVersion(expected, before) && Number.isSafeInteger(Number(before.size)));
  const handle = await fs.open(file, readFlags());
  try {
    async function recheck() {
      check(sameFileVersion(before, await handle.stat({ bigint: true }))
        && sameFileVersion(before, await statCanonicalFile(file)));
      signal?.throwIfAborted();
    }
    await recheck();
    const size = Number(before.size);
    for (let offset = 0; offset < size;) {
      signal?.throwIfAborted();
      const buffer = Buffer.alloc(Math.min(128 * 1024, size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      check(bytesRead > 0);
      offset += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    await recheck();
  } finally {
    await handle.close();
  }
}

/** Buffer only a bounded file. Use readVerifiedFileChunks for streaming artifacts. */
export async function readVerifiedFile(file: string, expected: BigIntStats, maxBytes: number): Promise<Buffer> {
  check(Number.isSafeInteger(maxBytes) && expected.size >= 0n && expected.size <= BigInt(maxBytes));
  const bytes = Buffer.alloc(Number(expected.size));
  let offset = 0;
  for await (const part of readVerifiedFileChunks(file, expected)) {
    offset += part.copy(bytes, offset);
  }
  return bytes;
}

/** NTFS may finalize mtime and ctime only at writer close. Always require the same
 * single-link inode, creation time, permissions and length throughout a write. */
export async function checkFileWriter(file: string, written: BigIntStats) {
  const stat = await statCanonicalFile(file);
  check(stat.nlink === 1n && sameIdentity(written, stat));
  if (process.platform !== 'win32') check(sameFileVersion(written, stat));
  return stat;
}

/** After close, pin the final timestamps only after verifying the exact bytes written. */
export async function verifyWrittenFile(file: string, written: BigIntStats, digest: string, signal?: AbortSignal) {
  const stat = await checkFileWriter(file, written);
  const sha = createHash('sha256');
  for await (const chunk of readVerifiedFileChunks(file, stat, signal)) sha.update(chunk);
  check(sha.digest('hex') === digest);
  return stat;
}
