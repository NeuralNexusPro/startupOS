import path from 'node:path';
import type { AgentEvent } from '@originos/pi-agent-adapter';

import type { ItemAgentSession } from '../../../lib/features/services/launcher';
import { getDataRoot } from '../../../lib/paths';
import { type ItemQuestions, nativeQuestion, type StandaloneItemQuestion } from './standalone-item-questions';
import { standaloneItemScope, type StandaloneItemAttempt } from './standalone-item-receipt';
import { toolId } from './standalone-item-schema';
import { assertSessionReader, captureSessionFiles, type StandaloneItemSessionCall, type StandaloneItemSessionHost }
  from './standalone-item-session-result';
import { prepareSessionInputs } from './standalone-item-tool';
import type { StandaloneRunLedger, StandaloneWorkItemState } from './standalone-work-item-plan';

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项会话归属、执行权或调用记录不一致');
}

// A replacement host in this process may be the one that eventually verifies exit. Do not discard
// an unresolved workspace on a lease timeout, an aborted wait, or an unacknowledged ledger write.
const retained = new Map<string, { session: ItemAgentSession; root: string; active: boolean }>();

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

function captureCalls(session: ItemAgentSession) {
  const tools = new Set(session.agent.getTools().map(tool => tool.name));
  const started = new Map<string, string>();
  const completed = new Map<string, StandaloneItemSessionCall>();
  let pending: StandaloneItemQuestion | undefined;
  let invalid = false;
  let accepting = false;
  const observe = (event: AgentEvent) => {
    if (event.type === 'agent_end') {
      if (!accepting) invalid = true;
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
    get accepting() { return accepting; },
    startTurn() {
      check(!invalid && !accepting);
      accepting = true;
    },
    finishTurn() {
      check(!invalid && !accepting && started.size === completed.size && !session.agent.isBusy());
      const question = pending;
      pending = undefined;
      return question;
    },
    calls: () => Object.freeze([...completed.values()]),
  };
}

export interface ItemSessionTask {
  readonly questions: ItemQuestions;
  readonly displayName: string;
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
}, host: StandaloneItemSessionHost, task: ItemSessionTask) {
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
    sessionId, agentId, agentType: item.agentType, userId, confirmSession: request.confirmSession,
    async assertCurrent() {
      await assertCurrent();
      // The launcher checks before staging, before each tool and again when the turn drains.
      if (!events || events.accepting) task.shutdown.throwIfAborted();
    },
  });
  const checkIdleSession = async () => {
    await assertCurrent();
    check(agentManager.getAgent(sessionId) === session.agent && !session.agent.isBusy());
  };
  const runtime = { root, session, active: true };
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
    events = captureCalls(session);
    try {
      task.shutdown.throwIfAborted();
      events.startTurn();
      dispatched = true;
      await session.dispatch(task.text, inputs.attachments);
      for (;;) {
        const question = events.finishTurn();
        await checkIdleSession();
        if (!question) break;
        const answer = await questions.wait(attempt, question, checkIdleSession, task.shutdown);
        await checkIdleSession();
        task.shutdown.throwIfAborted();
        events.startTurn();
        await session.dispatch(answer);
      }
    } finally { events.unsubscribe(); }
    return await captureSessionFiles(root, host, {
      attempt, input: inputs.input, calls: events.calls(), signal,
      agentBaseDir: session.agentBaseDir, dataRoot: session.dataRoot,
    }, checkIdleSession);
  } finally {
    events = undefined;
    runtime.active = false;
    await inputs?.close();
    if (!dispatched) {
      await session.close();
      retained.delete(sessionId);
    }
  }
}
