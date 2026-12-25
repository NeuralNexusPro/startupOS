import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import { parse } from 'yaml';
import { z } from 'zod';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import type { StandaloneItemToolParameters } from '@originos/core/modules/collaboration-runtime/facade';
import type { DesktopBatchOptions } from './collaboration-standalone-batch-ipc';
import { canProtectCompletions, type DesktopProofStorage } from './collaboration-standalone-recovery';
import { createLocalBatchInputs } from './local-batch-inputs';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const agentPin = z.object({
  agentId: z.string().regex(collaborationIdPattern), name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  agent: digest, tools: digest, entry: digest, board: digest, runtime: digest,
}).strict();
const policySchema = z.object({
  version: z.literal(1), root: z.string(), definitionId: z.string().regex(collaborationIdPattern),
  capacity: z.number().int().min(1).max(8), dispatch: agentPin, item: agentPin, report: agentPin,
}).strict();
type Pin = z.infer<typeof agentPin>;
type Policy = z.infer<typeof policySchema>;

interface LocalBatchStartup {
  root: string;
  /** Private main-process profile, outside the application data tree. */
  profile: string;
  storage: DesktopProofStorage;
  confirmDirectory(directory: string): Promise<boolean>;
}

interface InnerTask {
  sessionId: string;
  prompt: string;
  tools: AgentTool[];
  signal: AbortSignal;
}
type Asset = {
  createBoardTool(context: {
    agentBaseDir: string; dataRoot: string; hostRequire: NodeRequire;
    runTask?: (task: InnerTask) => Promise<string>;
  }): Promise<Pick<AgentTool, 'name' | 'execute'>>;
};

function stamp(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file) throw new Error('批量授权文件无效');
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join('-');
}

/** A launch grant pins a single graph and three separate Agent-owned tool implementations. */
export function permitsLocalBatch(policy: Policy, definition: AgentCollaborationDefinition): boolean {
  if (definition.id !== policy.definitionId || definition.deliveries.length !== 3) return false;
  const worker = definition.deliveries.find(d => d.execution?.mode === 'forEach');
  const start = definition.deliveries.find(d => d.dependsOn.length === 0);
  const finish = definition.deliveries.find(d => d !== start && d !== worker);
  return !!start && !!worker && !!finish && start !== worker
    && start.agentId === policy.dispatch.agentId && worker.agentId === policy.item.agentId
    && finish.agentId === policy.report.agentId && finish.execution?.mode !== 'forEach'
    && worker.dependsOn.length === 1 && worker.dependsOn[0] === start.id
    && finish.dependsOn.length === 1 && finish.dependsOn[0] === worker.id
    && definition.deliveries.every(d => d.artifactPath && d.criteria.some(c => c.check === 'artifact_exists'));
}

