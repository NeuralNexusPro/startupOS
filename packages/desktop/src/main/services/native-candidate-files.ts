import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('原生交付文件或授权已变更');
}

function version(stat: BigIntStats) {
  check(stat.isFile());
  return [stat.dev, stat.ino, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function inspect(file: string) {
  const stat = await fs.lstat(file, { bigint: true });
  check(stat.isFile() && await fs.realpath(file) === file);
  return stat;
}

/** One immutable inventory. Recheck all bindings, not just the stream currently being copied. */
export function candidateFiles(root: string, signal: AbortSignal, current: () => boolean) {
  const pinned = new Map<string, string>();
  const active = () => {
    signal.throwIfAborted();
    check(current());
  };
  async function recheck() {
    active();
    await Promise.all([...pinned].map(async ([file, expected]) => check(version(await inspect(file)) === expected)));
    active();
  }

  async function pin(file: string, twin?: string) {
    active();
    const relative = path.relative(root, file);
    check(constants.O_NOFOLLOW && path.isAbsolute(root) && !path.isAbsolute(relative)
      && relative !== '..' && !relative.startsWith('..' + path.sep));
    const stat = await inspect(file);
    const expected = version(stat);
    // The native exporter may publish a hard link. Both and only those two names must point to this inode.
    if (stat.nlink !== 1n) {
      check(stat.nlink === 2n && twin && twin !== file && version(await inspect(twin)) === expected);
      pinned.set(twin, expected);
    }
    pinned.set(file, expected);
    const bytes = Number(stat.size);
    check(Number.isSafeInteger(bytes) && bytes > 0);
    async function* stream() {
      await recheck();
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        check(version(await handle.stat({ bigint: true })) === expected);
        for (let offset = 0; offset < bytes;) {
          signal.throwIfAborted();
          const buffer = Buffer.alloc(Math.min(128 * 1024, bytes - offset));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
          check(bytesRead > 0);
          offset += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
        check(version(await handle.stat({ bigint: true })) === expected);
        await recheck();
      } finally { await handle.close(); }
    }
    return { bytes, stream };
  }

  return {
    recheck,
    async metadata(file: string, fields: Record<string, string | number>) {
      const { bytes, stream } = await pin(file);
      check(bytes <= 1024 * 1024);
      const value: unknown = JSON.parse(Buffer.concat(await Array.fromAsync(stream())).toString('utf8'));
      check(value && typeof value === 'object' && !Array.isArray(value));
      for (const [key, expected] of Object.entries(fields)) {
        check(Object.hasOwn(value, key) && Reflect.get(value, key) === expected);
      }
    },
    async exported(file: string, original: string, size: number, digest: string) {
      const { bytes, stream } = await pin(file, original);
      check(bytes === size);
      async function* read() {
        const hash = createHash('sha256');
        for await (const chunk of stream()) {
          hash.update(chunk);
          yield chunk;
        }
        check(hash.digest('hex') === digest);
      }
      // Do not attest a group until both native streams have actually passed content validation.
      for await (const _chunk of read()) { /* no buffering */ }
      return { read, bytes, digest };
    },
  };
}
