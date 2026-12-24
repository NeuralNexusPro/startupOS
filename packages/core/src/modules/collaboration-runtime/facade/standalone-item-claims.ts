import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { CollaborationMutationConflictError } from './contract-execution-shared';
import { appendItemChanges, itemClaimOperation } from './standalone-item-ledger';
import { standaloneItemAttempt, standaloneItemSessionId, type StandaloneItemClaim } from './standalone-item-receipt';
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

/** CAS on both observed revisions. A losing caller gets the latest snapshot but no dispatch rights. */
export function reserveStandaloneItems(
  ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, request: StandaloneItemClaimRequest,
  ownerId: string, toolName: string, now: Date, ttlMs: number,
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
  // Expiry fences the writer. It does not establish that an execution has stopped.
  const occupied = rows.reduce((count, row) =>
    count + Number(row.status === 'running' || row.status === 'unknown'), 0);
  const slots = Math.min(hostCapacity, Math.max(0, parent.execution.maxConcurrency - occupied));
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
    const attempt = standaloneItemAttempt(ledger, claim, expectedSessionId, toolName, row.ordinal);
    const entry: StandaloneBatchItemAttempt = {
      itemId: row.itemId, itemRevision: claim.itemRevision, attemptId: claim.attemptId,
      assignedAgentId: parent.assignedAgentId, claimOperationId: claim.claimOperationId,
      ownerId, claimedAt, leaseExpiresAt, toolName, expectedSessionId,
    };
    operations.push(itemClaimOperation(attempt, entry));
    claims.push(claim);
    return { ...row, status: 'running' as const, revision: claim.itemRevision,
      workerAttempts: [...(row.workerAttempts ?? []), entry] };
  });
  return { ledger: operations.length ? appendItemChanges(ledger, parent, items, operations) : ledger, claims };
}
