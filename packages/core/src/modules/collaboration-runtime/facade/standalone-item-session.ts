import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent } from '@originos/pi-agent-adapter';

import type { ItemAgentSession } from '../../../lib/features/services/launcher';
import { getDataRoot } from '../../../lib/paths';
import { isManagedItemTool, managedItemPath, managedItemResult, missingManagedDelivery } from './standalone-item-managed';
import { type ItemQuestions, nativeQuestion, type StandaloneItemQuestion } from './standalone-item-questions';
import { standaloneItemScope, type StandaloneItemAttempt, type StandaloneItemReceipt } from './standalone-item-receipt';
import { toolId } from './standalone-item-schema';
import {
  assertSessionReader, captureSessionFiles, type StandaloneItemSessionCall,
  type StandaloneItemSessionHost, type StandaloneItemSessionReader,
} from './standalone-item-session-result';
import { prepareSessionInputs } from './standalone-item-tool';
import type { StandaloneItemIssue, StandaloneRunLedger, StandaloneWorkItemState } from './standalone-work-item-plan';

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项会话归属、执行权或调用记录不一致');
}

type ReaderRequest = Parameters<StandaloneItemSessionReader>[0];
interface Runtime {
  session: ItemAgentSession;
  root: string;
  active: boolean;
  managed?: {
    request: ReaderRequest;
    output: string;
    assertCurrent(): Promise<void>;
    recheck?(receipt: StandaloneItemReceipt): Promise<void>;
  };
}
// A replacement host in this process may be the one that eventually verifies exit. Do not discard
// an unresolved workspace on a lease timeout, an aborted wait, or an unacknowledged ledger write.
const retained = new Map<string, Runtime>();

/** Only the original, live host callback receives this capability. A replayed or reconstructed
 * request (even one carrying valid file metadata from a sibling) never proves tool execution. */
export const readManagedItemSessionResult: StandaloneItemSessionReader = async request => {
  const runtime = retained.get(request.attempt.sessionId);
  if (!runtime?.active || runtime.managed?.request !== request) return null;
  const managed = runtime.managed;
  const verified = await managedItemResult(request, managed.output, async () => {
    check(runtime.managed?.request === request);
    await managed.assertCurrent();
  });
  if (!verified) return null;
  managed.recheck = verified.recheck;
  return verified.result;
};

export function sessionInFlight(sessionId: string) {
  return retained.get(sessionId)?.active === true;
}

export async function releaseItemSessions(root: string, ledger: StandaloneRunLedger) {
  if (!retained.size || path.resolve(root) !== path.resolve(getDataRoot())) return;
  for (const parent of ledger.workItems) {
    for (const row of parent.batch?.items ?? []) {
      for (const entry of row.workerAttempts ?? []) {
        if (entry.executionMode !== 'agent-session-v1' || !(entry.submission || entry.issue?.stopped
          || row.status === 'canceled' && entry === row.workerAttempts?.at(-1))) continue;
        const runtime = retained.get(entry.expectedSessionId);
        if (!runtime || runtime.root !== root || runtime.active || runtime.session.agent.isBusy()) continue;
        await runtime.session.close();
        retained.delete(entry.expectedSessionId);
      }
    }
  }
}

