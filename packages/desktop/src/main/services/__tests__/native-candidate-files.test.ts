import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { candidateFiles } from '../native-candidate-files';
import { flowAgent } from '../flow-batch-assets';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined } };
});

let root: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'win-exports-')));
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('loads a Flow declaration without POSIX flags and still rejects linked definitions', async () => {
  const agent = path.join(root, 'agents', '图纸助手');
  const tool = path.join(agent, 'Tool.md');
  await fs.mkdir(agent, { recursive: true });
  await fs.writeFile(path.join(agent, 'Agent.md'), '助手');
  await fs.writeFile(tool, '---\nallowedTools: [read]\n---');
  const open = vi.spyOn(fs, 'open');
  const definition = await flowAgent(root, '图纸助手');
  expect(definition.allowed.has('read')).toBe(true);
  expect(open).toHaveBeenCalledWith(tool, constants.O_RDONLY);
  await fs.link(tool, path.join(root, 'other'));
  await expect(definition.recheck()).rejects.toThrow();
  await expect(flowAgent(root, '图纸助手')).rejects.toThrow();
});

it.each(['glb', 'step'])('binds both names of a Windows %s export across streaming reads', async ext => {
  const original = path.join(root, 'original.' + ext);
  const exported = path.join(root, 'export.' + ext);
  const payload = Buffer.alloc(128 * 1024 + 1, 7);
  const digest = createHash('sha256').update(payload).digest('hex');
  await fs.writeFile(original, payload);
  await fs.link(original, exported);
  const inventory = () => candidateFiles(root, new AbortController().signal, () => true);
  const asset = await inventory().exported(exported, original, payload.length, digest);
  expect(Buffer.concat(await Array.fromAsync(asset.read()))).toEqual(payload);
  const stream = asset.read();
  expect((await stream.next()).done).toBe(false);
  await fs.rename(original, original + '.old');
  await fs.writeFile(original, payload);
  await expect(Array.fromAsync(stream)).rejects.toThrow();
  await expect(inventory().exported(exported, original, payload.length, digest)).rejects.toThrow();
});
