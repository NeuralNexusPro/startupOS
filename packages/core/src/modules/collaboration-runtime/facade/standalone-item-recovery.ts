import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { CollaborationMutationConflictError } from './contract-execution-shared';
import {
  claimSchema, observationSchema, type StandaloneItemAttempt, type StandaloneItemObservation, type StandaloneItemReceipt,
} from './standalone-item-schema';
import type {
  StandaloneBatchItemAttempt, StandaloneRunLedger, StandaloneRunOperation,
} from './standalone-work-item-plan';

export type { StandaloneItemObservation } from './standalone-item-schema';

export const STANDALONE_ITEM_LEASE_MS = 300_000;
const operationId = claimSchema.shape.claimOperationId;
const revision = claimSchema.shape.itemRevision;
export const renewalRequest = z.object({ claim: claimSchema, operationId }).strict();
export const reconciliationRequest = renewalRequest.extend({ expectedItemRevision: revision });
export const cancellationRequest = claimSchema.pick({ definitionId: true, runId: true })
  .extend({ operationId, expectedRunRevision: revision });

export type StandaloneItemRenewalRequest = Readonly<z.infer<typeof renewalRequest>>;
export type StandaloneItemReconciliationRequest = Readonly<z.infer<typeof reconciliationRequest>>;
export type StandaloneBatchCancellationRequest = Readonly<z.infer<typeof cancellationRequest>>;

/** Host-private, optimistic read ticket. The claim operation is the immutable generation, even across renewals. */
export interface StandaloneItemRecoveryTicket {
  readonly operationId: string;
  readonly attempt: StandaloneItemAttempt;
  readonly ownerId: string;
  readonly leaseExpiresAt: string;
  readonly confirmedAt?: string;
  readonly expectedItemRevision: number;
  readonly stopRequestedAt?: string;
}

function parseObservation(value: unknown): StandaloneItemObservation {
  const parsed = observationSchema.safeParse(value);
  check(parsed.success);
  return parsed.data as StandaloneItemObservation;
}

/**
 * Only the host can attest the original dispatch/session, definitive exit and journal digest.
 * 'exited' means it established there is no valid result. Missing records are 'unknown'.
 * For 'completed', evidenceHash must come from the trusted journal independently of receipt JSON.
 */
export type InspectStandaloneItemRecovery = (ticket: StandaloneItemRecoveryTicket) => Promise<{
  readonly ownerId: string;
  readonly attempt: StandaloneItemAttempt;
} & (Exclude<StandaloneItemObservation, { state: 'completed' }>
  | { readonly state: 'completed'; readonly proofDigest: string; readonly evidenceHash: string;
      readonly receipt: StandaloneItemReceipt })>;

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项租约、停止记录或核对凭据不一致');
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function initialExpiry(entry: StandaloneBatchItemAttempt): string {
  return entry.renewals?.[0]?.previousExpiresAt ?? entry.leaseExpiresAt;
}

/** Retain the original claim hash and TTL. Heartbeats never advance a business revision. */
export function extendLease(
  attempt: StandaloneItemAttempt, entry: StandaloneBatchItemAttempt, id: string, now: Date,
) {
  const previousExpiresAt = entry.leaseExpiresAt;
  const ttl = Date.parse(initialExpiry(entry)) - Date.parse(entry.claimedAt);
  const leaseExpiresAt = new Date(now.getTime() + ttl).toISOString();
  check(now.getTime() < Date.parse(previousExpiresAt) && Date.parse(leaseExpiresAt) > Date.parse(previousExpiresAt));
  const renewedAt = now.toISOString();
  const renewal = {
    operationId: id, previousExpiresAt, renewedAt,
    payloadHash: hash([attempt, entry.ownerId, id, previousExpiresAt, renewedAt, leaseExpiresAt]),
  };
  return { leaseExpiresAt, renewal };
}

export function verifyLease(
  attempt: StandaloneItemAttempt, entry: StandaloneBatchItemAttempt, ids: Set<string>,
) {
  if (entry.renewals === undefined) return;
  check(Array.isArray(entry.renewals) && entry.renewals.length);
  let leaseExpiresAt = initialExpiry(entry);
  for (const renewal of entry.renewals) {
    const id = operationId.parse(renewal.operationId);
    check(!ids.has(id));
    ids.add(id);
    const expected = extendLease(attempt, { ...entry, leaseExpiresAt }, id, new Date(renewal.renewedAt));
    check(isDeepStrictEqual(renewal, expected.renewal));
    leaseExpiresAt = expected.leaseExpiresAt;
  }
  check(leaseExpiresAt === entry.leaseExpiresAt);
}

