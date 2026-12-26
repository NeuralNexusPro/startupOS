import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../../../paths';

function key(value: string) {
  const absolute = path.resolve(value);
  return process.platform === 'win32' || process.platform === 'darwin' ? absolute.normalize().toLowerCase() : absolute;
}

async function exists(file: string) {
  try { await fs.lstat(file); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// A text-only board binding predating attachments remains accessible as before.
async function hasBoardInputs(run: string) {
  return await exists(path.join(run, 'board-inputs.json')) || await exists(path.join(run, 'inputs'));
}

/** Resolve only the host's collaboration tree. A project can contain identically named folders. */
async function relativeToCollaborations(file: string): Promise<string | undefined> {
  if (!file.toLowerCase().includes(path.sep + 'agent-collaborations')) return;
  const root = getDataRoot();
  const location = key(file);
  function relative(base: string) {
    const folder = key(path.join(base, 'agent-collaborations'));
    if (location === folder) return '';
    if (location.startsWith(folder + path.sep)) return location.slice(folder.length + 1).split(path.sep).join('/');
    return;
  }
  const local = relative(root);
  if (local !== undefined || !await exists(root)) return local;
  return relative(await fs.realpath(root));
}

/** Apply at the managed-file boundary, even outside a Worker or when another run has no inputs. */
export async function isPrivateBoardInput(file: string): Promise<boolean> {
  const relative = await relativeToCollaborations(file);
  if (!relative) return false;
  if (/^\.board-uploads(?:\/|$)/.test(relative)) return true;
  const match = /^[^/]+\/runs\/run-board-[^/]+\/(.+)$/.exec(relative);
  if (!match) return false;
  const part = match[1]!;
  if (/^(?:inputs|board-inputs\.json)(?:\/|$)/.test(part)) return true;
  return /^binding\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(part) && await hasBoardInputs(path.dirname(file));
}

// Only visit the fixed ancestors of inputs, never follow a link or inspect unrelated projects.
// A recursive delete or a search starting higher up must respect the same boundary.
async function* privateFolders(folder: string): AsyncGenerator<string> {
  const relative = await relativeToCollaborations(folder);
  if (relative === undefined) {
    const root = getDataRoot();
    if (!await exists(root)) return;
    const tree = path.join(await fs.realpath(root), 'agent-collaborations');
    const child = path.relative(key(folder), key(tree));
    if (child && !path.isAbsolute(child) && !child.startsWith('..' + path.sep) && child !== '..'
      && await exists(tree) && (await fs.lstat(tree)).isDirectory()) {
      yield* privateFolders(tree);
    }
    return;
  }
  if (/^[^/]+\/runs\/run-board-[^/]+$/.test(relative)) {
    if (await hasBoardInputs(folder)) yield folder;
    return;
  }
  if (relative && !/^[^/]+(?:\/runs)?$/.test(relative)) return;
  for await (const entry of await fs.opendir(folder)) {
    if (!entry.isDirectory()) continue;
    const child = path.join(folder, entry.name);
    if (!relative && entry.name === '.board-uploads') {
      yield child;
      continue;
    }
    if (relative && (relative.endsWith('/runs') ? !entry.name.startsWith('run-board-') : entry.name !== 'runs')) continue;
    yield* privateFolders(child);
  }
}

export async function containsPrivateBoardInputs(folder: string): Promise<boolean> {
  for await (const _folder of privateFolders(folder)) return true;
  return false;
}

/** ripgrep searches absolute canonical paths. Anchor exclusions to the host tree only, after user globs. */
export async function boardSearchExclusions(folder: string): Promise<string[]> {
  const args: string[] = [];
  if (!(await fs.lstat(folder)).isDirectory()) return args;
  for await (const location of privateFolders(folder)) {
    const absolute = location.split(path.sep).join('/').replace(/[\\*?{}[\]]/g, '\\$&');
    const patterns = path.basename(location) === '.board-uploads' ? ['**']
      : ['inputs/**', 'board-inputs.json', 'binding.json', 'binding.json.*.tmp'];
    for (const pattern of patterns) args.push('--glob', '!/' + absolute + '/' + pattern);
  }
  return args;
}