function captureCalls(session: ItemAgentSession, artifactPath?: string) {
  const tools = new Set(session.agent.getTools().map(tool => tool.name));
  const output = managedItemPath(artifactPath);
  // Don't prescribe a placeholder file to an Agent that may use a native exporter.
  const promptOutput = [...tools].every(isManagedItemTool) ? output : undefined;
  const started = new Map<string, string>();
  const completed = new Map<string, StandaloneItemSessionCall>();
  let pending: StandaloneItemQuestion | undefined;
  let invalid = false;
  let accepting = false;
  let stopped = false;
  let interrupted = false;
  let requestedInput = false;
  let truncated = false;
  const observe = (event: AgentEvent) => {
    if (accepting && event.type === 'message_end' && event.message.role === 'assistant'
      && event.message.stopReason === 'length') truncated = true;
    if (event.type === 'agent_end') {
      if (!accepting) invalid = true;
      const last = event.messages?.at(-1);
      stopped = last?.role === 'assistant' && last.stopReason === 'stop';
      // Pi emits a synthetic stop after exhausting recovery. Never infer this from assistant prose.
      interrupted = last?.role === 'assistant' && (last.stopReason === 'length'
        || 'completionFailure' in last && last.completionFailure === true);
      accepting = false;
      return;
    }
    if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return;
    try {
      const { toolCallId: callId, toolName } = event;
      check(accepting && tools.has(toolName) && toolId.safeParse(callId).success && toolId.safeParse(toolName).success);
      if (event.type === 'tool_execution_start') {
        check(!started.has(callId));
        started.set(callId, toolName);
        return;
      }
      check(started.get(callId) === toolName && !completed.has(callId));
      const details: unknown = structuredClone(event.result?.details);
      // A tool can end the Pi turn and explicitly require a new user request.
      // This permits a question only, never an exit claim or an automatic retry.
      if (event.result?.terminate === true && details && typeof details === 'object' && 'execution_control' in details) {
        const control = details.execution_control;
        if (control && typeof control === 'object' && 'requires_new_request' in control
          && control.requires_new_request === true) requestedInput = true;
      }
      if (isManagedItemTool(toolName) && details && typeof details === 'object') Object.freeze(details);
      const isError = event.isError !== false;
      completed.set(callId, Object.freeze({ toolName, callId, details, isError }));
      if (!isError && toolName === 'ask_user_question') {
        check(!pending);
        pending = nativeQuestion(details, callId);
      }
    } catch { invalid = true; }
  };
  return {
    unsubscribe: session.agent.subscribe(observe),
    promptOutput,
    get managedOutput() {
      if (!stopped) return;
      // All turns count, including failed calls before a question. Without a call we can
      // only attest a session whose entire installed toolset is controlled locally.
      if (!started.size) return promptOutput;
      return [...started.values()].every(isManagedItemTool) ? output : undefined;
    },
    get drained() { return !invalid && !accepting && started.size === completed.size; },
    get accepting() { return accepting; },
    startTurn() {
      check(!invalid && !accepting);
      stopped = requestedInput = interrupted = truncated = false;
      accepting = true;
    },
    interruption(): StandaloneItemQuestion | undefined {
      if (!interrupted && !requestedInput) return;
      const reason = truncated ? '模型输出达到长度上限' : '模型未能完成本轮回复';
      return {
        type: 'ask_user_question', questionId: 'continue-' + randomUUID(), multiSelect: false,
        question: requestedInput
          ? '工具已暂停，尚未交付。请核对上一步结果，补充说明或继续当前会话。'
          : reason + '，自动重试后仍未交付。可以继续原会话，或在下方补充说明。',
        options: [{ label: '继续执行', description: '保留已完成的步骤，接着处理本项。' }],
      };
    },
    finishTurn() {
      check(this.drained && !session.agent.isBusy());
      const question = pending;
      pending = undefined;
      return question;
    },
    calls: () => Object.freeze([...completed.values()]),
  };
}

export interface ItemSessionTask {
  readonly questions: ItemQuestions;
  notifyInterruption(question: StandaloneItemQuestion): Promise<void>;
  readonly displayName: string;
  readonly artifactPath?: string;
  readonly text: string;
  readonly signal: AbortSignal;
  readonly shutdown: AbortSignal;
}

