import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';

interface ToolExecutionEnd {
  toolCallId?: string;
  toolName: string;
  result?: unknown;
  isError?: boolean;
}

function isPersistentExecution(execution: ToolExecution): boolean {
  return execution.name === 'ask_user_question';
}

/** Keep all running calls internally so overlapping tools can fall back correctly. */
export function beginVisibleToolExecution(
  executions: readonly ToolExecution[],
  started: ToolExecution,
): ToolExecution[] {
  return [...executions.filter(execution => execution.id !== started.id), started];
}

/** Expose interactive questions plus only the most recently started ordinary tool. */
export function selectVisibleToolExecutions(
  executions: readonly ToolExecution[],
): ToolExecution[] {
  const persistent = executions.filter(isPersistentExecution);
  const current = [...executions].reverse().find(execution =>
    !isPersistentExecution(execution) && execution.status === 'running');
  return current ? [...persistent, current] : persistent;
}

/** Ordinary tool completion clears the transient row; interactive questions remain answerable. */
export function finishVisibleToolExecution(
  executions: readonly ToolExecution[],
  ended: ToolExecutionEnd,
): ToolExecution[] {
  const running = ended.toolCallId
    ? executions.find(execution => execution.id === ended.toolCallId)
    : [...executions].reverse().find(
      execution => execution.name === ended.toolName && execution.status === 'running',
    );
  if (!running) return [...executions];
  if (running.name !== 'ask_user_question') {
    return executions.filter(execution => execution.id !== running.id);
  }
  return executions.map(execution => execution.id === running.id
    ? {
        ...execution,
        status: ended.isError ? 'error' as const : 'completed' as const,
        result: ended.result,
      }
    : execution);
}

/** Turn termination removes stale activity while preserving deliberate interactive UI. */
export function clearActiveToolExecution(executions: readonly ToolExecution[]): ToolExecution[] {
  return executions.filter(isPersistentExecution);
}
