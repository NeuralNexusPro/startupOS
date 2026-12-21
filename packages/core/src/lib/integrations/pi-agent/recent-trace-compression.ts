import type { AgentMessage } from '@originos/pi-agent-adapter';
import { groupHistory, isHumanRequest, projectContext } from './context-budget';

export interface CompressionOptions {
  maxHistory?: number;
  keepRecent?: number;
  preserveTraceCount?: number;
  maxActiveTraceCharacters?: number;
}

export interface CompressionResult {
  messages: AgentMessage[];
  compressed: boolean;
  preservedTraceCount: number;
}

/**
 * Compatibility for callers that explicitly request a history slice. Live Pi
 * requests use projectContext directly with the running model and its tools.
 */
export function compressRecentTrace(
  messages: AgentMessage[],
  options: CompressionOptions = {},
): CompressionResult {
  const slice = messages.length > (options.maxHistory ?? Infinity)
    || options.maxActiveTraceCharacters !== undefined;
  const preserve = options.preserveTraceCount ?? 6;
  let selected = messages;
  if (slice) {
    const groups = groupHistory(messages);
    const current = groups.map(group => isHumanRequest(group[0]!)).lastIndexOf(true);
    let remaining = options.maxActiveTraceCharacters ?? 240_000;
    let recent = options.keepRecent ?? 10;
    let traces = preserve;
    const kept = new Set<AgentMessage[]>();
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index]!;
      const trace = group[0]?.role === 'assistant';
      if (recent > 0 || (trace && traces > 0) || index === current) kept.add(group);
      if (current >= 0 && index > current && remaining > 0) {
        remaining -= JSON.stringify(group, (key, value: unknown) => key === 'data' ? undefined : value).length;
        if (remaining >= 0) kept.add(group);
      }
      recent -= group.length;
      if (trace) traces -= group.length;
    }
    selected = groups.filter(group => kept.has(group)).flat();
  }
  const projection = projectContext({ messages: selected, model: {} });
  const compressed = slice || projection.diagnostic.reason !== 'within_budget';
  const traces = projection.messages.filter(message => message.role !== 'user').length;
  return {
    messages: projection.messages,
    compressed,
    preservedTraceCount: compressed ? Math.min(traces, preserve) : 0,
  };
}
