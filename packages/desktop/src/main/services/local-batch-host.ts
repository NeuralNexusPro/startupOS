import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import { parse } from 'yaml';
import { z } from 'zod';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import type {
  StandaloneItemAccess, StandaloneItemExecutionHost, StandaloneItemToolParameters,
} from '@originos/core/modules/collaboration-runtime/facade';
import type { DesktopBatchOptions } from './collaboration-standalone-batch-ipc';
import { canProtectCompletions, type DesktopProofStorage } from './collaboration-standalone-recovery';
import { createLocalBatchInputs } from './local-batch-inputs';
import { createCandidatePairReader, matchesCandidatePair } from './native-candidate-reader';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const agentPin = z.object({
  agentId: z.string().regex(collaborationIdPattern), name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  agent: digest, tools: digest, entry: digest, board: digest, runtime: digest,
}).strict();
const legacyPolicy = z.object({
  version: z.literal(1), root: z.string(), definitionId: z.string().regex(collaborationIdPattern),
  capacity: z.number().int().min(1).max(8), dispatch: agentPin, item: agentPin, report: agentPin,
}).strict();
const sessionPin = agentPin.omit({ board: true, name: true }).extend({
  // A single ordinary module may have no separate runtime/entry.cjs.
  runtime: digest.optional(), reader: z.literal('candidate-pair-v1'),
  resultTools: z.array(agentPin.shape.name).nonempty().refine(names => new Set(names).size === names.length),
});
const policySchema = z.discriminatedUnion('version', [
  legacyPolicy, legacyPolicy.extend({ version: z.literal(2), item: sessionPin }),
]);
type Pin = z.infer<typeof agentPin>;
type Policy = z.infer<typeof policySchema>;

