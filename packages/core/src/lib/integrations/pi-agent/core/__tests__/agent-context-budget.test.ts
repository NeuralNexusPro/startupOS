// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '@originos/pi-agent-adapter';
import type { AssistantMessage, AssistantMessageEventStream, Model } from '@originos/pi-agent-adapter/ai';
import { streamSimple } from '@originos/pi-agent-adapter/ai';
import { CONTEXT_TOO_LARGE } from '../../context-budget';
import { OriginOSAgent } from '../agent';
import { getToolContext, removeToolContext, setToolContext } from '../../tools/context';

// Use the shipped Pi loop and tool execution, substituting only the network boundary.
vi.unmock('@originos/pi-agent-adapter');

const model: Model<'openai-completions'> = {
  api: 'openai-completions', id: 'test', name: 'test', provider: 'test', baseUrl: 'https://example.test',
  input: ['text'], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000, maxTokens: 128_000,
};
const send = vi.mocked(streamSimple);
const original = 'PRIVATE-RECEIPT-' + 'x'.repeat(240_000);
const call = { type: 'toolCall' as const, name: 'inspect', id: 'call-1', arguments: { value: 'PRIVATE-ARG' } };
const result = vi.fn(async () => ({ content: [{ type: 'text' as const, text: original }], details: {} }));
const tool: AgentTool = {
  name: call.name, label: 'inspect', description: 'get evidence',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  execute: result,
};
function stream(stopReason: AssistantMessage['stopReason'], content: AssistantMessage['content'] = []) {
  const message: AssistantMessage = {
    api: model.api, provider: model.provider, role: 'assistant', model: model.id, stopReason, timestamp: Date.now(),
    content, usage: { input: 109_000, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 109_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    ...(stopReason === 'error' ? { errorMessage: '400 context_length_exceeded PRIVATE-ERROR' } : {}),
  };
  return {
    async *[Symbol.asyncIterator]() {
      if (stopReason === 'error') yield { type: 'error', reason: stopReason, error: message };
      else yield { type: 'done', reason: stopReason, message };
    },
    result: async () => message,
  } as unknown as AssistantMessageEventStream;
}
const success = () => stream('stop', [{ type: 'text', text: 'completed' }]);
const config = { model, systemPrompt: 'fixed policy', sessionId: 'budget-test', tools: [tool], emptyStopRecoveryEnabled: true };

describe('OriginOSAgent provider dispatch with real Pi', () => {
  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    result.mockImplementation(async () => ({ content: [{ type: 'text' as const, text: original }], details: {} }));
    send.mockImplementation(success);
  });

  it('keeps the inner tool loop in its owner session and off the outer receipt stream', async () => {
    const sessionId = 'isolated-worker';
    setToolContext(sessionId, { sessionId, entryId: 'worker', agentType: 'assistant' });
    const agent = new OriginOSAgent({ ...config, sessionId });
    const events: string[] = [];
    agent.subscribe(event => {
      if (event.type === 'tool_execution_start') events.push(event.toolName);
    });
    const run = vi.fn(async () => {
      expect(getToolContext().sessionId).toBe(sessionId);
      return { content: [{ type: 'text' as const, text: 'private step' }], details: {} };
    });
    const controller = new AbortController();
    const inner = { ...tool, name: 'private_step', execute: run };
    const observed: string[] = [];
    let reply = '';
    agent.setTools([{ ...tool, async execute() {
      reply = await agent.runIsolatedToolTask([inner], 'private prompt', controller.signal, event => {
        if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') observed.push(event.toolName);
      });
      return { content: [{ type: 'text', text: 'submitted' }], details: {} };
    } }]);
    try {
      await expect(agent.runIsolatedToolTask([inner], 'early', controller.signal)).rejects.toThrow();
      send.mockReturnValueOnce(stream('toolUse', [call]))
        .mockReturnValueOnce(stream('toolUse', [{ ...call, id: 'nested', name: inner.name }]));
      await agent.prompt('dispatch');
      expect(reply).toBe('completed');
      expect(run).toHaveBeenCalledOnce();
      expect(events).toEqual(['inspect']);
      expect(observed).toEqual(['private_step', 'private_step']);
      expect(agent.getTools().map(entry => entry.name)).toEqual(['inspect']);
      expect(JSON.stringify((await agent.getSessionState()).messages)).not.toContain('private');
      expect(send.mock.calls[1]?.[1].tools?.map(t => t.name)).toEqual(['private_step']);
    } finally {
      agent.destroy();
      removeToolContext(sessionId);
    }
  });

  it.each(['length', 'error'] as const)('shrinks a %s retry after a tool, reuses recall, and resets on the next turn', async reason => {
    const recall = vi.fn(async () => 'remember this');
    const agent = new OriginOSAgent({ ...config, turnContextProvider: recall });
    const events: string[] = [];
    agent.subscribe(event => events.push(event.type));
    send.mockReturnValueOnce(stream('toolUse', [call])).mockReturnValueOnce(stream(reason));
    await agent.prompt('PRIVATE-USER');
    expect(send).toHaveBeenCalledTimes(3);
    expect(result).toHaveBeenCalledTimes(1);
    expect(recall).toHaveBeenCalledTimes(1);
    const before = send.mock.calls[1]![1].messages;
    const retry = send.mock.calls[2]![1].messages;
    expect(JSON.stringify(before)).toContain(original);
    expect(JSON.stringify(retry)).not.toContain(original);
    expect(retry.filter(message => message.role === 'toolResult')).toHaveLength(1);
    expect(JSON.stringify(retry)).toContain('调用 ID call-1');
    expect(agent.getContextBudgetDiagnostic()).toMatchObject({ retryCount: 1, reason: reason === 'length' ? 'empty_length' : 'provider_context_error' });
    expect(agent.getContextBudgetDiagnostic()!.retainedTokens).toBeLessThan(60_000);
    expect(events.filter(name => name === 'agent_end')).toHaveLength(1);
    const logs = JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.error).mock.calls]);
    expect(logs).not.toContain('PRIVATE-');
    expect(logs).toContain('ContextBudget');
    const state = JSON.stringify(await agent.getSessionState());
    expect(state).toContain(original);
    expect(state).not.toContain('[Internal');
    expect(state).not.toContain('[Working Summary]');
    await agent.prompt('next user turn');
    expect(agent.getContextBudgetDiagnostic()?.retryCount).toBe(0);
    expect(JSON.stringify(send.mock.calls.at(-1)![1].messages)).toContain(original);
    expect(JSON.stringify(send.mock.calls.at(-1)![1].messages)).not.toContain('[Internal');
    agent.destroy();
  });

  it('reports only the missing parameter when the real Pi loop stops the chat retry', async () => {
    const write = vi.fn(async () => ({ content: [], details: {} }));
    const agent = new OriginOSAgent({
      ...config, emptyStopRecoveryEnabled: false,
      tools: [tool, {
        name: 'create_item', label: 'create', description: 'create item', execute: write,
        parameters: { type: 'object', properties: { kind: { type: 'string' } }, required: ['kind'] },
      }],
    });
    const events: string[] = [];
    agent.subscribe(event => events.push(event.type));
    send.mockReturnValueOnce(stream('toolUse', [call])).mockReturnValueOnce(stream('length'));
    for (let i = 0; i < 3; i++) {
      send.mockReturnValueOnce(stream('toolUse', [{
        type: 'toolCall', name: 'create_item', id: 'invalid-' + i, arguments: { path: '/PRIVATE-ARG/file' },
      }]));
    }

    await agent.prompt('PRIVATE-USER');

    expect(send).toHaveBeenCalledTimes(5);
    expect(result).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(events.filter(type => type === 'agent_end')).toHaveLength(1);
    expect(JSON.stringify(send.mock.calls[2]![1].messages)).toContain('all required arguments');
    const history = agent['agent']!.state.messages;
    const report = JSON.stringify(history.at(-1));
    expect(report).toContain('create_item');
    expect(report).toContain('缺少必填参数 kind');
    expect(report).toContain('当前会话继续');
    expect(report).not.toMatch(/Supervisor|Worker|看板|PRIVATE-|Received arguments|Internal/);
    expect(JSON.stringify([vi.mocked(console.info).mock.calls, vi.mocked(console.error).mock.calls])).not.toContain('PRIVATE-');
    expect(JSON.stringify(await agent.getSessionState())).toContain(original);

    await agent.prompt('continue');
    expect(send).toHaveBeenCalledTimes(6);
    expect(events.filter(type => type === 'agent_end')).toHaveLength(2);
    expect(JSON.stringify(agent['agent']!.state.messages.at(-1))).toContain('completed');
    agent.destroy();
  });

  it('prevents execution if a retry asks for an already successful operation under a new call ID', async () => {
    const agent = new OriginOSAgent(config);
    send.mockReturnValueOnce(stream('toolUse', [call]))
      .mockReturnValueOnce(stream('length'))
      .mockReturnValueOnce(stream('toolUse', [{ ...call, id: 'again' }]));
    await agent.prompt('task');
    expect(result).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(send.mock.calls[3]![1].messages)).toContain('已成功执行相同操作');
    send.mockReturnValueOnce(stream('toolUse', [{ ...call, id: 'next-turn' }]));
    await agent.prompt('repeat now');
    expect(result).toHaveBeenCalledTimes(2);
    agent.destroy();
  });

  it('uses the current model, projects before a tool continuation, and never writes a summary in 30 turns', async () => {
    const agent = new OriginOSAgent(config);
    agent.setModel({ ...model, contextWindow: 64_000, maxTokens: 8_192 });
    send.mockReturnValueOnce(stream('toolUse', [call]));
    for (let i = 0; i < 30; i++) await agent.prompt('turn ' + i);
    expect(send).toHaveBeenCalledTimes(31);
    expect(JSON.stringify(send.mock.calls[1]![1].messages)).toContain('调用 ID call-1');
    for (const [, context] of send.mock.calls.slice(1)) {
      const text = JSON.stringify(context.messages);
      expect(text).not.toContain(original);
      expect(text.match(/\[Working Summary\]/gu)).toHaveLength(1);
    }
    const history = agent['agent']!.state.messages;
    expect(history).toHaveLength(62);
    expect(JSON.stringify(history)).toContain(original);
    expect(JSON.stringify(history)).not.toContain('[Working Summary]');
    expect(agent.getContextBudgetDiagnostic()?.budget.triggerTokens).toBe(48_000);
    agent.destroy();
  });

  it('stops on the second explicit window error and surfaces a recoverable explanation', async () => {
    const agent = new OriginOSAgent(config);
    send.mockImplementation(() => stream('error'));
    await expect(agent.prompt('task')).rejects.toThrow(CONTEXT_TOO_LARGE);
    expect(send).toHaveBeenCalledTimes(2);
    expect(agent.getContextBudgetDiagnostic()?.retryCount).toBe(1);
    agent.destroy();
  });

  it('blocks a physically impossible request locally and keeps the original user input', async () => {
    const agent = new OriginOSAgent({ ...config, model: { ...model, contextWindow: 4_096, maxTokens: 3_000 } });
    const input = 'task '.repeat(2_000);
    await expect(agent.prompt(input)).rejects.toThrow(CONTEXT_TOO_LARGE);
    expect(send).not.toHaveBeenCalled();
    expect(agent.getContextBudgetDiagnostic()?.blocked).toBe(true);
    expect(JSON.stringify(await agent.getSessionState())).toContain(input);
    agent.destroy();
  });
});
