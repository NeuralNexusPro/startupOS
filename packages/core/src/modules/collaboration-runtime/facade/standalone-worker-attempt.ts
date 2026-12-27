/** Deterministic Worker reservations and consistency checks against the standalone operation log. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { IDENTIFIER } from './contract-execution-shared';

import type {
  StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkerAttempt, StandaloneWorkItemState,
} from './standalone-work-item-plan';

export function standaloneWorkerSessionId(request: {
  runId: string; item: { readonly id: string }; operationId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${request.runId}\0${request.item.id}\0${request.operationId}`)
    .digest('hex').slice(0, 32);
  return `acb-${digest}`;
}

export function reserveWorkerAttempt(
  runId: string, item: StandaloneWorkItemState, claimOperationId: string,
): StandaloneWorkerAttempt {
  return {
    attemptId: claimOperationId, claimOperationId, assignedAgentId: item.assignedAgentId,
    expectedSessionId: standaloneWorkerSessionId({ runId, item, operationId: claimOperationId }),
  };
}

/** For inspected pre-handshake ledgers only. The history reader must still verify the session owner. */
export function legacyStandaloneWorkerSessionId(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState,
): string | undefined {
  const operationId = item.claimOperationId;
  if (item.workerAttempts !== undefined || !operationId || !item.workerReceipt?.sessionId
    || !ledger.workItems.includes(item) || item.machineReceipt?.operationId !== `${operationId}:submit`) {
    return;
  }
  const claim = ledger.operations.find((op) => op.operationId === operationId);
  const submit = ledger.operations.find((op) => op.operationId === item.machineReceipt?.operationId);
  if (claim?.kind !== 'claim' || claim.workItemId !== item.id || claim.workerAttemptId !== undefined
    || submit?.kind !== 'submit' || submit.workItemId !== item.id
    || submit.recordedAt !== item.machineReceipt.checkedAt) {
    return;
  }
  const expected = standaloneWorkerSessionId({ runId: ledger.runId, item, operationId });
  return item.workerReceipt.sessionId === expected ? expected : undefined;
}

export function workerConfirmation(
  workItemId: string, attempt: StandaloneWorkerAttempt, recordedAt: string,
): StandaloneRunOperation {
  const { claimOperationId, assignedAgentId, expectedSessionId } = attempt;
  return {
    operationId: `confirm-${expectedSessionId}`, kind: 'confirm', workItemId, recordedAt,
    payloadHash: createHash('sha256').update(JSON.stringify({
      claimOperationId, assignedAgentId, expectedSessionId, recordedAt,
    })).digest('hex'),
  };
}

export function workerFailureHash(claimOperationId: string, reason: string): string {
  return createHash('sha256').update(JSON.stringify({ claimOperationId, reason })).digest('hex');
}

function check(valid: unknown): asserts valid {
  if (!valid) {
    throw new Error('独立协作账本的 Worker 尝试与操作记录不一致');
  }
}

function failedAttempt(
  attempt: StandaloneWorkerAttempt, reason: string | undefined, operation: StandaloneRunOperation,
): StandaloneWorkerAttempt {
  check(typeof reason === 'string' && reason.trim() && reason.length <= 2_000
    && operation.payloadHash === workerFailureHash(attempt.claimOperationId, reason));
  return { ...attempt, failureReason: reason };
}

