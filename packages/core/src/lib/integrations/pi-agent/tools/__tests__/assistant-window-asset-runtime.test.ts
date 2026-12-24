// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadAssetTools } from '../asset-runtime';
import { bindToolsToSession } from '../bind-session';
import { getToolContext, getToolContextManager, setToolContext } from '../context';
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
