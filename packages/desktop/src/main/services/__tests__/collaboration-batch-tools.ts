import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import { Agent, type AgentEvent, type AgentTool } from '@originos/pi-agent-adapter';
import type { AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import type {
  StandaloneBatchToolParameters, StandaloneBoardHostOptions, StandaloneItemToolParameters,
} from '@originos/core/modules/collaboration-runtime/facade';
import type { agentManager } from '@originos/core/lib/features/agent/server';

// Use real Pi tool events, isolated input/output ports, session storage and ledger writes.
// Only the model stream and the two tool implementations are controlled by the test.
export async function controlledTools(root: string, count: number, lost?: number) {
  const { getAgentCollaborationRunDirectory } = await import('@originos/core/lib/features/agent-collaboration');
  const inputRoot = await mkdtemp(path.join(root, 'inputs-'));
  const inputs = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const inputRef = String(i + 1);
    const displayName = inputRef + '.dwg';
    const digest = createHash('sha256').update(inputRef).digest('hex');
    await writeFile(path.join(inputRoot, displayName), inputRef);
    return { inputRef, displayName, digest };
  }));
  const gates = inputs.map(() => Promise.withResolvers<void>());
  let scans = 0;
  const starts: number[] = [];
  const nextIssue = new Map<number, 'needs_input' | 'failed'>();
  const active = new Set<number>();
  const reports = new Map<string, string>();
  let omitReport = false;
  let peak = 0;
  const toolName = 'drawings';
  const execute = async (_id: string, raw: unknown) => {
    const params = raw as StandaloneBatchToolParameters | StandaloneItemToolParameters;
    const { source } = params;
    const content = [{ type: 'text' as const, text: 'PRIVATE ' + inputRoot }];
    if (params.mode === 'manifest-only') {
      const manifest = { schemaVersion: 1, batchId: params.batchId, entries: params.inputs, exclusions: [] };
      return { content, details: { source, manifest } };
    }
    const { definitionId, runId, workItemId, inputRef } = params.source;
    const run = getAgentCollaborationRunDirectory(definitionId, runId, root);
    reports.set(workItemId, path.join(run, 'artifacts', 'output', 'reporter.json'));
    const i = Number(inputRef);
    starts.push(i);
    active.add(i);
    peak = Math.max(peak, active.size);
    await gates[i - 1]!.promise;
    if (i === lost) throw new Error('Lost tool response ' + inputRoot);
    const status = nextIssue.get(i);
    if (status) {
      nextIssue.delete(i);
      await Array.fromAsync(params.readInput());
      active.delete(i);
      const issue = { status, reason: status === 'needs_input' ? '缺少尺寸' : '导入失败', stopped: true };
      return { content, details: { source, issue } };
    }
    const model = async function* () {
      yield* params.readInput();
      if (params.readSupplement) yield* params.readSupplement();
    };
    const output = await params.writeOutput('model.glb', model());
    active.delete(i);
    return { content, details: { source, input: params.input, outputs: [output] } };
  };

  type Session = NonNullable<ReturnType<typeof agentManager.getAgent>>;
  const sessions = new Map<string, Session>();
  const getAgent = (id: string) => sessions.get(id) ?? null;
  const getOrCreateAgent = async (sessionId: string, agentId: string) => {
    let first = true;
    let parent: string | undefined;
    const pi = new Agent({
      sessionId,
      initialState: { tools: agentId === 'reporter' ? [] : [
        { name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute },
      ] },
      streamFn: () => {
        const call = { type: 'toolCall', id: 'call-1', name: parent ? 'read_batch_collection' : toolName,
          arguments: parent ? { workItemId: parent, offset: 0 } : {} };
        const message = { role: 'assistant', stopReason: first ? 'toolUse' : 'stop',
          content: first ? [call] : [{ type: 'text', text: '完成' }] };
        first = false;
        return {
          async *[Symbol.asyncIterator]() { yield { type: 'done' }; }, result: async () => message,
        } as unknown as AssistantMessageEventStream;
      },
    });
    const session = {
      getSessionState: async () => ({ sessionId, messages: pi.state.messages }),
      isBusy: () => pi.state.isStreaming,
      getTools: () => pi.state.tools,
      setTools: (tools: AgentTool[]) => { pi.state.tools = tools; },
      subscribe: (listener: (event: AgentEvent) => void) => pi.subscribe(listener),
      async prompt(prompt: string) {
        if (agentId !== 'reporter') return pi.prompt(prompt);
        // Only the actual collection tool installed for this session supplies the report contents.
        parent = [...reports.keys()].find(id => prompt.includes(id));
        if (!parent) throw new Error('汇总未收到已验收批次');
        await pi.prompt(prompt);
        const page = pi.state.messages.find(message => message.role === 'toolResult');
        if (page?.role !== 'toolResult' || page.isError || page.toolName !== 'read_batch_collection') {
          throw new Error('未能读取已验收集合');
        }
        if (omitReport) { omitReport = false; return; }
        await writeFile(reports.get(parent)!, JSON.stringify(page.details), { flag: 'wx' });
      },
    } as unknown as Session;
    sessions.set(sessionId, session);
    return session;
  };

  const dependencies: StandaloneBoardHostOptions['dependencies'] = {
    standaloneBatchHost: {
      userId: 'default', toolName, authorize: async scope => ({
        scope, input: { kind: 'directory', ref: 'grant' }, batchId: 'drawings',
        listInputs: async () => { scans++; return inputs; },
      }),
    },
    standaloneItemHost: {
      userId: 'default', toolName, isIsolatedTool: fn => fn === execute,
      authorize: async scope => ({
        scope, inputRoot, relativePath: scope.inputRef + '.dwg', inputBytes: scope.inputRef.length,
      }),
    },
  };
  return {
    dependencies, isolatedItemTool: execute, getAgent, getOrCreateAgent, starts, active, nextIssue, inputRoot, scans: () => scans, peak: () => peak,
    omitNextReport: () => { omitReport = true; },
    finish: (i: number) => gates[i - 1]!.resolve(),
    finishAll: () => gates.forEach(gate => gate.resolve()),
  };
}
