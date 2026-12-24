import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  standaloneItemAttempt, standaloneItemEvidence, standaloneItemEvidenceRef, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemClaim, type StandaloneItemLocator, type StandaloneItemReceipt,
} from './standalone-item-receipt';
import type {
  StandaloneBatchItem, StandaloneBatchItemAttempt, StandaloneItemIssue, StandaloneRunLedger, StandaloneRunOperation,
  StandaloneWorkItemState,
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

function issueOperation(
  attempt: StandaloneItemAttempt, issue: NonNullable<StandaloneBatchItemAttempt['issue']>,
): StandaloneRunOperation {
  const { status, stopped, reason, recordedAt } = issue;
  check(isDeepStrictEqual(issue, { status, stopped, reason, recordedAt })
    && typeof reason === 'string' && reason.trim() && reason.length <= 2_000
    && (status === 'unknown' ? stopped === false : (status === 'failed' || status === 'needs_input') && stopped === true));
  return {
    kind: 'item-issue', operationId: `${attempt.claimOperationId}:issue`, workItemId: attempt.workItemId,
    itemId: attempt.itemId, workerAttemptId: attempt.attemptId, recordedAt,
    payloadHash: hash([attempt, status, stopped, reason, recordedAt]),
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
  const exits = new Set<StandaloneRunOperation>();
  const ids = new Set<string>();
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
    for (const entry of row.workerAttempts) {
      const { itemId, attemptId, claimOperationId: _claim, itemRevision, claimedAt, leaseExpiresAt, ownerId,
        assignedAgentId, toolName, expectedSessionId, confirmedAt, submission, issue, ...extra } = entry;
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
        exits.add(operation);
        revision++;
      }
      if (issue !== undefined) {
        const operation = log[index++];
        check(!submission && issue && operation && typeof issue.recordedAt === 'string'
          && Date.parse(issue.recordedAt) >= Date.parse(confirmedAt ?? claimedAt)
          && Date.parse(issue.recordedAt) < Date.parse(leaseExpiresAt)
          && isDeepStrictEqual(operation, issueOperation(attempt, issue)));
        if (issue.stopped) exits.add(operation);
        revision++;
      }
    }
    const last = row.workerAttempts.at(-1)!;
    check(index === log.length && row.revision === revision
      && row.status === (last.submission ? 'submitted' : last.issue?.status ?? 'running'));
  }
  // A valid final count alone cannot prove that a preceding claim did not overbook the node.
  check(parent.execution?.mode === 'forEach');
  const occupied = new Set<string>();
  for (const op of operations) {
    if (op.kind === 'item-claim') occupied.add(op.itemId!);
    if (exits.has(op)) occupied.delete(op.itemId!);
    check(occupied.size <= parent.execution.maxConcurrency);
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

type ItemOwner = Pick<StandaloneBatchItemAttempt, 'ownerId' | 'toolName'>;

/** Match the complete fence, including reservations whose launcher has not called back yet. */
function ownedItem(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner,
) {
  const parent = ledger.workItems.find(item => item.id === claim.workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === claim.itemId);
  const entry = row?.workerAttempts?.at(-1);
  if (!parent || !row || !entry || entry.ownerId !== owner.ownerId || entry.toolName !== owner.toolName
    || ledger.status !== 'running'
    || ledger.stopRequestedAt !== undefined || parent.status !== 'running'
    || !parent.dependsOn.every(id => ledger.workItems.some(item => item.id === id && item.status === 'completed'))
    || !isDeepStrictEqual(claimOf(ledger, row, entry), claim)) return null;
  const attempt = standaloneItemAttempt(ledger, claim, entry.expectedSessionId, entry.toolName, row.ordinal);
  return { parent, row, entry, attempt };
}

function isLive(row: StandaloneBatchItem, entry: StandaloneBatchItemAttempt, now: Date) {
  return row.status === 'running' && row.revision === entry.itemRevision
    && Date.parse(entry.confirmedAt ?? entry.claimedAt) <= now.getTime() && now.getTime() < Date.parse(entry.leaseExpiresAt);
}

export function liveItemClaim(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner, now: Date,
) {
  const selected = ownedItem(ledger, claim, owner);
  if (!selected || !isLive(selected.row, selected.entry, now)) return null;
  return selected.entry.confirmedAt ? { ...claim, sessionId: selected.entry.expectedSessionId } : claim;
}

export function currentStandaloneItem(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner, now: Date,
) {
  const selected = ownedItem(ledger, claim, owner);
  check(selected?.entry.confirmedAt && (selected.entry.submission || isLive(selected.row, selected.entry, now)));
  return selected;
}

/** One rename can include many operations. Each operation advances the run and parent by one. */
export function appendItemChanges(
  ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, items: readonly StandaloneBatchItem[],
  operations: readonly StandaloneRunOperation[],
): StandaloneRunLedger {
  check(parent.batch && operations.length > 0);
  const ids = new Set(ledger.operations.map(op => op.operationId));
  for (const op of operations) {
    check(!ids.has(op.operationId));
    ids.add(op.operationId);
  }
  const updated = { ...parent, revision: parent.revision + operations.length, batch: { ...parent.batch, items } };
  return {
    ...ledger, revision: ledger.revision + operations.length, operations: [...ledger.operations, ...operations],
    workItems: ledger.workItems.map(item => item === parent ? updated : item),
  };
}

function updateAttempt(
  ledger: StandaloneRunLedger, { parent, row, entry }: NonNullable<ReturnType<typeof ownedItem>>,
  next: StandaloneBatchItemAttempt, status: StandaloneBatchItem['status'], operation: StandaloneRunOperation,
) {
  check(parent.batch && row.workerAttempts);
  const updated = {
    ...row, status, revision: row.revision + (operation.kind === 'item-confirm' ? 0 : 1),
    workerAttempts: row.workerAttempts.map(value => value === entry ? next : value),
  };
  return appendItemChanges(ledger, parent, parent.batch.items.map(item => item === row ? updated : item), [operation]);
}

export function confirmItemSession(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner, now: Date, sessionId: string,
) {
  const selected = ownedItem(ledger, claim, owner);
  check(selected && isLive(selected.row, selected.entry, now) && sessionId === selected.entry.expectedSessionId);
  if (selected.entry.confirmedAt) return ledger;
  const confirmedAt = now.toISOString();
  return updateAttempt(ledger, selected, { ...selected.entry, confirmedAt }, 'running',
    itemConfirmationOperation(selected.attempt, confirmedAt));
}

export function recordItemIssue(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner, now: Date, input: StandaloneItemIssue,
) {
  const selected = ownedItem(ledger, claim, owner);
  check(selected);
  const { entry, attempt, row } = selected;
  if (entry.issue) {
    const { recordedAt: _time, ...previous } = entry.issue;
    if (!isDeepStrictEqual(input, previous)) throw new Error('逐项操作 ID 与已有请求冲突');
    return ledger;
  }
  check(isLive(row, entry, now));
  const issue = { ...input, recordedAt: now.toISOString() };
  return updateAttempt(ledger, selected, { ...entry, issue }, issue.status, issueOperation(attempt, issue));
}

/** One atomic ledger replacement publishes the entire group. The parent stays behind its delivery gate. */
export function appendStandaloneItemResult(
  ledger: StandaloneRunLedger, selected: ReturnType<typeof currentStandaloneItem>,
  receipt: StandaloneItemReceipt, recordedAt: string,
): StandaloneRunLedger {
  const { entry, attempt } = selected;
  const operation = submitOperation(attempt, recordedAt, receipt.evidenceHash);
  check(!entry.submission && !entry.issue);
  const submission = submittedGroup(receipt, recordedAt);
  return updateAttempt(ledger, selected, { ...entry, submission }, 'submitted', operation);
}
