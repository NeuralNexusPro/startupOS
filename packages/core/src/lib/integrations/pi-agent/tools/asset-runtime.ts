import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type { TSchema } from '@sinclair/typebox';
import { ToolRegistry } from './registry';
import type { ToolRegistration } from '../types';
import { getAgentsDataDir, getDataRoot } from '../../../paths';
import { parse } from 'yaml';

interface AssetToolRuntime {
  createTools(context: { agentBaseDir: string; dataRoot: string; hostRequire: NodeRequire }): Promise<ToolRegistration[]>;
}

/** Agent-owned modules are loaded only for that Agent, never into the global registry. */
export async function loadAssetTools(agentBaseDir?: string, agentsDir = getAgentsDataDir()): Promise<AgentTool<TSchema>[]> {
  if (!agentBaseDir) return [];
  if (path.dirname(path.resolve(agentBaseDir)) !== path.resolve(agentsDir)) return [];
  let markdown: string;
  try { markdown = await readFile(path.join(agentBaseDir, 'Tool.md'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1];
  if (!/^runtimeModule\s*:/m.test(header ?? '')) return [];
  const parsed: unknown = parse(header ?? '');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Agent tool configuration');
  const config = parsed as Record<string, unknown>;
  const relativeEntry = config['runtimeModule'];
  if (typeof relativeEntry !== 'string' || !relativeEntry.trim()) throw new Error('Invalid Agent tool module');
  const root = await realpath(agentBaseDir);
  if (path.dirname(root) !== await realpath(agentsDir)) return [];
  const entry = await realpath(path.resolve(root, relativeEntry));
  const relative = path.relative(root, entry);
  if (path.isAbsolute(relativeEntry) || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Agent tool module must stay inside its asset directory');
  }
  // 运行时资产不在 Webpack 依赖图中。通过 Node 获取原生加载器，保留宿主的依赖解析基准。
  const hostRequire = process.getBuiltinModule('module').createRequire(__filename);
  const runtime = hostRequire(entry) as AssetToolRuntime;
  if (typeof runtime.createTools !== 'function') throw new Error('Invalid Agent tool runtime');
  const registry = new ToolRegistry();
  const tools = await runtime.createTools({ agentBaseDir: root, dataRoot: getDataRoot(), hostRequire });
  const allowed = Array.isArray(config['allowedTools']) ? config['allowedTools'].filter((name): name is string => typeof name === 'string') : [];
  for (const tool of tools) {
    if (!allowed?.includes(tool.name)) throw new Error(`Agent tool is not declared in Tool.md: ${tool.name}`);
    registry.register(tool);
  }
  return registry.toAgentTools();
}
