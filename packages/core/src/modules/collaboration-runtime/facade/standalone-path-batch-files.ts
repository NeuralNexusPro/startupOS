import { createHash, createHmac, randomBytes } from 'node:crypto';
import { promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { hashJson } from './standalone-item-receipt';
import { isDeliveryArtifactPath, matchDeliveryPath } from '../../../lib/features/agent-collaboration/editor';
import { readVerifiedFile, readVerifiedFileChunks, statCanonicalFile, verifyWrittenFile } from '../../../lib/storage';
import { CHAT_FILE_LIMITS } from '../../../types/chat-image';

const maxEntries = 1000;
const maxGroups = 100;
const maxDepth = 32;
const maxFileBytes = 32 * 1024 * 1024;
const maxSnapshotBytes = 2 * 1024 * 1024;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const fileSchema = z.object({
  relativePath: z.string(), bytes: z.number().int().positive().max(maxFileBytes), digest, version: digest,
}).strict();
const groupSchema = z.object({
  relative: z.string(), files: z.array(fileSchema).min(1).max(CHAT_FILE_LIMITS.maxCount),
}).strict();
const snapshotSchema = z.object({
  schemaVersion: z.literal(1), owner: digest, groups: z.array(groupSchema).min(1).max(maxGroups),
}).strict();

export type PathGroup = z.infer<typeof groupSchema>;
type Member = z.infer<typeof fileSchema>;
type Snapshot = z.infer<typeof snapshotSchema>;
interface Location {
  files: string;
  identity: string;
  snapshot: string;
  claimOpen(): Promise<void>;
}

class PathBatchError extends Error {}

export function check(value: unknown, reason = '路径交付的授权、文件版本或范围无效'): asserts value {
  if (!value) { throw new PathBatchError(reason); }
}

/** Do not surface Node errors containing private paths, even for missing files on replay. */
export async function guarded<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    signal?.throwIfAborted();
    const result = await work();
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PathBatchError) { throw error; }
    throw new PathBatchError('路径交付文件缺失、越界或已变更');
  }
}

async function folderId(folder: string, scanning = false): Promise<string> {
  const stat = await fs.lstat(folder, { bigint: true });
  check(stat.isDirectory() && stat.ino !== 0n && await fs.realpath(folder) === folder);
  // Fail a changing scan, but never include directory mtime in a frozen identity.
  const changes = scanning ? [stat.mtimeNs, stat.ctimeNs] : [];
  return hashJson([folder, stat.dev, stat.ino, stat.birthtimeNs, ...changes].map(String));
}

