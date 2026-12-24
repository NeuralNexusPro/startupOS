import { Type } from '@sinclair/typebox';
import type { AgentEvent, AgentToolResult } from '@originos/pi-agent-adapter';

import type { OriginOSAgent } from '../../../integrations/pi-agent/core/agent';
import { hasToolFailureStatus } from '../../../integrations/pi-agent/core/tool-event-status';

interface ToolInvocation<T> {
  readonly parameters: object;
  /** Parse only the private, successful tool result, never model content or history. */
  accept(details: unknown): T;
}

interface ToolReceiptOptions<T> {
  readonly toolName: string;
  readonly prompt: string;
  observe(event: AgentEvent): void;
  prepare(toolCallId: string, signal: AbortSignal): Promise<ToolInvocation<T>>;
}

/**
 * One invocation on a dedicated Worker session. The model can trigger the
 * selected tool, but only the host supplies its arguments. Neither its raw result nor
 * its progress callbacks can enqueue a second action in the public workbench.
 */
export async function captureAgentToolReceipt<T>(
  agent: Pick<OriginOSAgent, 'getTools' | 'setTools' | 'subscribe' | 'prompt' | 'isBusy'>,
  options: ToolReceiptOptions<T>,
): Promise<T> {
  const original = [...agent.getTools()];
  const selected = original.filter(tool => tool.name === options.toolName);
  const tool = selected[0];
  if (!tool || selected.length !== 1 || agent.isBusy()) throw new Error('Worker 回执工具不可用');

  const lease = new AbortController();
  let started: string | undefined;
  let invoked = false;
  let completed = false;
  let invalid = false;
  let failure: Error | undefined;
  let captured: { receipt: T; result: AgentToolResult<unknown> } | undefined;
  const unsubscribe = agent.subscribe(event => {
    if (event.type === 'tool_execution_start') {
      if (started || event.toolName !== tool.name || !event.toolCallId) invalid = true;
      started = event.toolCallId;
    }
    if (event.type === 'tool_execution_end') {
      if (completed || !captured || event.isError !== false || event.toolName !== tool.name
        || event.toolCallId !== started || event.result !== captured.result) invalid = true;
      completed = true;
    }
    options.observe(event);
  });

  try {
    agent.setTools([{
      name: tool.name, label: tool.label, description: '提交本轮工具回执，无需参数。',
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(toolCallId: string, _args: unknown, signal?: AbortSignal) {
        if (invalid || invoked || !started || started !== toolCallId || lease.signal.aborted) {
          invalid = true;
          throw new Error('Worker 工具操作重复或不匹配');
        }
        invoked = true;
        const active = signal ? AbortSignal.any([signal, lease.signal]) : lease.signal;
        try {
          active.throwIfAborted();
          const invocation = await options.prepare(toolCallId, active);
          active.throwIfAborted();
          let result: AgentToolResult<unknown>;
          try { result = await tool.execute(toolCallId, invocation.parameters, active); }
          catch { throw new Error('Worker 回执工具执行失败'); }
          active.throwIfAborted();
          if (!result || hasToolFailureStatus(result)) throw new Error('Worker 回执工具执行失败');
          const receipt = invocation.accept(result.details);
          captured = {
            receipt,
            result: { content: [{ type: 'text', text: '已提交工具回执' }], details: {}, terminate: true },
          };
          return captured.result;
        } catch (error) {
          failure = error instanceof Error ? error : new Error('Worker 工具回执无效');
          throw failure;
        }
      },
    }]);
    await agent.prompt(options.prompt, undefined, { completionPolicy: 'task_runtime' });
    if (failure) throw failure;
    if (invalid || !completed || !captured) throw new Error('缺少唯一有效的 Worker 工具回执');
    return captured.receipt;
  } finally {
    lease.abort();
    unsubscribe();
    agent.setTools(original);
  }
}
