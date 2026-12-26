import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type { TSchema } from '@sinclair/typebox';
import { workerInputsFor } from './worker-inputs';
import { ToolRegistry } from './registry';
import { currentToolCall, runManagedOperation } from './execution-scope';
import { fileTools } from './file-tools';
import { askUserQuestionTools } from './ask-user-question-tools';
import { skillTools } from './skill-tools';
import type { ToolRegistration } from '../types';
import { getAgentsDataDir, getDataRoot } from '../../../paths';
import { parse } from 'yaml';

interface AssetToolRuntime {
  createTools(context: {
    agentBaseDir: string; dataRoot: string; hostRequire: NodeRequire;
    getWorkerInputs?: () => ReturnType<typeof workerInputsFor>;
  }): Promise<ToolRegistration[]>;
}

export interface ItemAgentWorkspace {
  readonly agentBaseDir: string;
  readonly dataRoot: string;
  readonly definitionDir: string;
  readonly userId: string;
  assertCurrent(): Promise<void>;
}

/** Only these built-ins honor the restricted context. Never trust a same-name global replacement. */
export async function loadItemTools(item: ItemAgentWorkspace, agentType?: string): Promise<AgentTool<TSchema>[]> {
  const registry = new ToolRegistry();
  registry.registerBatch([...fileTools, ...askUserQuestionTools, ...skillTools]);
  const native = await loadFromDefinition(item.definitionDir, getAgentsDataDir(), item);
  for (const tool of native) {
    if (registry.has(tool.name)) throw new Error('Ambiguous Agent tool');
  }
  return [...registry.toAgentToolsForScope(agentType), ...native].map(tool => ({
    ...tool,
    async execute(...args: Parameters<typeof tool.execute>) {
      const context = currentToolCall()?.context;
      if (!context?.isolated || context.workingDirectory !== item.agentBaseDir) throw new Error('TOOL_CONTEXT_MISMATCH');
      await item.assertCurrent();
      args[2]?.throwIfAborted();
      // Pi may cancel waiting for a result. Drain the real execution before retiring its workspace.
      return runManagedOperation(() => tool.execute(...args));
    },
  }));
}

/** Agent-owned modules are loaded only for that Agent, never into the global registry. */
export async function loadAssetTools(agentBaseDir?: string, agentsDir = getAgentsDataDir()): Promise<AgentTool<TSchema>[]> {
  return loadFromDefinition(agentBaseDir, agentsDir);
}

async function loadFromDefinition(
  agentBaseDir: string | undefined, agentsDir: string, item?: ItemAgentWorkspace,
): Promise<AgentTool<TSchema>[]> {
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
  const declared = path.resolve(root, relativeEntry);
  const entry = await realpath(declared);
  const relative = path.relative(root, entry);
  if (path.isAbsolute(relativeEntry) || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    throw new Error('Agent tool module must stay inside its asset directory');
  }
  // The host loads this module in place. The item workspace no longer walks the Node installation.
  if (item) {
    const stat = await lstat(entry);
    if (entry !== declared || !stat.isFile() || stat.nlink !== 1) throw new Error('Invalid Agent tool module');
  }
  // 运行时资产不在 Webpack 依赖图中。通过 Node 获取原生加载器，保留宿主的依赖解析基准。
  const hostRequire = process.getBuiltinModule('module').createRequire(__filename);
  const runtime = hostRequire(entry) as AssetToolRuntime;
  if (typeof runtime.createTools !== 'function') throw new Error('Invalid Agent tool runtime');
  const registry = new ToolRegistry();
  const tools = await runtime.createTools({
    agentBaseDir: item?.agentBaseDir ?? root, dataRoot: item?.dataRoot ?? getDataRoot(), hostRequire,
    ...(!item ? { getWorkerInputs: () => workerInputsFor(root) } : {}),
  });
  const allowed = Array.isArray(config['allowedTools']) ? config['allowedTools'].filter((name): name is string => typeof name === 'string') : [];
  for (const tool of tools) {
    if (!allowed?.includes(tool.name)) throw new Error(`Agent tool is not declared in Tool.md: ${tool.name}`);
    if (item && registry.has(tool.name)) throw new Error('Ambiguous Agent tool');
    registry.register(tool);
  }
  return registry.toAgentTools();
}
