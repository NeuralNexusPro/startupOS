import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { CollaborationMutationConflictError } from './contract-execution-shared';
import { appendItemChanges, claimOf, itemClaimOperation } from './standalone-item-ledger';
import { standaloneItemAttempt, standaloneItemSessionId, type StandaloneItemClaim } from './standalone-item-receipt';
import { revokedResumeOperation } from './standalone-item-resumption';
import { checkResumeInputs, type StandaloneItemAccess } from './standalone-item-tool';
import type { StandaloneBatchHost } from './standalone-batch-manifest';
import type {
  StandaloneBatch, StandaloneBatchItemAttempt, StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkItemState,
} from './standalone-work-item-plan';

export interface StandaloneItemClaimRequest {
  readonly definitionId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly expectedRunRevision: number;
  readonly expectedWorkItemRevision: number;
  /** Slots already reserved by the trusted scheduler. Omit only when there is no extra host quota. */
  readonly hostCapacity?: number;
}

/** Revalidate the original local grant, never enumerate the source or ask for an individual file here. */
export async function authorizeBatchRoot(host: StandaloneBatchHost, batch: Pick<StandaloneBatch, 'source' | 'batchId'>) {
  const { input, ...scope } = batch.source;
  try {
    const grant = await host.authorize(Object.freeze({ ...scope }), new AbortController().signal);
    if (host.userId === scope.userId && host.toolName === scope.toolName && grant?.batchId === batch.batchId
      && isDeepStrictEqual(grant.scope, scope) && isDeepStrictEqual(grant.input, input)) return;
  } catch {
    // A grant provider's error can contain private filesystem paths.
  }
  throw new Error('分发清单的原始授权已失效');
}

function availableSlots(parent: StandaloneWorkItemState, capacity = Number.MAX_SAFE_INTEGER): number {
  if (parent.execution?.mode !== 'forEach' || !parent.batch) return 0;
  // Expiry fences the writer. It does not establish that an execution has stopped.
  const occupied = parent.batch.items.reduce((count, row) =>
    count + Number(row.status === 'running' || row.status === 'unknown'), 0);
  return Math.min(capacity, Math.max(0, parent.execution.maxConcurrency - occupied));
}

/** Reopen only resumed rows that could actually win this reservation. Never hash a file in the lock.
 * A withdrawal advances the version, so the scheduler releases its reservation and rechecks siblings. */
export async function checkQueuedResumptions(
  ledger: StandaloneRunLedger, request: StandaloneItemClaimRequest, batchHost: StandaloneBatchHost,
  host: StandaloneItemAccess, signal: AbortSignal,
) {
  const parent = ledger.workItems.find(item => item.id === request.workItemId);
  if (!parent?.batch || parent.status !== 'running' || ledger.stopRequestedAt
    || ledger.revision !== request.expectedRunRevision || parent.revision !== request.expectedWorkItemRevision) return;
  if (request.hostCapacity !== undefined && (!Number.isSafeInteger(request.hostCapacity) || request.hostCapacity <= 0)) return;
  let slots = availableSlots(parent, request.hostCapacity);
  const checks = new Map<string, { queued: StandaloneRunOperation; recheck: () => Promise<boolean> }>();
  for (const row of parent.batch.items) {
    if (!slots) break;
    if (row.status !== 'pending') continue;
    slots--;
    const entry = row.workerAttempts?.at(-1);
    if (!entry?.issue?.stopped) continue;
    const queued = ledger.operations.findLast(op => op.itemId === row.itemId);
    if (!queued?.resumption || entry.toolName !== host.toolName) throw new Error('子项回队记录或工具不匹配');
    const prior = standaloneItemAttempt(ledger, claimOf(ledger, row, entry), entry.expectedSessionId, entry.toolName, row.ordinal);
    const extra = queued.resumption.supplement ?? prior.supplement;
    if (!checks.size) await authorizeBatchRoot(batchHost, parent.batch);
    const files = await checkResumeInputs(host, prior, extra?.reference, signal).catch(() => null);
    signal.throwIfAborted();
    checks.set(row.itemId, {
      queued,
      async recheck() {
        if (!files || files.digest !== extra?.digest) return false;
        try { await files.recheck(); return true; }
        catch { return false; }
      },
    });
  }
  if (!checks.size) return;
  return async (current: StandaloneRunLedger, task: StandaloneWorkItemState, now: Date) => {
    if (current.revision !== ledger.revision || current.stopRequestedAt || !task.batch) return current;
    const revoked: StandaloneRunOperation[] = [];
    const items = [...task.batch.items];
    for (const [i, row] of items.entries()) {
      const check = checks.get(row.itemId);
      if (!check) continue;
      if (!isDeepStrictEqual(check.queued, current.operations.findLast(op => op.itemId === row.itemId))) {
        throw new CollaborationMutationConflictError('子项回队记录已变更');
      }
      if (await check.recheck()) continue;
      const issue = row.workerAttempts?.at(-1)?.issue;
      if (!issue?.stopped || row.status !== 'pending') throw new Error('子项回队版本不一致');
      items[i] = { ...row, revision: row.revision + 1, status: issue.status };
      revoked.push(revokedResumeOperation(check.queued, now.toISOString()));
    }
    return revoked.length ? appendItemChanges(current, task, items, revoked) : current;
  };
}

