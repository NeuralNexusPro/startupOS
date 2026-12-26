// @vitest-environment node
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createItemWorkspace } from '../item-workspace';

let root: string;
let source: string;

async function seed(relative: string, content = 'private history') {
  const file = path.join(source, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'item-definition-')));
  vi.stubEnv('DATA_ROOT', root);
  source = path.join(root, 'agents', 'notes');
  await seed('Agent.md', 'Notes');
  await seed('Tool.md', '---\nruntimeModule: runtime/index.cjs\nallowedTools: []\n---\n');
  await seed('runtime/index.cjs', 'exports.createTools = async () => []');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('projects only worker code and read-only resources, without cloning a development installation', async () => {
  const resources = [
    'runtime/worker/__init__.py', 'runtime/worker/cli.py', 'runtime/worker/rules.json',
    'runtime/worker/util/__init__.py', 'runtime/worker/util/reader.py', 'runtime/使用手册.md',
    'knowledge/guide.md', 'knowledge/index.json', 'skills/notes/SKILL.md',
  ];
  for (const name of resources) await seed(name, name);
  for (const name of [
    'tasks/run/input.txt', 'output/old.md', 'runtime/data/__init__.py', 'runtime/data/readme.md',
    'runtime/output/answer.json', 'runtime/worker/output/__init__.py', 'runtime/worker/input.txt',
    'runtime/node_modules/tool/__init__.py', 'runtime/worker/__pycache__/cli.pyc',
    'runtime/worker/output/result.json', 'runtime/tasks/old.py', 'runtime/history/record.md',
    'runtime/scripts/request.txt', 'runtime/scripts/response.json', 'runtime/scripts/check.py',
    'runtime/tests/__init__.py', 'runtime/examples/input.md', 'runtime/regression-result.json',
    'runtime/.env', 'runtime/.venv/lib/sample.py', 'runtime/src/index.ts', 'runtime/worker/.DS_Store',
  ]) await seed(name);

  const workspace = await createItemWorkspace('notes');
  try {
    const entries = await readdir(workspace.agentBaseDir, { recursive: true, withFileTypes: true });
    const files = entries.filter(entry => entry.isFile()).map(entry =>
      path.relative(workspace.agentBaseDir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
    expect(files.sort()).toEqual(['Agent.md', 'Tool.md', ...resources].sort());
    for (const name of resources) {
      const file = path.join(workspace.agentBaseDir, name);
      expect(await readFile(file, 'utf8')).toBe(name);
      expect((await lstat(file)).mode & 0o222).toBe(0);
    }
  } finally {
    await workspace.remove();
  }
  await expect(lstat(workspace.dataRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(source, 'runtime/output/answer.json'), 'utf8')).toBe('private history');
});

it('ignores optional executable, directory and dangling runtime links without importing their targets', async () => {
  await seed('runtime/worker/__init__.py', '');
  await seed('tasks/__init__.py');
  await symlink(process.execPath, path.join(source, 'runtime/converter'));
  await symlink(path.join(source, 'tasks'), path.join(source, 'runtime/other'), 'junction');
  await symlink(path.join(root, 'missing'), path.join(source, 'runtime/worker/missing.py'));
  await symlink(path.join(source, 'tasks/__init__.py'), path.join(source, 'runtime/worker/linked.py'));
  const workspace = await createItemWorkspace('notes');
  try {
    const runtime = path.join(workspace.agentBaseDir, 'runtime');
    expect(await readdir(runtime)).toEqual(['worker']);
    expect(await readdir(path.join(runtime, 'worker'))).toEqual(['__init__.py']);
  } finally {
    await workspace.remove();
  }
});

it('rejects replacement of the runtime root with a link to another installation', async () => {
  const runtime = path.join(source, 'runtime');
  await rm(runtime, { recursive: true });
  await seed('tasks/worker.py');
  await symlink(path.join(source, 'tasks'), runtime, 'junction');
  await expect(createItemWorkspace('notes')).rejects.toThrow('Invalid Agent definition link');
});

it('refuses a linked definition document or a multiply linked worker source', async () => {
  await seed('tasks/input.txt');
  await link(path.join(source, 'tasks/input.txt'), path.join(source, 'runtime/worker.py'));
  await expect(createItemWorkspace('notes')).rejects.toThrow('Invalid Agent definition link');
  await rm(path.join(source, 'runtime/worker.py'));
  await symlink(path.join(source, 'tasks/input.txt'), path.join(source, 'Role.md'));
  await expect(createItemWorkspace('notes')).rejects.toThrow('Invalid Agent definition link');
});