export function checkRecoveryReport(
  ticket: StandaloneItemRecoveryTicket, report: Awaited<ReturnType<InspectStandaloneItemRecovery>>,
) {
  const { attempt, ownerId, ...details } = report;
  check(ownerId === ticket.ownerId && isDeepStrictEqual(attempt, ticket.attempt));
  if (details.state === 'completed') {
    const { receipt, ...proof } = details;
    check(ticket.confirmedAt && receipt);
    return { observation: parseObservation(proof), receipt };
  }
  return { observation: parseObservation(details), receipt: undefined };
}

export function reconciliationOperation(
  ticket: StandaloneItemRecoveryTicket, observationValue: StandaloneItemObservation, reconcilerId: string, recordedAt: string,
): StandaloneRunOperation {
  const { operationId, attempt, ownerId, leaseExpiresAt, confirmedAt, expectedItemRevision, stopRequestedAt } = ticket;
  const proof = parseObservation(observationValue);
  check(typeof reconcilerId === 'string' && reconcilerId.trim()
    && !(proof.state === 'not_dispatched' && confirmedAt) && !(proof.state === 'completed' && !confirmedAt));
  return {
    kind: 'item-reconcile', operationId, workItemId: attempt.workItemId, itemId: attempt.itemId,
    workerAttemptId: attempt.attemptId, recordedAt,
    reconciliation: { expectedItemRevision, reconcilerId, observation: proof },
    payloadHash: hash([attempt, ownerId, leaseExpiresAt, confirmedAt, expectedItemRevision, stopRequestedAt,
      operationId, reconcilerId, recordedAt, proof]),
  };
}

export function recoveryStatus(state: StandaloneItemObservation['state'], stopRequestedAt?: string) {
  if (state === 'unknown' || state === 'running') return 'unknown';
  if (stopRequestedAt) return 'canceled';
  if (state === 'not_dispatched') return 'pending';
  return state === 'completed' ? 'submitted' : 'failed';
}

export function recoveryFailure(recordedAt: string) {
  return { status: 'failed', stopped: true, reason: '已核实原执行结束且无有效产物', recordedAt } as const;
}

function stopOperation(
  ledger: StandaloneRunLedger, id: string, expectedRunRevision: number, userId: string, recordedAt: string,
): StandaloneRunOperation {
  const parent = ledger.workItems.find(item => item.execution?.mode === 'forEach');
  check(parent && typeof userId === 'string' && userId.trim());
  return {
    kind: 'batch-stop', workItemId: parent.id, operationId: operationId.parse(id), recordedAt, stopUserId: userId,
    payloadHash: hash([ledger.scope.definitionId, ledger.runId, ledger.definitionVersion, parent.id,
      id, expectedRunRevision, userId, recordedAt]),
  };
}

/** The stop operation belongs to the run. It must not advance an individual delivery or create a Worker. */
export function verifyBatchStop(ledger: StandaloneRunLedger, userId?: string) {
  const index = ledger.operations.findIndex(op => op.kind === 'batch-stop');
  if (ledger.stopRequestedAt !== undefined) {
    check(typeof ledger.stopRequestedAt === 'string' && Number.isFinite(Date.parse(ledger.stopRequestedAt)));
  }
  // Legacy stop-only markers remain a read-only fence.
  if (index < 0) return;
  const stop = ledger.operations[index]!;
  check(ledger.stopRequestedAt && stop.stopUserId && (!userId || stop.stopUserId === userId)
    && ledger.status !== 'completed'
    && isDeepStrictEqual(stop, stopOperation(ledger, stop.operationId, index, stop.stopUserId, ledger.stopRequestedAt))
    && ledger.operations.every((op, i) => (!op.batchOwner || op.batchOwner.userId === stop.stopUserId)
      && (i <= index || op.kind === 'item-reconcile')));
}

export function requestBatchStop(
  ledger: StandaloneRunLedger, request: StandaloneBatchCancellationRequest, userId: string, now: Date,
) {
  const previous = ledger.operations.find(op => op.operationId === request.operationId);
  if (previous) {
    check(isDeepStrictEqual(previous, stopOperation(ledger, request.operationId, request.expectedRunRevision,
      userId, previous.recordedAt)));
    return ledger;
  }
  if (ledger.stopRequestedAt) return ledger;
  if (ledger.revision !== request.expectedRunRevision) throw new CollaborationMutationConflictError('取消时运行版本已变更');
  check(ledger.status !== 'completed');
  const stopRequestedAt = now.toISOString();
  const stop = stopOperation(ledger, request.operationId, request.expectedRunRevision, userId, stopRequestedAt);
  return { ...ledger, stopRequestedAt, revision: ledger.revision + 1, operations: [...ledger.operations, stop] };
}
