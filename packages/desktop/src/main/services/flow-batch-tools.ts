import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Type } from '@sinclair/typebox';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type {
  StandaloneBatchHost, StandaloneBatchManifest, StandaloneBatchToolParameters, StandaloneBatchToolResult,
  StandaloneItemAccess, StandaloneItemScope, StandaloneItemSessionHost, StandaloneItemSessionReader,
  StandaloneRunExecutionPorts, StandaloneWorkerPort,
} from '@originos/core/modules/collaboration-runtime/facade';
import { flowAgent, validAgentDirectory } from './flow-batch-assets';
import {
  candidatePairTools, createCandidatePairReader, hasCandidateExport, matchesCandidatePair,
} from './native-candidate-reader';

const userId = 'default';
export const flowManifestToolName = 'submit_flow_manifest_v1';
type Definition = Awaited<ReturnType<typeof flowAgent>>;
interface Options {
  root: string;
  itemTool: string;
  current(): boolean;
  authorizeBatch: StandaloneBatchHost['authorize'];
  authorizeItem: StandaloneItemAccess['authorize'];
  readManagedItemSessionResult: StandaloneItemSessionReader;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('批量工具未获本次执行授权');
}

function hostTool(name: string, execute: AgentTool['execute']): AgentTool {
  return Object.freeze({
    name, label: name, description: '提交本轮已授权的交付，无需参数。',
    parameters: Type.Object({}, { additionalProperties: false }), execute,
  });
}

function genericManifest({ source, batchId, inputs }: StandaloneBatchToolParameters): StandaloneBatchToolResult {
  const entries: StandaloneBatchManifest['entries'][number][] = [];
  const exclusions: StandaloneBatchManifest['exclusions'][number][] = [];
  for (const { sourceKey, displayName, inputRef, digest } of inputs) {
    if (digest) entries.push({ sourceKey, displayName, inputRef, digest });
    else exclusions.push({ sourceKey, displayName, reason: '文件未通过输入核验' });
  }
  return { source, manifest: { schemaVersion: 1, batchId, entries, exclusions } };
}

function manifestHost({ root, current, authorizeBatch }: Options): StandaloneBatchHost {
  // Core prepares parameters after a real Pi call starts. Only listInputs opens an invocation.
  // Read-only authorization on ledger replay must not create an executable capability.
  const pending = new Map<string, {
    params: StandaloneBatchToolParameters; agent: Definition; release(): void;
  }>();
  const executionTool = hostTool(flowManifestToolName, async (call, raw, signal) => {
    const { source } = raw as StandaloneBatchToolParameters;
    const prepared = pending.get(source.sessionId);
    check(signal && prepared && call === prepared.params.source.toolCallId && isDeepStrictEqual(raw, prepared.params));
    prepared.release();
    const active = () => { signal.throwIfAborted(); check(current()); };
    active();
    const { agent, params } = prepared;
    await agent.recheck();
    active();
    if (!agent.name) {
      return { content: [{ type: 'text', text: '已核对输入清单' }], details: genericManifest(params) };
    }
    const execute = await agent.loadBoard(active);
    const result = await execute(call, params, signal);
    await agent.recheck();
    active();
    return result;
  });
  return {
    userId, toolName: flowManifestToolName, executionTool,
    async authorize(scope, signal) {
      signal.throwIfAborted();
      if (!current() || scope.userId !== userId || scope.toolName !== flowManifestToolName
        || !validAgentDirectory(scope.assignedAgentId)) return null;
      const grant = await authorizeBatch(scope, signal);
      signal.throwIfAborted();
      if (!grant || !current() || !isDeepStrictEqual(scope, grant.scope)) return null;
      return {
        ...grant,
        async listInputs(listSignal) {
          const lifetime = AbortSignal.any([signal, listSignal]);
          const active = () => { lifetime.throwIfAborted(); check(current()); };
          active();
          const agent = await flowAgent(root, scope.assignedAgentId, 'dispatch');
          active();
          const rows = await grant.listInputs(lifetime);
          await agent.recheck();
          active();
          const { input, batchId } = grant;
          const params: StandaloneBatchToolParameters = {
            mode: 'manifest-only', batchId, source: { ...scope, input: { ...input } },
            inputs: rows.map(row => ({
              ...row, sourceKey: createHash('sha256').update(JSON.stringify([input.kind, input.ref, row.inputRef])).digest('hex'),
            })),
          };
          const { sessionId } = scope;
          check(!pending.has(sessionId));
          const release = () => {
            lifetime.removeEventListener('abort', release);
            pending.delete(sessionId);
          };
          pending.set(sessionId, { agent, params, release });
          lifetime.addEventListener('abort', release, { once: true });
          return rows;
        },
      };
    },
  };
}

function ordinaryWorker({ root, current }: Options): StandaloneWorkerPort {
  return {
    async execute(request) {
      const { item, identity, runId, batchUserId } = request;
      const id = item.assignedAgentId;
      request.shutdown?.throwIfAborted();
      check(current() && !request.summaryTool && item.execution?.mode !== 'forEach'
        && validAgentDirectory(id) && identity.entryId === id
        && identity.entryType === (item.agentType === 'assistant' ? 'agent' : 'role-agent')
        && identity.agentBaseDir === path.join(root, 'agents', id));
      const collections = request.upstreamArtifacts.flatMap(({ collection }) => collection ? [collection] : []);
      check((batchUserId === undefined || batchUserId === userId)
        && (!collections.length || batchUserId === userId) && collections.every(({ manifest }) =>
        manifest.runId === runId && item.dependsOn.includes(manifest.workItemId)));
      const { originOSStandaloneWorker } = await import('@originos/core/modules/collaboration-runtime/facade');
      const agent = collections.length ? await flowAgent(root, id, 'summary') : undefined;
      request.shutdown?.throwIfAborted();
      check(current());
      if (!agent?.name) return originOSStandaloneWorker.execute(request);
      // Defer loading until Core confirms the attempt, session and live upstream collection.
      let available = true;
      const summaryTool = hostTool(agent.name, async (call, raw, signal) => {
        const args = raw as { mode: string; collections: unknown[] };
        check(available && signal && args.mode === 'collection-report-v1' && Array.isArray(args.collections)
          && args.collections.length === collections.length && collections.every((value, i) => args.collections[i] === value));
        available = false;
        const active = () => { signal.throwIfAborted(); check(current()); };
        active();
        const execute = await agent.loadBoard(active);
        const result = await execute(call, { mode: 'collection-report-v1', collections }, signal);
        await agent.recheck();
        active();
        return result;
      });
      try { return await originOSStandaloneWorker.execute({ ...request, summaryTool }); }
      finally { available = false; }
    },
  };
}