/** CAS on both observed revisions. A losing caller gets the latest snapshot but no dispatch rights. */
export function reserveStandaloneItems(
  ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, request: StandaloneItemClaimRequest,
  ownerId: string, toolName: string, now: Date, ttlMs: number,
  executionMode?: StandaloneBatchItemAttempt['executionMode'],
) {
  const { expectedRunRevision, expectedWorkItemRevision, hostCapacity = Number.MAX_SAFE_INTEGER } = request;
  if (![expectedRunRevision, expectedWorkItemRevision, hostCapacity].every(n => Number.isSafeInteger(n) && n >= 0)
    || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !ownerId.trim()) {
    throw new TypeError('逐项认领的版本、宿主容量或租约无效');
  }
  if (ledger.status !== 'running' || ledger.stopRequestedAt !== undefined || parent.status !== 'running'
    || parent.execution?.mode !== 'forEach' || !parent.batch || parent.id !== request.workItemId
    || parent.dependsOn.length !== 1 || !ledger.workItems.some(item =>
      item.id === parent.dependsOn[0] && item.status === 'completed')) {
    throw new Error('逐项任务不可认领');
  }
  if (expectedRunRevision > ledger.revision || expectedWorkItemRevision > parent.revision) {
    throw new CollaborationMutationConflictError('独立协作账本版本不一致');
  }
  const claims: StandaloneItemClaim[] = [];
  if (expectedRunRevision !== ledger.revision || expectedWorkItemRevision !== parent.revision) return { ledger, claims };

  const rows = parent.batch.items;
  // A newly installed reader cannot turn a suspended dedicated-tool run into a session run or vice versa.
  if (rows.some(row => row.workerAttempts?.some(entry => entry.executionMode !== executionMode
    || executionMode && entry.toolName !== toolName))) throw new Error('逐项执行来源与原运行不一致');
  const slots = availableSlots(parent, hostCapacity);
  if (!slots) return { ledger, claims };

  const claimedAt = now.toISOString();
  const leaseExpiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const operations: StandaloneRunOperation[] = [];
  // Manifest replay has already verified contiguous ordinals. Allocate only for real pending rows.
  const items = rows.map(row => {
    if (row.status !== 'pending' || claims.length >= slots) return row;
    const claim: StandaloneItemClaim = Object.freeze({
      definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: parent.id, itemId: row.itemId,
      attemptId: `attempt-${randomUUID()}`, claimOperationId: `claim-${randomUUID()}`, itemRevision: row.revision + 1,
    });
    const expectedSessionId = standaloneItemSessionId(claim);
    const attempt = standaloneItemAttempt(ledger, claim, expectedSessionId, toolName, row.ordinal, ledger.operations, executionMode);
    const entry: StandaloneBatchItemAttempt = {
      itemId: row.itemId, itemRevision: claim.itemRevision, attemptId: claim.attemptId,
      assignedAgentId: parent.assignedAgentId, claimOperationId: claim.claimOperationId,
      ownerId, claimedAt, leaseExpiresAt, toolName, expectedSessionId, ...(executionMode ? { executionMode } : {}),
    };
    operations.push(itemClaimOperation(attempt, entry));
    claims.push(claim);
    return { ...row, status: 'running' as const, revision: claim.itemRevision,
      workerAttempts: [...(row.workerAttempts ?? []), entry] };
  });
  return { ledger: operations.length ? appendItemChanges(ledger, parent, items, operations) : ledger, claims };
}
