// @vitest-environment node
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readVerifiedFile, readVerifiedFileChunks, statCanonicalFile, verifyWrittenFile } from '..';

// Use local files and real descriptors. Only the module's copy of the flags is mutable.
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, constants: { ...actual.constants } };
});

const nativeFlags = { ...constants };
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
let root: string;
let file: string;

function withoutPosixFlags(platform: NodeJS.Platform = 'win32') {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  Reflect.deleteProperty(constants, 'O_NOFOLLOW');
  Reflect.deleteProperty(constants, 'O_NONBLOCK');
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'verified-read-')));
  file = path.join(root, '图纸.md');
  await fs.writeFile(file, 'test');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(constants, nativeFlags);
  await fs.rm(root, { recursive: true, force: true });
});

it('reads an absolute Windows path without either POSIX flag and rejects a junction alias', async () => {
  withoutPosixFlags();
  const name = 'D:\\资料\\图纸.md';
  const stat = await fs.lstat(file, { bigint: true });
  const open = fs.open;
  const absolute = path.win32.isAbsolute;
  vi.spyOn(path, 'isAbsolute').mockImplementation(absolute);
  vi.spyOn(fs, 'lstat').mockResolvedValue(stat);
  vi.spyOn(fs, 'realpath').mockResolvedValue(name);
  const opened = vi.spyOn(fs, 'open').mockImplementation((_, flags) => open(file, flags));
  expect(await readVerifiedFile(name, await statCanonicalFile(name), 4)).toEqual(Buffer.from('test'));
  expect(opened).toHaveBeenCalledWith(name, constants.O_RDONLY);
  await expect(readVerifiedFile(name, stat, 3)).rejects.toThrow();
  await expect(statCanonicalFile(name + ':stream')).rejects.toThrow();
  vi.mocked(fs.realpath).mockResolvedValue('D:\\其他\\图纸.md');
  await expect(readVerifiedFile(name, stat, 4)).rejects.toThrow();
  vi.mocked(fs.realpath).mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOENT' }));
  await expect(statCanonicalFile(name)).rejects.toThrow('文件路径或内容已变更');
  expect(opened).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform === 'win32')('retains both POSIX flags and fails closed if they are unavailable', async () => {
  const open = vi.spyOn(fs, 'open');
  const stat = await statCanonicalFile(file);
  await readVerifiedFile(file, stat, 4);
  expect(open).toHaveBeenCalledWith(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  withoutPosixFlags('linux');
  await expect(readVerifiedFile(file, stat, 4)).rejects.toThrow();
  expect(open).toHaveBeenCalledTimes(1);
});

it('rejects non-files and paths traversing an in-tree directory link before opening', async () => {
  const folder = path.join(root, 'folder');
  const link = path.join(root, 'alias');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'input'), 'test');
  await fs.symlink(folder, link, 'junction');
  withoutPosixFlags();
  const open = vi.spyOn(fs, 'open');
  for (const name of [folder, link, path.join(link, 'input')]) {
    await expect(statCanonicalFile(name)).rejects.toThrow();
  }
  expect(open).not.toHaveBeenCalled();
});

it('rejects a different descriptor before reading and closes it on failure', async () => {
  withoutPosixFlags();
  const second = file + '.other';
  await fs.writeFile(second, 'test');
  const handle = await fs.open(second, 'r');
  const read = vi.spyOn(handle, 'read');
  vi.spyOn(fs, 'open').mockResolvedValueOnce(handle);
  await expect(readVerifiedFile(file, await statCanonicalFile(file), 4)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  expect(handle.fd).toBe(-1);
});

it('rejects a name swapped after open but before the first byte', async () => {
  withoutPosixFlags();
  const open = fs.open;
  vi.spyOn(fs, 'open').mockImplementationOnce(async (name, flags) => {
    const handle = await open(name, flags);
    await fs.rename(file, file + '.old');
    await fs.writeFile(file, 'test');
    return handle;
  });
  const stream = readVerifiedFileChunks(file, await statCanonicalFile(file));
  await expect(stream.next()).rejects.toThrow();
});

it.each(['replace', 'link', 'write', 'abort', 'return'])('rechecks reads and closes the descriptor on %s', async fault => {
  withoutPosixFlags();
  const controller = new AbortController();
  const open = vi.spyOn(fs, 'open');
  const stream = readVerifiedFileChunks(file, await statCanonicalFile(file), controller.signal);
  expect((await stream.next()).value).toEqual(Buffer.from('test'));
  const handle = await open.mock.results[0]!.value;
  if (fault === 'replace') {
    await fs.rename(file, file + '.old');
    await fs.writeFile(file, 'test');
  }
  if (fault === 'link') await fs.link(file, file + '.link');
  if (fault === 'write') await fs.appendFile(file, '!');
  if (fault === 'abort') controller.abort();
  if (fault === 'return') await stream.return(undefined);
  else await expect(stream.next()).rejects.toThrow();
  expect(handle.fd).toBe(-1);
});

it('pins timestamps after writer close only for the same inode, size and digest', async () => {
  withoutPosixFlags();
  const written = await statCanonicalFile(file);
  const finalized = new Date(Date.now() + 10_000);
  await fs.utimes(file, finalized, finalized);
  const closed = await verifyWrittenFile(file, written, hash('test'));
  expect(closed.mtimeNs).not.toBe(written.mtimeNs);
  expect(closed.mtimeNs).toBe((await statCanonicalFile(file)).mtimeNs);
  await fs.writeFile(file, 'same');
  await expect(verifyWrittenFile(file, written, hash('test'))).rejects.toThrow();
  await fs.rename(file, file + '.old');
  await fs.writeFile(file, 'test');
  await expect(verifyWrittenFile(file, written, hash('test'))).rejects.toThrow();
});
