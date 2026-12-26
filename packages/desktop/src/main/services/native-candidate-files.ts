import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { readVerifiedFileChunks, statCanonicalFile } from '@originos/core/lib/storage';

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('原生交付文件或授权已变更');
}

function version(stat: BigIntStats) {
  check(stat.isFile());
  return [stat.dev, stat.ino, stat.size, stat.nlink, stat.mtimeNs, stat.ctimeNs].join(':');
}

/** One immutable inventory. Recheck all bindings, not just the stream currently being copied. */
export function candidateFiles(root: string, signal: AbortSignal, current: () => boolean) {
  const pinned = new Map<string, string>();
  const active = () => {
    signal.throwIfAborted();
    check(current());
  };
  function inspect(file: string) {
    const relative = path.relative(root, file);
    check(path.isAbsolute(root) && relative && !path.isAbsolute(relative)
      && relative !== '..' && !relative.startsWith('..' + path.sep));
    return statCanonicalFile(file);
  }
  async function recheck() {
    active();
    await Promise.all([...pinned].map(async ([file, expected]) => check(version(await inspect(file)) === expected)));
    active();
  }

  async function pin(file: string, twin?: string) {
    active();
    const stat = await inspect(file);
    const expected = version(stat);
    // The native exporter may publish a hard link. Both and only those two names must point to this inode.
    if (stat.nlink !== 1n) {
      check(stat.nlink === 2n && twin && path.relative(file, twin) && version(await inspect(twin)) === expected);
      pinned.set(twin, expected);
    }
    pinned.set(file, expected);
    const bytes = Number(stat.size);
    check(Number.isSafeInteger(bytes) && bytes > 0);
    async function* stream() {
      await recheck();
      yield* readVerifiedFileChunks(file, stat, signal);
      await recheck();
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