/** No configuration is discovered from a renderer, a draft, or the writable Agent directory. */
export async function createLocalBatchHost(options: LocalBatchStartup): Promise<DesktopBatchOptions | undefined> {
  const { root, profile, storage, confirmDirectory } = options;
  const file = path.join(profile, 'batch-host.json');
  const watched = new Map<string, string>();
  try { watched.set(file, stamp(file)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const policy = policySchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  if (policy.root !== root || realpathSync(root) !== root || !await canProtectCompletions(storage)) return;
  const pins = [policy.dispatch, policy.item, policy.report];
  if (new Set(pins.map(p => p.agentId)).size !== 3) throw new Error('批量工具授权重复');
  function current() {
    try {
      for (const [filename, version] of watched) if (stamp(filename) !== version) return false;
      return true;
    } catch { return false; }
  }
  function verified(filename: string, hash: string) {
    watched.set(filename, stamp(filename));
    const bytes = readFileSync(filename);
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('批量工具已变更');
    return bytes.toString('utf8');
  }
  function checkPin(pin: Pin) {
    const dir = path.join(root, 'agents', pin.agentId);
    verified(path.join(dir, 'Agent.md'), pin.agent);
    const text = verified(path.join(dir, 'Tool.md'), pin.tools);
    const frontmatter = parse(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '');
    const config = z.object({
      runtimeModule: z.string().regex(/^runtime\/[a-z0-9_-]+\.cjs$/i), boardRuntimeModule: z.literal('runtime/board.cjs'),
      allowedTools: z.array(z.string()),
    }).parse(frontmatter);
    if (!config.allowedTools.includes(pin.name)) throw new Error('批量工具未声明');
    verified(path.join(dir, config.runtimeModule), pin.entry);
    verified(path.join(dir, 'runtime/entry.cjs'), pin.runtime);
    verified(path.join(dir, config.boardRuntimeModule), pin.board);
    return new Set(config.allowedTools);
  }
  const [, allowed] = pins.map(checkPin);
  const hostRequire = createRequire(__filename);
  const owner = new AsyncLocalStorage<{
    sessionId: string; signal: AbortSignal; observe?: StandaloneItemToolParameters['observeConversation'];
  }>();
  async function runTask(task: InnerTask) {
    const active = owner.getStore();
    if (!active || !current() || task.sessionId !== active.sessionId
      || task.tools.some(tool => !allowed?.has(tool.name) || tool.name === policy.item.name)) {
      throw new Error('逐项会话或工具不匹配');
    }
    const { agentManager } = await import('@originos/core/lib/features/agent/server');
    const agent = agentManager.getAgent(task.sessionId);
    if (!agent) throw new Error('逐项会话已失效');
    const signal = AbortSignal.any([task.signal, active.signal]);
    const approved = new Set(task.tools.map(tool => tool.name));
    return agent.runIsolatedToolTask(task.tools, task.prompt, signal, event => {
      if (signal.aborted || !active.observe) return;
      if (event.type === 'message_end') {
        if (event.message.role === 'assistant' && current()) active.observe(event);
        return;
      }
      if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end'
        && event.type !== 'tool_execution_update') return;
      if (!approved.has(event.toolName) || !current()) return;
      if (event.type === 'tool_execution_end') {
        const details: unknown = event.result?.details;
        const rejected = !!details && typeof details === 'object' && 'ok' in details && details.ok === false;
        active.observe({ ...event, isError: event.isError || rejected });
      } else active.observe(event);
    });
  }
  const { definitionId } = policy;
  const inputs = createLocalBatchInputs({ root, definitionId, storage, confirmDirectory });
  async function load(pin: Pin): Promise<AgentTool> {
    if (!current()) throw new Error('本机批量授权失效');
    const agentBaseDir = path.join(root, 'agents', pin.agentId);
    const entry = path.join(agentBaseDir, 'runtime/board.cjs');
    const runtime: Asset = hostRequire(entry);
    const tool = await runtime.createBoardTool({
      agentBaseDir, dataRoot: root, hostRequire, ...(pin === policy.item ? { runTask } : {}),
    });
    if (tool.name !== pin.name || typeof tool.execute !== 'function') throw new Error('批量工具身份不匹配');
    const execute = tool.execute.bind(tool);
    const guarded: AgentTool = {
      name: pin.name, label: pin.name, description: '执行已授权的本轮交付', parameters: Type.Object({}),
      async execute(call, params, signal) {
        if (!signal || !current()) throw new Error('本机批量授权失效');
        signal.throwIfAborted();
        if (pin !== policy.item) return execute(call, params, signal);
        const input = params as StandaloneItemToolParameters;
        const { source } = input;
        if (input.mode !== 'item-files-v1' || source.assignedAgentId !== pin.agentId
          || source.definitionId !== definitionId || source.userId !== 'default' || source.toolCallId !== call) {
          throw new Error('子项工具归属不匹配');
        }
        const displayName = await inputs.displayName(source, signal);
        signal.throwIfAborted();
        const { bindToolsToSession } = await import('@originos/core/lib/features/agent/server');
        const [bound] = bindToolsToSession([{ execute }], source.sessionId);
        if (!bound || !current()) throw new Error('逐项授权已变更');
        const { observeConversation: observe, ...files } = input;
        return owner.run({ sessionId: source.sessionId, signal, observe },
          () => bound.execute(call, { ...files, displayName }, signal));
      },
    };
    return Object.freeze(guarded);
  }
  const dispatch = await load(policy.dispatch);
  const item = await load(policy.item);
  const report = await load(policy.report);
  const { StandaloneItemCapacity, resolveStandaloneWorkerIdentity, originOSStandaloneWorker } =
    await import('@originos/core/modules/collaboration-runtime/facade');
  if (!current()) throw new Error('本机批量授权失效');
  return {
    root, capacity: new StandaloneItemCapacity(policy.capacity), isolatedItemTool: item.execute,
    capabilities: { supportsForEach: true, permitsBatch: d => current() && permitsLocalBatch(policy, d) },
    authorizeRun: target => current() && ('action' in target || target.definitionId === definitionId),
    dependencies: {
      standaloneBatchHost: {
        userId: 'default', toolName: dispatch.name, executionTool: dispatch,
        authorize: (scope, signal) => current() && scope.assignedAgentId === policy.dispatch.agentId
          ? inputs.authorizeBatch(scope, signal) : Promise.resolve(null),
      },
      standaloneItemHost: {
        userId: 'default', toolName: item.name, executionTool: item,
        isIsolatedTool: fn => current() && fn === item.execute,
        authorize: (scope, purpose, signal) => current() && scope.assignedAgentId === policy.item.agentId
          ? inputs.authorizeItem(scope, purpose, signal) : Promise.resolve(null),
      },
    },
    ports: {
      resolveIdentity: row => resolveStandaloneWorkerIdentity(row),
      worker: {
        async execute(request) {
          if (!current() || request.item.assignedAgentId !== policy.report.agentId
            || request.upstreamArtifacts.length !== 1 || !request.upstreamArtifacts[0]?.collection) {
            throw new Error('汇总工具未获得本轮集合');
          }
          return originOSStandaloneWorker.execute({ ...request, summaryTool: report });
        },
      },
    },
    onError: (_target, error) => console.warn('[CollaborationService] 批量执行异常', error instanceof Error ? error.name : 'Error'),
  };
}