export async function runItemSession(request: {
  root: string;
  attempt: StandaloneItemAttempt;
  item: Pick<StandaloneWorkItemState, 'agentType'>;
  confirmSession(sessionId: string): Promise<void>;
  assertCurrent(): Promise<void>;
}, host: StandaloneItemSessionHost, task: ItemSessionTask, inspectIssue: () => Promise<StandaloneItemIssue | undefined>) {
  const { attempt, item, root } = request;
  const { signal, questions } = task;
  const { sessionId, assignedAgentId: agentId, userId } = attempt;
  const { openItemAgentSession } = await import('../../../lib/features/services/launcher');
  const { agentManager } = await import('../../../lib/features/agent/server');
  let inputs: Awaited<ReturnType<typeof prepareSessionInputs>> | undefined;
  const assertCurrent = async () => {
    signal.throwIfAborted();
    assertSessionReader(host);
    check(path.resolve(root) === path.resolve(getDataRoot()));
    await inputs?.recheck();
    await request.assertCurrent();
    signal.throwIfAborted();
  };
  task.shutdown.throwIfAborted();
  assertSessionReader(host);
  check(path.resolve(root) === path.resolve(getDataRoot()) && !retained.has(sessionId));
  let events: ReturnType<typeof captureCalls> | undefined;
  let dispatched = false;
  const session = await openItemAgentSession({
    sessionId, runId: attempt.runId, agentId, agentType: item.agentType, userId, confirmSession: request.confirmSession,
    async assertCurrent() {
      await assertCurrent();
      // The launcher checks before staging, before each tool and again when the turn drains.
      if (!events || events.accepting) task.shutdown.throwIfAborted();
    },
  });
  const checkIdleSession = async () => {
    // Keep both the source grants and every staged copy pinned while the native reader runs.
    await session.assertCurrent();
    check(events?.drained && agentManager.getAgent(sessionId) === session.agent && !session.agent.isBusy());
  };
  const runtime: Runtime = { root, session, active: true };
  retained.set(sessionId, runtime);
  try {
    check(session.sessionId === sessionId);
    const source = standaloneItemScope(attempt, 'session-input');
    try {
      inputs = await prepareSessionInputs(host, source, task.displayName, signal);
    } catch {
      // No dispatch, no native tool. This is the only input failure we can classify locally.
      task.shutdown.throwIfAborted();
      await request.assertCurrent();
      return { status: 'failed', stopped: true, reason: '本项输入已变更或未获授权' } as const;
    }
    await assertCurrent();
    events = captureCalls(session, task.artifactPath);
    try {
      task.shutdown.throwIfAborted();
      events.startTurn();
      dispatched = true;
      const prompt = events.promptOutput
        ? `${task.text}\n请将本项的最终交付文件保存到当前工作区的 ${events.promptOutput}。草稿和中间文件请另存。`
        : task.text;
      await session.dispatch(prompt, inputs.attachments);
      for (;;) {
        const question = events.finishTurn();
        await checkIdleSession();
        let next = question;
        if (!next) {
          const result: ReaderRequest = {
            attempt, input: inputs.input, calls: events.calls(), signal,
            agentBaseDir: session.agentBaseDir, dataRoot: session.dataRoot,
          };
          const output = events.managedOutput;
          if (output) {
            runtime.managed = { request: result, output, assertCurrent: checkIdleSession };
          }
          const receipt = await captureSessionFiles(root, host, result, checkIdleSession);
          if (receipt) await runtime.managed?.recheck?.(receipt);
          runtime.managed = undefined;
          signal.throwIfAborted();
          // An already verified delivery wins even if the final explanation was cut off.
          if (receipt) return receipt;
          next = events.interruption();
          if (!next) {
            const issue = await inspectIssue();
            if (issue) return issue;
            if (!output) return null;
            await checkIdleSession();
            if (!await missingManagedDelivery(result, output)) return null;
            // dispatch has drained the bound tools. Recheck ownership, grants and cancellation
            // after the reader and host inspection, before attesting a local exit.
            await checkIdleSession();
            return { status: 'failed', stopped: true, reason: '会话已结束，未生成有效的交付文件' } as const;
          }
          await checkIdleSession();
          task.shutdown.throwIfAborted();
          await task.notifyInterruption(next);
        }
        const answer = await questions.wait(attempt, next, checkIdleSession, task.shutdown);
        await checkIdleSession();
        task.shutdown.throwIfAborted();
        events.startTurn();
        await session.dispatch(question ? answer : '请从上次中断处继续本项，保留已完成的步骤，避免重复操作。\n' + answer);
      }
    } finally { events.unsubscribe(); }
  } finally {
    events = undefined;
    runtime.managed = undefined;
    runtime.active = false;
    await inputs?.close();
    if (!dispatched) {
      await session.close();
      retained.delete(sessionId);
    }
  }
}