function version(stat: BigIntStats, parent: string): string {
  check(stat.isFile() && stat.nlink === 1n && !(stat.mode & 0o111n));
  return hashJson([parent, stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

async function ensureDirectory(folder: string): Promise<void> {
  try { await fs.mkdir(folder, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
  await folderId(folder);
}

// Only a live host which issued this fresh, exclusive directory can collect it. Recovery
// verifies the committed receipt and frozen snapshot instead, never a new discovery.
const issuer = randomBytes(32);

export async function pathLocation(artifactRoot: string, sessionId: string, create = false): Promise<Location> {
  check(/^acb-[a-f0-9]{32}$/.test(sessionId) && path.isAbsolute(artifactRoot)
    && path.resolve(artifactRoot) === artifactRoot && path.dirname(artifactRoot) !== artifactRoot);
  // Darwin supplies /var/... as its system temp path, while realpath returns /private/var/...
  const root = process.platform === 'darwin' ? artifactRoot.replace(/^\/(var|tmp)\//, '/private/$1/') : artifactRoot;
  const parent = path.join(root, '.batch');
  const attempt = path.join(parent, `paths-${hashJson(sessionId)}`);
  const files = path.join(attempt, 'files');
  if (create) {
    await folderId(path.dirname(root));
    await ensureDirectory(root);
    await ensureDirectory(parent);
    await fs.mkdir(attempt, { mode: 0o700 });
    await folderId(attempt);
    await fs.mkdir(files, { mode: 0o700 });
  }
  const pins = await Promise.all([root, parent, attempt, files].map(folder => folderId(folder)));
  const identity = hashJson([sessionId, ...pins]);
  const marker = path.join(attempt, 'opened');
  const proof = createHmac('sha256', issuer).update(identity).digest();
  if (create) { await fs.writeFile(marker, proof, { flag: 'wx', mode: 0o600 }); }
  return {
    files, identity, snapshot: path.join(attempt, 'snapshot.json'),
    async claimOpen(): Promise<void> {
      const stat = await statCanonicalFile(marker);
      check(stat.nlink === 1n && (await readVerifiedFile(marker, stat, proof.length)).equals(proof));
      // Only one caller may start discovery. A failed scan requires a new attempt.
      await fs.rename(marker, path.join(attempt, 'claimed'));
    },
  };
}

export async function saveSnapshot(file: string, record: Snapshot, signal: AbortSignal): Promise<string> {
  const data = Buffer.from(JSON.stringify(record));
  check(data.length <= maxSnapshotBytes, '路径交付记录过大');
  signal.throwIfAborted();
  const handle = await fs.open(file, 'wx', 0o600);
  let written: BigIntStats;
  try {
    await handle.writeFile(data);
    await handle.sync();
    written = await handle.stat({ bigint: true });
  } finally { await handle.close(); }
  return version(await verifyWrittenFile(file, written, createHash('sha256').update(data).digest('hex'), signal), file);
}

export async function readSnapshot(file: string): Promise<{ stamp: string; record: Snapshot; recheck(): Promise<void> }> {
  const stat = await statCanonicalFile(file);
  const stamp = version(stat, file);
  const record = snapshotSchema.parse(JSON.parse((await readVerifiedFile(file, stat, maxSnapshotBytes)).toString('utf8')));
  return { stamp, record, async recheck(): Promise<void> { check(version(await statCanonicalFile(file), file) === stamp); } };
}

function safePath(relative: string): void {
  const parts = relative.split('/');
  check(isDeliveryArtifactPath(relative) && parts.length <= maxDepth
    && parts.every(part => Buffer.byteLength(part) <= 255
      && !/[<>*?"|\p{Cf}\p{Zl}\p{Zp}]/u.test(part)
      && !/^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$)/i.test(part.normalize('NFKC'))),
  '路径交付包含不安全的文件名或目录过深');
}

/** Pin every ancestor, including a matched directory that may itself have been moved. */
function parents(root: string): (relative: string) => Promise<string> {
  const known = new Map<string, string>();
  return async (relative: string): Promise<string> => {
    let current = root;
    const ids: string[] = [];
    for (const part of relative.split('/').slice(0, -1)) {
      current = path.join(current, part);
      const id = known.get(current) ?? await folderId(current);
      known.set(current, id);
      ids.push(id);
    }
    return hashJson(ids);
  };
}

export async function checkMembers(root: string, groups: PathGroup[], signal?: AbortSignal): Promise<void> {
  const parent = parents(root);
  for (const { files } of groups) {
    for (const member of files) {
      signal?.throwIfAborted();
      const id = await parent(member.relativePath);
      const stat = await statCanonicalFile(path.join(root, member.relativePath));
      check(stat.size === BigInt(member.bytes) && version(stat, id) === member.version);
    }
  }
}

function compare(a: string, b: string): number {
  if (a === b) { return 0; }
  return a < b ? -1 : 1;
}

function byPath(a: Member, b: Member): number {
  return compare(a.relativePath, b.relativePath);
}

/** Strip leading zeroes without converting arbitrary-length indices to floating point. */
function numberOf(template: string, relative: string): string {
  const digits = matchDeliveryPath(template, relative);
  check(digits !== undefined && /^[0-9]+$/.test(digits));
  return digits.replace(/^0+(?=\d)/, '');
}

function order(a: string, b: string): number {
  return a.length - b.length || compare(a, b);
}

export function validateGroups(template: string, groups: PathGroup[]): void {
  check(groups.length && groups.length <= maxGroups, '没有匹配交付路径的有效项或项数过多');
  let previous: string | undefined;
  let total = 0;
  for (const { relative, files } of groups) {
    const index = numberOf(template, relative);
    check(previous === undefined || order(previous, index) < 0, `路径交付编号 ${index} 重复或顺序无效`);
    previous = index;
    const directory = relative.endsWith('/');
    check(files.length > 0 && (directory || files.length === 1), '匹配的交付目录为空或文件数量无效');
    for (const [i, file] of files.entries()) {
      safePath(file.relativePath);
      check(++total <= maxEntries && (!i || byPath(files[i - 1]!, file) < 0)
        && (directory ? file.relativePath.startsWith(relative) : file.relativePath === relative));
    }
  }
}

export async function discover(root: string, template: string, signal: AbortSignal): Promise<PathGroup[]> {
  const directory = template.endsWith('/');
  const parts = (directory ? template.slice(0, -1) : template).split('/');
  check(parts.length <= maxDepth);
  const groups: PathGroup[] = [];
  const parent = parents(root);
  let remaining = maxEntries;

  async function add(files: Member[], relativePath: string): Promise<void> {
    check(files.length < CHAT_FILE_LIMITS.maxCount, '同组交付文件过多');
    const id = await parent(relativePath);
    const file = path.join(root, relativePath);
    const stat = await statCanonicalFile(file);
    const stamp = version(stat, id);
    check(stat.size > 0n && stat.size <= BigInt(maxFileBytes), '交付文件为空或超过单文件大小限制');
    const hash = createHash('sha256');
    for await (const chunk of readVerifiedFileChunks(file, stat, signal)) { hash.update(chunk); }
    files.push({ relativePath, bytes: Number(stat.size), digest: hash.digest('hex'), version: stamp });
  }

  function matches(prefix: string, name: string, depth: number): boolean {
    if (!parts[depth]!.includes('${index}')) { return name === parts[depth]; }
    const candidate = [prefix + name, ...parts.slice(depth + 1)].join('/') + (directory ? '/' : '');
    return matchDeliveryPath(template, candidate) !== undefined;
  }

  // Only descend through literal parents, matching components and members of the matched
  // directory. An unrelated sibling must never become part of a group, even via a link.
  async function visit(prefix: string, depth: number, members?: Member[]): Promise<void> {
    const folder = path.resolve(root, prefix);
    const pin = await folderId(folder, true);
    for await (const entry of await fs.opendir(folder)) {
      signal.throwIfAborted();
      check(--remaining >= 0, '路径交付目录条目过多');
      if (!members && !matches(prefix, entry.name, depth)) { continue; }
      const relative = prefix + entry.name;
      safePath(relative);
      const nested = depth + 1 < parts.length;
      check(entry.isFile() || entry.isDirectory(), '匹配的交付包含链接或特殊文件');
      check(members || entry.isDirectory() === (nested || directory), '匹配的交付类型与模板不符');
      if (nested) {
        await visit(`${relative}/`, depth + 1);
      } else if (members) {
        if (entry.isDirectory()) { await visit(`${relative}/`, depth + 1, members); }
        else { await add(members, relative); }
      } else {
        check(groups.length < maxGroups, '路径交付项数过多');
        const files: Member[] = [];
        if (directory) { await visit(`${relative}/`, depth + 1, files); }
        else { await add(files, relative); }
        files.sort(byPath);
        groups.push({ relative: relative + (directory ? '/' : ''), files });
      }
    }
    check(await folderId(folder, true) === pin, '收取交付时目录发生变更');
  }

  await visit('', 0);
  groups.sort((a, b) => order(numberOf(template, a.relative), numberOf(template, b.relative)));
  validateGroups(template, groups);
  return groups;
}
