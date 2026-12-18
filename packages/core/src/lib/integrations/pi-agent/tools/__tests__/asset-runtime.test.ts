import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAssetTools as loadAgentTools } from '../asset-runtime';
import { getToolRegistry } from '../registry';

const loadAssetTools = (dir?: string) => loadAgentTools(dir, os.tmpdir());

const roots: string[] = [];
async function asset(entry = 'runtime/tools.cjs', allowed = 'private_fixture') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-asset-tools-'));
  roots.push(root);
  await mkdir(path.join(root, 'runtime'));
  await writeFile(path.join(root, 'Tool.md'), `---\nruntimeModule: ${entry}\nallowedTools: [${allowed}]\n---\n`);
  await writeFile(path.join(root, 'runtime/tools.cjs'), `exports.createTools = async () => [{
    name:'private_fixture', label:'测试工具', description:'当前 Agent 私有工具', enabled:true, category:'system',
    parameters:{type:'object',properties:{}}, execute:async()=>({content:[{type:'text',text:'ok'}]})
  }];`);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('Agent-owned tool modules', () => {
  it('ignores modules in unrelated workspaces', async () => {
    expect(await loadAgentTools(await asset())).toEqual([]);
  });
  it('loads only declared tools without registering them globally or exposing them to another Agent', async () => {
    const tools = await loadAssetTools(await asset());
    expect(tools.map(tool => tool.name)).toEqual(['private_fixture']);
    expect(getToolRegistry().has('private_fixture')).toBe(false);
    expect(await loadAssetTools()).toEqual([]);
  });
  it('rejects undeclared tools', async () => {
    await expect(loadAssetTools(await asset('runtime/tools.cjs', 'different_tool'))).rejects.toThrow('not declared');
  });
  it('accepts standard YAML quoted paths and block tool lists', async () => {
    const root = await asset();
    await writeFile(path.join(root, 'Tool.md'), '---\nruntimeModule: "runtime/tools.cjs"\nallowedTools:\n  - private_fixture\n---\n');
    expect((await loadAssetTools(root)).map(tool => tool.name)).toEqual(['private_fixture']);
  });
  it('rejects tool module paths outside the Agent directory', async () => {
    const root = await asset('../outside.cjs');
    const outside = path.join(root, '../outside.cjs');
    await writeFile(outside, 'exports.createTools = async()=>[]');
    try { await expect(loadAssetTools(root)).rejects.toThrow('inside its asset directory'); }
    finally { await rm(outside, { force: true }); }
  });
});
