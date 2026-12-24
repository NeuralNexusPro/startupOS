import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  standaloneItemAttempt, standaloneItemEvidence, standaloneItemEvidenceRef, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemClaim, type StandaloneItemLocator, type StandaloneItemReceipt,
} from './standalone-item-receipt';
import type {
  StandaloneBatchItem, StandaloneBatchItemAttempt, StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkItemState,
} from './standalone-work-item-plan';

function check(value: unknown): asserts value {
  if (!value) throw new Error('子项与原始输入、认领、会话或提交记录不一致');
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function claimOf(
  ledger: StandaloneRunLedger, row: StandaloneBatchItem, entry: StandaloneBatchItemAttempt,
): StandaloneItemClaim {
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: row.workItemId, itemId: row.itemId,
    attemptId: entry.attemptId, claimOperationId: entry.claimOperationId, itemRevision: entry.itemRevision,
  };
}

/** Shared operation formats for the scheduler and replay. They do not acquire a lease or start a Worker. */
export function itemClaimOperation(
  attempt: StandaloneItemAttempt, { ownerId, claimedAt, leaseExpiresAt }: StandaloneBatchItemAttempt,
): StandaloneRunOperation {
  return {
    kind: 'item-claim', operationId: attempt.claimOperationId, workItemId: attempt.workItemId,
    itemId: attempt.itemId, workerAttemptId: attempt.attemptId, recordedAt: claimedAt,
    payloadHash: hash([attempt, ownerId, claimedAt, leaseExpiresAt]),
  };
}

export function itemConfirmationOperation(attempt: StandaloneItemAttempt, recordedAt: string): StandaloneRunOperation {
  return {
    kind: 'item-confirm', operationId: `confirm-${attempt.sessionId}`, workItemId: attempt.workItemId,
    itemId: attempt.itemId, workerAttemptId: attempt.attemptId, recordedAt,
    payloadHash: hash([attempt, recordedAt]),
  };
}

function submitOperation(
  attempt: StandaloneItemAttempt, recordedAt: string, evidenceHash: string,
): StandaloneRunOperation {
  // The evidence digest binds the entire scoped tool return including input and ordered outputs.
  return {
    kind: 'item-submit', operationId: `${attempt.claimOperationId}:submit`, workItemId: attempt.workItemId,
    itemId: attempt.itemId, workerAttemptId: attempt.attemptId, recordedAt, payloadHash: evidenceHash,
  };
}

function submittedGroup(receipt: StandaloneItemReceipt, recordedAt: string) {
  return {
    recordedAt, receipt, evidenceText: standaloneItemEvidence(receipt), evidenceRef: standaloneItemEvidenceRef(receipt),
  };
}

/** Reconstruct the mutable part of each frozen row from its own ordered log, allowing interleaved siblings. */
export function verifyStandaloneItemHistory(
  ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, operations: readonly StandaloneRunOperation[],
): void {
  const rows = parent.batch!.items;
  const groups = new Map(rows.map(row => [row.itemId, [] as StandaloneRunOperation[]]));
  for (const operation of operations) {
    const group = operation.itemId && groups.get(operation.itemId);
    check(group);
    group.push(operation);
  }
  for (const row of rows) {
    const log = groups.get(row.itemId)!;
    if (row.workerAttempts === undefined) {
      check(!log.length && row.revision === 0 && row.status === 'pending');
      continue;
    }
    check(Array.isArray(row.workerAttempts) && row.workerAttempts.length);
    let revision = 0;
    let index = 0;
    const ids = new Set<string>();
    for (const entry of row.workerAttempts) {
      const { itemId, attemptId, claimOperationId: _claim, itemRevision, claimedAt, leaseExpiresAt, ownerId,
        assignedAgentId, toolName, expectedSessionId, confirmedAt, submission, ...extra } = entry;
      revision++;
      check(!Object.keys(extra).length && itemId === row.itemId && assignedAgentId === parent.assignedAgentId
        && itemRevision === revision && !ids.has(attemptId) && !/acb-[a-f0-9]{32}/i.test(attemptId)
        && typeof ownerId === 'string' && ownerId.trim() && typeof leaseExpiresAt === 'string'
        && Date.parse(claimedAt) < Date.parse(leaseExpiresAt));
      ids.add(attemptId);
      const attempt = standaloneItemAttempt(ledger, claimOf(ledger, row, entry), expectedSessionId, toolName, row.ordinal);
      check(isDeepStrictEqual(log[index++], itemClaimOperation(attempt, entry)));
      if (confirmedAt !== undefined) {
        check(Date.parse(confirmedAt) >= Date.parse(claimedAt) && Date.parse(confirmedAt) < Date.parse(leaseExpiresAt)
          && isDeepStrictEqual(log[index++], itemConfirmationOperation(attempt, confirmedAt)));
      }
      if (submission !== undefined) {
        const operation = log[index++];
        const { recordedAt } = submission;
        check(confirmedAt && operation && Date.parse(recordedAt) >= Date.parse(confirmedAt)
          && Date.parse(recordedAt) < Date.parse(leaseExpiresAt));
        const receipt = verifyStandaloneItemReceipt(submission.receipt, attempt, operation.payloadHash);
        check(isDeepStrictEqual(submission, submittedGroup(receipt, recordedAt))
          && isDeepStrictEqual(operation, submitOperation(attempt, recordedAt, receipt.evidenceHash)));
        revision++;
      }
    }
    check(index === log.length && row.revision === revision
      && row.status === (row.workerAttempts.at(-1)?.submission ? 'submitted' : 'running'));
  }
}

