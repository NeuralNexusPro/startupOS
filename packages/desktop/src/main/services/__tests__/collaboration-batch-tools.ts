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
  const active = new Set<number>();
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
    const i = Number(params.source.inputRef);
    starts.push(i);
    active.add(i);
    peak = Math.max(peak, active.size);
    await gates[i - 1]!.promise;
    if (i === lost) throw new Error('Lost tool response ' + inputRoot);
    const output = await params.writeOutput('model.glb', params.readInput());
    active.delete(i);
    return { content, details: { source, input: params.input, outputs: [output] } };
  };

  type Session = NonNullable<ReturnType<typeof agentManager.getAgent>>;
  const sessions = new Map<string, Session>();
  const getAgent = (id: string) => sessions.get(id) ?? null;
  const getOrCreateAgent = async (sessionId: string) => {
    let first = true;
    const pi = new Agent({
      sessionId,
      initialState: { tools: [{ name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute }] },
      streamFn: () => {
        const call = { type: 'toolCall', id: 'call-1', name: toolName, arguments: {} };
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
      prompt: (prompt: string) => pi.prompt(prompt),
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
    dependencies, getAgent, getOrCreateAgent, starts, active, scans: () => scans, peak: () => peak,
    finish: (i: number) => gates[i - 1]!.resolve(),
    finishAll: () => gates.forEach(gate => gate.resolve()),
  };
}