function managedReceipt(scope: StandaloneItemScope) {
  const result = scope.sessionResult;
  if (!result || result.files.length !== 1 || !/^[a-f0-9]{64}$/.test(result.buildId)) return false;
  const [file] = result.files;
  return (result.toolName === 'write_file' || result.toolName === 'edit_file')
    && file.callId === scope.toolCallId && file.toolName === result.toolName && file.detailsDigest === result.detailsDigest;
}

function itemHost({ root, itemTool, current, authorizeItem, readManagedItemSessionResult }: Options): StandaloneItemSessionHost {
  async function authorize(scope: StandaloneItemScope, purpose: 'execute' | 'submit' | 'read', signal: AbortSignal) {
    signal.throwIfAborted();
    if (!current() || scope.userId !== userId || scope.toolName !== itemTool
      || scope.executionMode !== 'agent-session-v1' || !validAgentDirectory(scope.assignedAgentId)) return null;
    const grant = await authorizeItem(scope, purpose, signal);
    if (!grant || !current() || !isDeepStrictEqual(grant.scope, scope)) return null;
    const agent = await flowAgent(root, scope.assignedAgentId);
    const declared = candidatePairTools.filter(name => agent.allowed.has(name));
    const approved = declared.filter(name => !agent.disabled.has(name));
    if (declared.length && (!approved.length || !agent.runtimeModule)) return null;
    const inputOnly = purpose === 'execute' && scope.toolCallId === 'session-input'
      || purpose === 'read' && scope.toolCallId === 'resume-input';
    if (scope.sessionResult) {
      if (purpose === 'execute' || scope.sessionResult.files.some(file => agent.disabled.has(file.toolName))
        || !(approved.length ? matchesCandidatePair(scope, approved) : managedReceipt(scope))) return null;
    } else if (!inputOnly) return null;
    signal.throwIfAborted();
    return current() ? { grant, agent, approved } : null;
  }
  const readSessionResult: StandaloneItemSessionReader = async request => {
    const { attempt, calls, agentBaseDir, dataRoot, signal } = request;
    try {
      const access = await authorize({ ...attempt, toolCallId: 'session-input' }, 'execute', signal);
      if (!access || attempt.digest !== request.input.digest || access.grant.inputBytes !== request.input.bytes) return null;
      const { agent, approved } = access;
      await agent.verifyWorkspace(dataRoot, agentBaseDir);
      // An undeclared or revoked terminal call must not select an earlier native export or a managed write.
      if (!approved.length && calls.some(hasCandidateExport)) return null;
      if (calls.some(call => candidatePairTools.includes(call.toolName) && !approved.includes(call.toolName))) return null;
      const reader = approved.length ? createCandidatePairReader({
        agentId: attempt.assignedAgentId, definitionId: attempt.definitionId, toolName: itemTool, resultTools: approved, current,
      }) : readManagedItemSessionResult;
      const active = () => { signal.throwIfAborted(); check(current()); };
      active();
      const result = await reader(request);
      if (!result || result.files.some(file => agent.disabled.has(file.toolName))) return null;
      await agent.recheck();
      active();
      const files = result.files.map(file => ({
        ...file,
        async *read() {
          await agent.recheck();
          active();
          for await (const chunk of file.read()) { active(); yield chunk; }
          await agent.recheck();
          active();
        },
      }));
      return { ...result, files };
    } catch { signal.throwIfAborted(); return null; }
  };
  return {
    userId, toolName: itemTool, executionMode: 'agent-session-v1', readSessionResult,
    isSessionReader: fn => current() && fn === readSessionResult,
    async authorize(scope, purpose, signal) {
      try { return (await authorize(scope, purpose, signal))?.grant ?? null; }
      catch { signal.throwIfAborted(); return null; }
    },
  };
}

/** Main-process ports only. Both authorizers must resolve the current frozen flow and its input grant. */
export function createFlowBatchTools(options: Options) {
  const { root, current } = options;
  const resolveIdentity: StandaloneRunExecutionPorts['resolveIdentity'] = async item => {
    check(current() && validAgentDirectory(item.assignedAgentId));
    const { resolveStandaloneWorkerIdentity } = await import('@originos/core/modules/collaboration-runtime/facade');
    const identity = await resolveStandaloneWorkerIdentity(item);
    check(identity.entryId === item.assignedAgentId && identity.agentBaseDir === path.join(root, 'agents', identity.entryId));
    // Check the ordinary entry before the launcher can load it, including for item-only assistants.
    await flowAgent(root, identity.entryId);
    check(current());
    return identity;
  };
  return {
    standaloneBatchHost: manifestHost(options),
    standaloneItemHost: itemHost(options),
    resolveIdentity,
    worker: ordinaryWorker(options),
  };
}