interface LocalBatchStartup {
  root: string;
  /** Private main-process profile, outside the application data tree. */
  profile: string;
  storage: DesktopProofStorage;
  confirmDirectory(directory: string): Promise<boolean>;
  /** An attachment reference never inherits the original directory grant. */
  authorizeSupplement?: StandaloneItemAccess['authorizeSupplement'];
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
  const watched = new Map<string, string | undefined>();
  try { watched.set(file, stamp(file)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const policy = policySchema.parse(JSON.parse(await readFile(file, 'utf8')));
  if (policy.root !== root || realpathSync(root) !== root || !await canProtectCompletions(storage)) return;
  const pins = [policy.dispatch, policy.item, policy.report];
  if (new Set(pins.map(p => p.agentId)).size !== 3) throw new Error('批量工具授权重复');
  function current() {
    try {
      for (const [filename, version] of watched) {
        if (version === undefined) {
          if (lstatSync(filename, { throwIfNoEntry: false })) return false;
        } else if (stamp(filename) !== version) return false;
      }
      return true;
    } catch { return false; }
  }
  async function verified(filename: string, hash: string) {
    watched.set(filename, stamp(filename));
    const bytes = await readFile(filename);
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('批量工具已变更');
    return bytes.toString('utf8');
  }
  const hostRequire = createRequire(__filename);
  async function checkPin(pin: Policy['item']) {
    const dir = path.join(root, 'agents', pin.agentId);
    await verified(path.join(dir, 'Agent.md'), pin.agent);
    const text = await verified(path.join(dir, 'Tool.md'), pin.tools);
    const frontmatter = parse(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '');
    const config = z.object({
      runtimeModule: z.string().regex(/^runtime\/[a-z0-9_-]+\.cjs$/i), allowedTools: z.array(z.string()),
    }).parse(frontmatter);
    const names = 'reader' in pin ? pin.resultTools : [pin.name];
    if (names.some(name => !config.allowedTools.includes(name))) throw new Error('批量工具未声明');
    const entry = path.join(dir, config.runtimeModule);
    await verified(entry, pin.entry);
    const runtime = path.join(dir, 'runtime/entry.cjs');
    if (pin.runtime) await verified(runtime, pin.runtime);
    else watched.set(runtime, undefined);
    if ('board' in pin) {
      const module = z.object({ boardRuntimeModule: z.literal('runtime/board.cjs') }).parse(frontmatter);
      await verified(path.join(dir, module.boardRuntimeModule), pin.board);
    }
    return { allowed: new Set(config.allowedTools), entry };
  }
  const [, native] = await Promise.all(pins.map(checkPin));
  if (!native || !current()) throw new Error('本机批量授权失效');
  const { allowed } = native;
  if (policy.version === 2) {
    const runtime: unknown = hostRequire(native.entry);
    if (!runtime || typeof runtime !== 'object' || !('createTools' in runtime) || typeof runtime.createTools !== 'function') {
      throw new Error('逐项助手普通入口无效');
    }
  }
  const owner = new AsyncLocalStorage<{
    sessionId: string; signal: AbortSignal; observe?: StandaloneItemToolParameters['observeConversation'];
  }>();
  async function runTask(task: InnerTask) {
    const active = owner.getStore();
    if (policy.version !== 1 || !active || !current() || task.sessionId !== active.sessionId
      || task.tools.some(tool => !allowed.has(tool.name) || tool.name === policy.item.name)) {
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
  const itemTool = policy.version === 1 ? policy.item.name : policy.item.reader + '-' + createHash('sha256')
    .update(JSON.stringify([policy.dispatch, policy.item, policy.report])).digest('hex');
  const inputs = createLocalBatchInputs({
    root, definitionId, storage, confirmDirectory, sessionTool: policy.version === 2 ? itemTool : undefined,
    dispatchAgentId: policy.dispatch.agentId, itemAgentId: policy.item.agentId,
  });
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
  const authorize: StandaloneItemAccess['authorize'] = async (scope, purpose, signal) => {
    if (!current() || scope.assignedAgentId !== policy.item.agentId) return null;
    if (policy.version === 2) {
      if (scope.executionMode !== 'agent-session-v1' || scope.toolName !== itemTool) return null;
      if ((scope.sessionResult || purpose === 'submit') && !matchesCandidatePair(scope, policy.item.resultTools)) return null;
    } else if (scope.executionMode !== undefined || scope.toolName !== policy.item.name) return null;
    const grant = await inputs.authorizeItem(scope, purpose, signal);
    return current() ? grant : null;
  };
  let item: StandaloneItemExecutionHost;
  if (policy.version === 2) {
    const reader = createCandidatePairReader({
      definitionId, agentId: policy.item.agentId, toolName: itemTool, resultTools: policy.item.resultTools, current,
    });
    const authorizeSupplement = options.authorizeSupplement;
    item = {
      userId: 'default', toolName: itemTool, executionMode: 'agent-session-v1',
      readSessionResult: reader, isSessionReader: fn => fn === reader && current(), authorize,
      async authorizeSupplement(scope, signal) {
        const active = () => !signal.aborted && current() && options.authorizeSupplement === authorizeSupplement;
        if (!authorizeSupplement || !active() || scope.userId !== 'default' || scope.definitionId !== definitionId) return null;
        const grant = await authorizeSupplement(scope, signal);
        return active() ? grant : null;
      },
    };
  } else {
    const tool = await load(policy.item);
    item = { userId: 'default', toolName: tool.name, executionTool: tool,
      isIsolatedTool: fn => current() && fn === tool.execute, authorize };
  }
  const report = await load(policy.report);
  const { StandaloneItemCapacity, resolveStandaloneWorkerIdentity, originOSStandaloneWorker } =
    await import('@originos/core/modules/collaboration-runtime/facade');
  if (!current()) throw new Error('本机批量授权失效');
  return {
    root, capacity: new StandaloneItemCapacity(policy.capacity),
    ...(item.executionMode === 'agent-session-v1'
      ? { sessionReader: item.readSessionResult } : { isolatedItemTool: item.executionTool?.execute }),
    capabilities: { supportsForEach: true, permitsBatch: d => current() && permitsLocalBatch(policy, d) },
    authorizeRun: target => current() && ('action' in target || target.definitionId === definitionId),
    dependencies: {
      standaloneBatchHost: {
        userId: 'default', toolName: dispatch.name, executionTool: dispatch,
        async authorize(scope, signal) {
          if (!current() || scope.assignedAgentId !== policy.dispatch.agentId || scope.toolName !== dispatch.name) return null;
          const grant = await inputs.authorizeBatch(scope, signal);
          return current() ? grant : null;
        },
      },
      standaloneItemHost: item,
    },
    ports: {
      async resolveIdentity(row) {
        if (!current()) throw new Error('本机批量授权失效');
        const identity = await resolveStandaloneWorkerIdentity(row);
        if (!current()) throw new Error('本机批量授权失效');
        return identity;
      },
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
