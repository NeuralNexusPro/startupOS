import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import { readAgentCollaborationRunBinding } from '../../../lib/features/agent-collaboration';
import { readWorkerHistory } from '../../../lib/features/agent/history';
import { getDataRoot } from '../../../lib/paths';
import type { CollaborationExecutionStore } from './contract-execution';
import { CollaborationMutationConflictError } from './contract-execution-shared';
import { verifyCapturedStandaloneItemResult, type StandaloneItemWorkerResult } from './standalone-agent-worker';
import { sessionInFlight } from './standalone-item-session';
import type { StandaloneItemAttempt, StandaloneItemClaim } from './standalone-item-receipt';
import {
  initialExpiry, type InspectStandaloneItemRecovery, type StandaloneItemRecoveryTicket,
} from './standalone-item-recovery';
import type { StandaloneBatchItemAttempt, StandaloneRunLedger } from './standalone-work-item-plan';

type Target = Pick<StandaloneItemClaim, 'definitionId' | 'runId'>;
type SessionOwner = Pick<StandaloneItemAttempt, 'sessionId' | 'userId' | 'assignedAgentId'>;
type RecoveryReport = Awaited<ReturnType<InspectStandaloneItemRecovery>>;

/** Host-private journal entry. Only persist in trusted storage, never in the public Worker history. */
export type StandaloneItemCompletionProof = Extract<RecoveryReport, { state: 'completed' }>;
export interface StandaloneItemSupervision {
  /** Persist the captured, checked result before first submission, keyed by the original claim generation. */
  readonly recordItemCompletion?: (proof: StandaloneItemCompletionProof) => Promise<void>;
  /** Idempotently stop only this dispatch. Acknowledging the request is never proof of exit. */
  readonly requestItemStop?: (ticket: StandaloneItemRecoveryTicket) => Promise<void>;
}

// Keep the final synchronous Agent/tool invocation gate live across awaits in Pi. The durable stop
// remains authoritative for other processes, future reservations and every write.
const dispatches = new Map<string, Set<AbortController>>();
function key(root: string, target: Target) {
  return JSON.stringify([path.resolve(root), target.definitionId, target.runId]);
}

export function watchDispatch(root: string, target: Target, shutdown?: AbortSignal) {
  const id = key(root, target);
  const group = dispatches.get(id) ?? new Set<AbortController>();
  const controller = new AbortController();
  group.add(controller);
  dispatches.set(id, group);
  return {
    signal: shutdown ? AbortSignal.any([shutdown, controller.signal]) : controller.signal,
    // A durable cancellation fences late results. Process shutdown only gates new work.
    cancellation: controller.signal,
    dispose() {
      group.delete(controller);
      if (!group.size) dispatches.delete(id);
    },
  };
}

/** Only after a verified, durable batch-stop. Does not certify that any Worker stopped. */
export function fenceDispatches(root: string, ledger: StandaloneRunLedger): void {
  if (!ledger.stopRequestedAt) return;
  const group = dispatches.get(key(root, { definitionId: ledger.scope.definitionId, runId: ledger.runId }));
  if (group) for (const controller of group) controller.abort();
}

export function superviseLease(
  store: CollaborationExecutionStore, claim: StandaloneItemClaim, entry: StandaloneBatchItemAttempt,
  signal: AbortSignal, clock: () => Date, onError?: (error: unknown) => void,
) {
  const margin = Math.floor((Date.parse(initialExpiry(entry)) - Date.parse(entry.claimedAt)) / 2);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let pending: Promise<void> | undefined;
  function stop() {
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  function schedule(expiresAt: string) {
    if (finished || signal.aborted) return;
    const remaining = Date.parse(expiresAt) - clock().getTime();
    if (remaining <= 0) return;
    // Schedule from the last *published* deadline. Slow writes must not consume the next safety margin.
    timer = setTimeout(() => {
      pending = renew().catch(error => {
        if (!finished && !signal.aborted) onError?.(error);
      });
    }, Math.max(1, Math.min(remaining - margin, 2 ** 31 - 1)));
    timer.unref?.();
  }
  async function renew() {
    if (finished || signal.aborted) return;
    const request = { claim, operationId: `renew-${randomUUID()}` };
    let ledger: StandaloneRunLedger;
    try { ledger = await store.renewStandaloneItemLease(request); }
    catch (error) {
      if (!(error instanceof CollaborationMutationConflictError) || finished || signal.aborted) throw error;
      ledger = await store.renewStandaloneItemLease(request);
    }
    const current = ledger.workItems.find(item => item.id === claim.workItemId)?.batch?.items
      .find(row => row.itemId === claim.itemId)?.workerAttempts?.at(-1);
    if (current?.claimOperationId === claim.claimOperationId) schedule(current.leaseExpiresAt);
  }
  signal.addEventListener('abort', stop, { once: true });
  schedule(entry.leaseExpiresAt);
  return () => { stop(); return pending; };
}

function completionDigest(ownerId: string, attempt: StandaloneItemAttempt, callId: string, evidenceHash: string) {
  return createHash('sha256').update(JSON.stringify([ownerId, attempt, callId, evidenceHash])).digest('hex');
}

export function completionProof(
  attempt: StandaloneItemAttempt, ownerId: string, result: StandaloneItemWorkerResult,
): StandaloneItemCompletionProof {
  const receipt = verifyCapturedStandaloneItemResult(result, attempt);
  const evidenceHash = createHash('sha256').update(result.evidenceText).digest('hex');
  const proofDigest = completionDigest(ownerId, attempt, receipt.source.toolCallId, evidenceHash);
  return Object.freeze({ state: 'completed', ownerId, attempt, receipt, evidenceHash, proofDigest });
}

async function originalHistory(root: string, attempt: StandaloneItemAttempt) {
  if (path.resolve(root) !== path.resolve(getDataRoot())) return null;
  const { sessionId, assignedAgentId, userId, definitionId, runId, workItemId } = attempt;
  const binding = await readAgentCollaborationRunBinding(definitionId, runId, root);
  const step = binding?.plan.levels.flat().find(item => `${runId}:${item.deliveryId}` === workItemId);
  if (step?.execution?.mode !== 'forEach' || step.agentId !== assignedAgentId) return null;
  try {
    const history = await readWorkerHistory({ sessionId, agentId: assignedAgentId, agentType: step.agentType, userId }, false);
    return path.resolve(root) === path.resolve(getDataRoot()) && history?.sessionId === sessionId && !history.truncated
      ? history : null;
  } catch (error) {
    // Absence can corroborate a positive dispatch journal proof, never substitute for it.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && path.resolve(root) === path.resolve(getDataRoot())) {
      return 'absent' as const;
    }
    return null;
  }
}

