// @vitest-environment node
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadAssetTools } from '../asset-runtime';
import { bindToolsToSession } from '../bind-session';
import { getToolContext, getToolContextManager, setToolContext } from '../context';
import { withWorkerInputs } from '../worker-inputs';
import { fileTools } from '../file-tools';
import { changeManagedFile } from '../managed-file';
import { getToolRegistry } from '../registry';

// 模拟 Next 生产构建将静态导入的 createRequire 改写为空的 Webpack 上下文。
vi.mock('node:module', () => ({
  createRequire: () => () => { throw Object.assign(new Error('Empty Webpack context'), { code: 'MODULE_NOT_FOUND' }); },
}));

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'assistant-assets-')));
  vi.stubEnv('DATA_ROOT', root);
});

afterEach(async () => {
  getToolContextManager().clear();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function fixture(name: string, entry = 'gate.cjs') {
  const dir = path.join(root, 'agents', name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'Tool.md'), `---\nruntimeModule: ${entry}\nallowedTools: [private_gate]\n---\n`);
  await writeFile(path.join(dir, 'gate.cjs'), `
    exports.createTools = async ({ agentBaseDir, dataRoot, hostRequire }) => {
      const dependency = hostRequire.resolve('yaml');
      const owner = hostRequire('node:path').basename(__dirname);
      let calls = 0;
      return [{
        name: 'private_gate', label: 'Gate', description: 'local test', enabled: true, category: 'system',
        parameters: { type: 'object', properties: {} },
        execute: async (callId, params, signal, update) => {
          const sequence = ++calls;
          await new Promise(resolve => setImmediate(resolve));
          const details = { callId, sequence, agentBaseDir, dataRoot, dependency, owner };
          update?.({ content: [], details });
          return { content: [], details };
        }
      }];
    };
  `);
  return dir;
}

it('从宿主解析依赖，并发加载同一助手和不同助手的同名工具时各自持有实例', async () => {
  const [one, two] = await Promise.all([fixture('one'), fixture('two')]);
  const dependency = process.getBuiltinModule('module').createRequire(__filename).resolve('yaml');
  async function run(sessionId: string, dir: string) {
    setToolContext(sessionId, { workingDirectory: dir });
    const [tool] = bindToolsToSession(await loadAssetTools(dir), sessionId);
    const updates: unknown[] = [];
    const result = await tool.execute(sessionId, {}, undefined, () => updates.push(getToolContext()));
    expect(updates).toEqual([{ sessionId, workingDirectory: dir }]);
    expect(result.details).toEqual({
      callId: sessionId, sequence: 1, agentBaseDir: dir, dataRoot: root, dependency, owner: path.basename(dir),
    });
  }
  await Promise.all([run('A', one), run('B', one), run('C', two)]);
  expect(getToolRegistry().has('private_gate')).toBe(false);
});

it('拒绝通过链接加载另一个助手的同名模块', async () => {
  const one = await fixture('one', 'linked/gate.cjs');
  const two = await fixture('two');
  await symlink(two, path.join(one, 'linked'), 'junction');
  await expect(loadAssetTools(one)).rejects.toThrow('inside its asset directory');
});

it('只允许当前助手在绑定的会话工具调用内访问上游输入', async () => {
  const dir = await fixture('one');
  await writeFile(path.join(dir, 'gate.cjs'), `
    exports.createTools = async ({ getWorkerInputs }) => [{
      name: 'private_gate', label: '读取', description: '读取输入', enabled: true, category: 'system',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const input = getWorkerInputs()?.collections[0];
        if (!input) return { content: [], details: null };
        await input.recheck();
        input.manifest.items.pop();
        return { content: [], details: input.recheck };
      }
    }];`);
  const sessionId = 'A';
  setToolContext(sessionId, { workingDirectory: dir });
  setToolContext('B', { workingDirectory: dir });
  const tools = await loadAssetTools(dir);
  const [tool] = bindToolsToSession(tools, sessionId);
  const [other] = bindToolsToSession(tools, 'B');
  const manifest = { workItemId: 'source', items: ['one'] };
  const input = { manifest, recheck: vi.fn(async () => {}), async readFile(): Promise<never> { throw new Error(); } };
  const options = { sessionId, agentBaseDir: dir, runId: 'run', workItemId: 'deliver', artifactRoot: root, collections: [input] };
  expect((await tool.execute('outside', {})).details).toBeNull();
  await withWorkerInputs(options, async () => {
    await expect(other.execute('wrong-session', {})).rejects.toThrow('授权已失效');
    const result = await tool.execute('read', {});
    const stale = result.details as () => Promise<void>;
    await expect(stale()).rejects.toThrow('授权已失效');
  });
  await expect(withWorkerInputs({ ...options, agentBaseDir: root }, () => tool.execute('wrong-agent', {})))
    .rejects.toThrow('授权已失效');
  expect(manifest.items).toEqual(['one']);
  expect(input.recheck).toHaveBeenCalledOnce();
  expect((await tool.execute('after', {})).details).toBeNull();
});

it('普通任务可写约定文件，不能通过原路径、别名或删除父目录破坏上游交付', async () => {
  const artifactRoot = path.join(root, 'run', 'artifacts');
  const outputPath = path.join(artifactRoot, 'index.html');
  const manifest = path.join(artifactRoot, 'manifest.json');
  const alias = path.join(root, 'alias');
  await mkdir(artifactRoot, { recursive: true });
  await writeFile(manifest, 'original');
  await symlink(artifactRoot, alias, 'junction');
  const sessionId = 'ordinary';
  setToolContext(sessionId, { workingDirectory: root });
  const [operation] = bindToolsToSession([{ async execute() {
    const target = (fullPath: string) => ({ fullPath, boundary: root, displayPath: fullPath });
    for (const file of [manifest, path.join(alias, 'manifest.json'), path.dirname(artifactRoot)]) {
      await expect(changeManagedFile(target(file), undefined, undefined, 'delete')).rejects.toThrow('约定的交付文件');
    }
    await changeManagedFile(target(outputPath), undefined, undefined, () => '<p>ok</p>');
  } }], sessionId);
  await withWorkerInputs({ sessionId, agentBaseDir: root, artifactRoot, runId: 'run', workItemId: 'task',
    outputPath, collections: [] }, () => operation.execute());
  expect(await readFile(outputPath, 'utf8')).toBe('<p>ok</p>');
  expect(await readFile(manifest, 'utf8')).toBe('original');
});

it('看板附件仅由本次调用读取，下游不能借助 data 别名、递归列举或链接读取原件', async () => {
  const dir = await fixture('one');
  const runId = 'run-board-test';
  const run = path.join(root, 'agent-collaborations', 'flow', 'runs', runId);
  const file = path.join(run, 'inputs', 'private.txt');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'private');
  const upload = path.join(root, 'agent-collaborations', '.board-uploads', 'id', 'staged.txt');
  await mkdir(path.dirname(upload), { recursive: true });
  await writeFile(upload, 'staged');
  await writeFile(path.join(run, 'binding.json'), '{}');
  await symlink(file, path.join(root, 'alias'));
  await writeFile(path.join(dir, 'gate.cjs'), `
    exports.createTools = async ({ getWorkerInputs }) => [{
      name: 'private_gate', label: '读取', description: '读取输入', enabled: true, category: 'system',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const file = getWorkerInputs()?.attachments?.[0];
        return { content: [], details: file ? [(await file.read()).toString(), file.read] : null };
      }
    }];`);
  const sessionId = 'board';
  setToolContext(sessionId, { workingDirectory: dir });
  const [tool] = bindToolsToSession(await loadAssetTools(dir), sessionId);
  const options = { sessionId, agentBaseDir: dir, artifactRoot: path.join(run, 'artifacts'),
    runId, workItemId: 'root', collections: [] };
  const boardInputs = {
    attachments: [{ id: 'one', name: '资料.txt', size: 7 }],
    read: vi.fn(async () => Buffer.from('private')),
  };
  await withWorkerInputs({ ...options, boardInputs }, async () => {
    const result = await tool.execute('root', {});
    const [text, stale] = result.details as [string, () => Promise<Uint8Array>];
    expect(text).toBe('private');
    await expect(stale()).rejects.toThrow('授权已失效');
  });
  for (const current of [options, { ...options, runId: 'unrelated', artifactRoot: path.join(root, 'other', 'artifacts') }]) {
    await withWorkerInputs({ ...current, workItemId: 'downstream' }, async () => {
      expect((await tool.execute('downstream', {})).details).toBeNull();
      const [read, list, write] = bindToolsToSession(
        ['read_file', 'list_files', 'write_file'].map(name => fileTools.find(t => t.name === name)!), sessionId,
      );
      for (const filePath of [file, 'data/alias', upload, path.join(run, 'binding.json')]) {
        expect((await read.execute('read', { filePath })).details).toMatchObject({ success: false });
        expect((await write.execute('write', { filePath, content: '{}' })).details).toMatchObject({ success: false });
      }
      const result = await list.execute('list', { directory: 'data', recursive: true });
      expect(result.details).toMatchObject({ success: true });
      expect(JSON.stringify(result.details)).not.toMatch(/private.txt|alias|staged.txt|binding.json/);
    });
  }
  expect(await readFile(file, 'utf8')).toBe('private');
  expect(boardInputs.read).toHaveBeenCalledOnce();
});