/** Only use an inspected ledger. A caller selects an attempt, never a session, path or tool receipt. */
export function confirmedStandaloneItem(ledger: StandaloneRunLedger, target: StandaloneItemLocator) {
  const parent = ledger.workItems.find(item => item.id === target.workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === target.itemId);
  const entry = row?.workerAttempts?.find(item => item.attemptId === target.attemptId);
  check(ledger.scope.definitionId === target.definitionId && ledger.runId === target.runId
    && parent?.batch && row?.workerAttempts && entry?.confirmedAt);
  const claim = claimOf(ledger, row, entry);
  const attempt = standaloneItemAttempt(ledger, claim, entry.expectedSessionId, entry.toolName);
  return { parent, row, entry, claim, attempt, current: row.workerAttempts.at(-1) === entry };
}

export function currentStandaloneItem(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, ownerId: string, now: Date,
) {
  const selected = confirmedStandaloneItem(ledger, claim);
  const { parent, row, entry, current } = selected;
  check(current && isDeepStrictEqual(selected.claim, claim) && entry.ownerId === ownerId
    && ledger.status === 'running' && parent.status === 'running'
    && parent.dependsOn.every(id => ledger.workItems.some(item => item.id === id && item.status === 'completed')));
  if (!entry.submission) {
    check(entry.confirmedAt && row.status === 'running' && row.revision === claim.itemRevision
      && Date.parse(entry.confirmedAt) <= now.getTime() && now.getTime() < Date.parse(entry.leaseExpiresAt));
  }
  return selected;
}

/** One atomic ledger replacement publishes the entire group. The parent stays behind its delivery gate. */
export function appendStandaloneItemResult(
  ledger: StandaloneRunLedger, selected: ReturnType<typeof currentStandaloneItem>,
  receipt: StandaloneItemReceipt, recordedAt: string,
): StandaloneRunLedger {
  const { parent, row, entry, attempt } = selected;
  const operation = submitOperation(attempt, recordedAt, receipt.evidenceHash);
  check(parent.batch && row.workerAttempts && !entry.submission
    && !ledger.operations.some(op => op.operationId === operation.operationId));
  const submission = submittedGroup(receipt, recordedAt);
  const updated: StandaloneBatchItem = {
    ...row, status: 'submitted', revision: row.revision + 1,
    workerAttempts: row.workerAttempts.map(value => value === entry ? { ...entry, submission } : value),
  };
  const batch = { ...parent.batch, items: parent.batch.items.map(item => item === row ? updated : item) };
  return {
    ...ledger, revision: ledger.revision + 1, operations: [...ledger.operations, operation],
    workItems: ledger.workItems.map(item => item === parent ? { ...parent, revision: parent.revision + 1, batch } : item),
  };
}