async function localSession({ sessionId, assignedAgentId, userId }: SessionOwner) {
  const { agentManager } = await import('../../../lib/features/agent/server');
  const session = agentManager.getStats().sessions.find(value => value.sessionId === sessionId);
  if (!session) return;
  const agent = agentManager.getAgent(sessionId);
  const state = await agent?.getSessionState();
  if (!agent || state?.sessionId !== sessionId || (state.projectContext?.userId ?? 'default') !== userId
    || session.projectId !== assignedAgentId || agentManager.getAgent(sessionId) !== agent) {
    throw new Error('原始执行会话归属已变更');
  }
  return agent;
}

/** A dispatcher or a parallel once Worker has no item ticket. Only abort a verified live local session. */
export async function stopBoardWorkers(root: string, ledger: StandaloneRunLedger): Promise<void> {
  if (!ledger.stopRequestedAt || path.resolve(root) !== path.resolve(getDataRoot())) return;
  await Promise.all(ledger.workItems.map(async item => {
    const entry = item.workerAttempts?.at(-1);
    if (item.execution?.mode === 'forEach' || item.status !== 'running' || !entry?.confirmedAt) return;
    const claim = ledger.operations.find(op => op.operationId === entry.claimOperationId);
    const userId = claim?.batchOwner?.userId ?? 'default';
    const { assignedAgentId, expectedSessionId: sessionId } = entry;
    try {
      const history = await readWorkerHistory({ sessionId, agentId: assignedAgentId, agentType: item.agentType, userId }, false);
      if (history?.sessionId !== sessionId || path.resolve(root) !== path.resolve(getDataRoot())) return;
      const local = await localSession({ sessionId, assignedAgentId, userId });
      if (local?.isBusy()) local.abort();
    } catch { /* No verified local target. The stop marker still fences all writes. */ }
  }));
}

/** Called by the store only after acquiring its optimistic ticket and dropping the run lock. */
export async function inspectExecution(
  root: string, ticket: StandaloneItemRecoveryTicket,
  inspect: InspectStandaloneItemRecovery | undefined, requestStop: StandaloneItemSupervision['requestItemStop'],
): Promise<RecoveryReport> {
  const { ownerId, attempt, confirmedAt, stopRequestedAt } = ticket;
  const unknown = { ownerId, attempt, state: 'unknown' } as const;

  if (stopRequestedAt) {
    // A lost stop reply must not prevent an independent journal lookup.
    try {
      if (requestStop) await requestStop(ticket);
      else if (confirmedAt) {
        const history = await originalHistory(root, attempt);
        if (history && history !== 'absent') {
          const local = await localSession(attempt);
          if (local?.isBusy()) local.abort();
        }
      }
    } catch { /* Remain occupied without independent evidence. */ }
  }
  if (!inspect) return unknown;
  const report = await inspect(ticket);
  if (report.state === 'running' || report.state === 'unknown') return report;
  const history = await originalHistory(root, attempt);
  if (report.state === 'not_dispatched') {
    if (confirmedAt || history !== 'absent' || await localSession(attempt)) return unknown;
    return report;
  }
  // Missing local runtime is inconclusive. Only a corroborated terminal report may free a slot.
  if (!confirmedAt || !history || history === 'absent' || sessionInFlight(attempt.sessionId)
    || (await localSession(attempt))?.isBusy()) return unknown;
  if (report.state === 'completed') {
    // History proves which tool and session ran, never the bytes or the external job's exit.
    const events = history.events.filter(event => event.type === 'tool');
    if (attempt.executionMode === 'agent-session-v1') {
      const { toolCallId, sessionResult } = report.receipt.source;
      if (!sessionResult || report.receipt.schemaVersion !== 2
        || report.proofDigest !== completionDigest(ownerId, attempt, toolCallId, report.evidenceHash)) {
        throw new Error('原生会话回执或核对凭据不一致');
      }
      for (const { toolName, callId } of [{ toolName: sessionResult.toolName, callId: toolCallId }, ...sessionResult.files]) {
        const pair = events.filter(event => event.toolCallId === callId && event.state !== 'working');
        if (pair.length !== 2 || pair[0]?.state !== 'started' || pair[1]?.state !== 'completed'
          || pair.some(event => event.toolName !== toolName)) throw new Error('逐项回执与原始工具会话不一致');
      }
    } else if (events.length !== 2 || events[0]?.state !== 'started' || events[1]?.state !== 'completed'
      || !events.every(event => event.toolName === attempt.toolName && event.toolCallId === report.receipt.source.toolCallId)) {
      throw new Error('逐项回执与原始工具会话不一致');
    }
  }
  // The store independently checks the complete claim, owner, proof and files, and revalidates the ticket.
  return report;
}