/** Replay only session transitions. Claims predating the handshake may precede new attempts. */
function verifyItemAttempts(
  runId: string, item: StandaloneWorkItemState, operations: readonly StandaloneRunOperation[],
): void {
  check(item.revision === operations.length);
  if (operations[0]?.kind === 'materialize') {
    // The parent has no Worker. Its independent collection/decision replay follows child replay.
    check(item.execution?.mode === 'forEach' && item.batch && !item.workerAttempts && !item.claimOperationId);
    return;
  }
  const attempts = item.workerAttempts;
  if (attempts !== undefined) { check(Array.isArray(attempts)); }
  const expected: StandaloneWorkerAttempt[] = [];
  let claimOperationId: string | undefined;
  let submission: StandaloneRunOperation | undefined;
  let submittedAttempt: StandaloneWorkerAttempt | undefined;

  for (const operation of operations) {
    const attempt = expected.at(-1);
    switch (operation.kind) {
      case 'claim': {
        claimOperationId = operation.operationId;
        if (operation.batchOwner) {
          // A retry cannot carry over a rejected batch's machine or evidence receipts.
          submission = undefined;
          submittedAttempt = undefined;
        }
        if (operation.workerAttemptId === undefined) {
          check(!attempt);
          break;
        }
        check(operation.workerAttemptId === claimOperationId);
        expected.push(reserveWorkerAttempt(runId, item, claimOperationId));
        break;
      }
      case 'confirm':
        check(attempt);
        check(isDeepStrictEqual(operation, workerConfirmation(item.id, attempt, operation.recordedAt)));
        expected[expected.length - 1] = { ...attempt, confirmedAt: operation.recordedAt };
        break;
      case 'failure':
        if (attempt) {
          const index = expected.length - 1;
          expected[index] = failedAttempt(attempt, attempts?.[index]?.failureReason, operation);
        }
        break;
      case 'submit':
        submission = operation;
        submittedAttempt = attempt;
        break;
    }
  }
  check(isDeepStrictEqual(attempts, expected.length ? expected : undefined));
  check(item.claimOperationId === claimOperationId);
  check(item.machineReceipt?.operationId === submission?.operationId);
  if (submittedAttempt?.confirmedAt && item.workerReceipt) {
    check(item.workerReceipt.sessionId === submittedAttempt.expectedSessionId);
  }
  if (expected.length) {
    check(item.failureReason === expected.at(-1)?.failureReason);
  }
  const last = operations.at(-1)?.kind;
  check((item.status === 'running') === (last === 'claim' || last === 'confirm'));
}

function verifyTransition(operation: StandaloneRunOperation, previous?: StandaloneRunOperation): void {
  if (operation.kind === 'collection') {
    check(previous?.kind === 'item-submit' && !operation.itemId && !operation.workerAttemptId);
    return;
  }
  if (previous?.kind === 'collection') {
    check(operation.kind === 'decision' && !operation.itemId && !operation.workerAttemptId
      || operation.kind === 'item-claim' && operation.itemId);
    return;
  }
  if (previous?.kind === 'materialize' || previous?.itemId !== undefined) {
    check(operation.itemId && ['item-claim', 'item-confirm', 'item-submit', 'item-issue', 'item-reconcile',
      'item-resume', 'item-resume-revoked'].includes(operation.kind));
    return;
  }
  check(operation.itemId === undefined);
  if (operation.kind === 'claim') { return; }
  check(operation.workerAttemptId === undefined);
  switch (operation.kind) {
    case 'materialize':
      check(!previous);
      break;
    case 'confirm':
      check(previous?.kind === 'claim');
      break;
    case 'failure':
    case 'submit':
      check(previous?.kind === 'claim' || previous?.kind === 'confirm');
      break;
    case 'decision':
      check(previous?.kind === 'submit');
      break;
    default:
      check(false);
  }
}

export function verifyStandaloneWorkerAttempts(ledger: StandaloneRunLedger): void {
  check(ledger.revision === ledger.operations.length);
  const byItem = new Map(ledger.workItems.map((item) => [item.id, [] as StandaloneRunOperation[]]));
  const ids = new Set<string>();
  for (const operation of ledger.operations) {
    const group = byItem.get(operation?.workItemId);
    check(group && typeof operation.operationId === 'string' && IDENTIFIER.test(operation.operationId)
      && !operation.operationId.includes('..') && !ids.has(operation.operationId)
      && typeof operation.payloadHash === 'string' && operation.payloadHash.trim()
      && typeof operation.recordedAt === 'string' && Number.isFinite(Date.parse(operation.recordedAt)));
    ids.add(operation.operationId);
    check(operation.kind === 'claim' || operation.handoffHash === undefined);
    check(operation.kind === 'submit' || operation.kind === 'decision' || operation.handoffOutcome === undefined);
    check(operation.kind === 'batch-stop' || operation.stopUserId === undefined);
    check(operation.kind === 'item-resume' || operation.resumption === undefined);
    check(operation.kind === 'item-reconcile' || operation.reconciliation === undefined);
    if (operation.kind === 'batch-stop') continue;
    verifyTransition(operation, group.at(-1));
    group.push(operation);
  }
  for (const item of ledger.workItems) {
    verifyItemAttempts(ledger.runId, item, byItem.get(item.id)!);
  }
}
