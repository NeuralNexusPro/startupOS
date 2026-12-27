import { Type } from '@sinclair/typebox';
import type { AgentEvent, AgentTool, AgentToolResult } from '@originos/pi-agent-adapter';
import type { AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { vi } from 'vitest';
import type { StandaloneBatchToolParameters } from '../standalone-batch-manifest';

export const toolName = 'prepare_drawings';
export const toolCallId = 'call-3';

export function toolDetails(parameters: StandaloneBatchToolParameters) {
  const { source, inputs, batchId } = parameters;
  return {
    source,
    manifest: {
      batchId, schemaVersion: 1,
      entries: inputs.slice(0, -2).reverse().map(({ inputRef, digest, sourceKey, displayName }) =>
        ({ digest, displayName, inputRef, sourceKey })),
      exclusions: inputs.slice(-2).map(({ displayName, sourceKey }, i) =>
        ({ displayName, sourceKey, reason: i ? '重复图纸' : '格式不支持' })),
    },
  };
}

// Use the installed Pi loop and session history. Only the model stream and private tools are synthetic.
export async function installAgent(
  sessionId: string, mode: 'normal' | 'text' | 'failed' | 'double' = 'normal',
  toolCall = { name: toolName, arguments: {} },
) {
  const { Agent } = await vi.importActual<typeof import('@originos/pi-agent-adapter')>('@originos/pi-agent-adapter');
  const execute = vi.fn(async (_call: string, params: unknown): Promise<AgentToolResult<unknown>> => ({
    content: [{ type: 'text', text: 'PRIVATE_CONTENT' }], details: toolDetails(params as StandaloneBatchToolParameters),
  }));
  const dispatch = vi.fn();
  const tool = { name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute };
  const tools = [tool, { ...tool, name: 'dispatch_frontend', execute: dispatch }];
  const seen: string[][] = [];
  const pi = new Agent({
    sessionId, initialState: { tools },
    streamFn: (_model, context) => {
      seen.push(context.tools?.map(t => t.name) ?? []);
      const call = { type: 'toolCall', id: toolCallId, ...toolCall };
      const textOnly = mode === 'text' || seen.length > 1;
      const response = {
        role: 'assistant', stopReason: textOnly ? 'stop' : 'toolUse',
        content: textOnly ? [{ type: 'text', text: '{"source":"forged","manifest":{"entries":[{}]}}' }]
          : mode === 'double' ? [call, { ...call, id: 'call-4' }] : [call],
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done' }; }, result: async () => response } as unknown as AssistantMessageEventStream;
    },
    ...(mode === 'failed' ? { afterToolCall: async () => ({ isError: true }) } : {}),
  });
  const unsubscribe = vi.fn();
  const session = {
    getSessionState: async () => ({ sessionId, messages: pi.state.messages }),
    isBusy: () => pi.state.isStreaming,
    getTools: () => pi.state.tools, setTools: (next: AgentTool[]) => { pi.state.tools = next; },
    subscribe: (listener: (event: AgentEvent) => void) => {
      const stop = pi.subscribe(listener);
      return () => { unsubscribe(); stop(); };
    },
    prompt: vi.fn((prompt: string) => pi.prompt(prompt)),
  };
  const { agentManager } = await import('../../../../lib/features/agent/server');
  const agent = session as unknown as NonNullable<ReturnType<typeof agentManager.getAgent>>;
  vi.spyOn(agentManager, 'getOrCreateAgent').mockResolvedValue(agent);
  vi.spyOn(agentManager, 'getAgent').mockReturnValue(agent);
  return { execute, dispatch, seen, session, unsubscribe, tools, pi };
}
