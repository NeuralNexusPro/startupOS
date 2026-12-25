import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { CollaborationMutationConflictError } from './contract-execution-shared';
import { resumeOperation, revokedResumeOperation } from './standalone-item-resumption';
import {
  standaloneItemAttempt, standaloneItemEvidence, standaloneItemEvidenceRef, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemClaim, type StandaloneItemLocator, type StandaloneItemReceipt,
} from './standalone-item-receipt';
import {
  extendLease, initialExpiry, reconciliationOperation, recoveryFailure, recoveryStatus, verifyLease,
  type StandaloneItemObservation, type StandaloneItemReconciliationRequest, type StandaloneItemRecoveryTicket,
  type StandaloneItemRenewalRequest,
} from './standalone-item-recovery';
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

// Identity for a reconciliation command only. This never creates a dispatch grant.
export function claimOf(
  ledger: StandaloneRunLedger, row: StandaloneBatchItem, entry: StandaloneBatchItemAttempt,
): StandaloneItemClaim {
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: row.workItemId, itemId: row.itemId,
    attemptId: entry.attemptId, claimOperationId: entry.claimOperationId, itemRevision: entry.itemRevision,
  };
}

/** Shared operation formats for the scheduler and replay. They do not acquire a lease or start a Worker. */
export function itemClaimOperation(
  attempt: StandaloneItemAttempt, entry: StandaloneBatchItemAttempt,
): StandaloneRunOperation {
  return {
    kind: 'item-claim', operationId: attempt.claimOperationId, workItemId: attempt.workItemId,
    itemId: attempt.itemId, workerAttemptId: attempt.attemptId, recordedAt: entry.claimedAt,
    payloadHash: hash([attempt, entry.ownerId, entry.claimedAt, initialExpiry(entry)]),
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
  const renewalIds = new Set<string>();
  const stopIndex = ledger.operations.findIndex(op => op.kind === 'batch-stop');
  const afterStop = new Set(stopIndex < 0 ? [] : ledger.operations.slice(stopIndex + 1));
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
    let status: StandaloneBatchItem['status'] = 'pending';
    let legacy = false;
    let resumed = false;
    for (const entry of row.workerAttempts) {
      // Legacy archives can contain a superseded claim without a queue operation. Keep those
      // histories readable, but never admit another resume or silently supersede a resumed claim.
      if (status !== 'pending') legacy = true;
      check(!legacy || !resumed);
      const { itemId, attemptId, claimOperationId: _claim, itemRevision, claimedAt, leaseExpiresAt, ownerId,
        assignedAgentId, toolName, expectedSessionId, confirmedAt, submission, issue, interruption,
        renewals: _renewals, executionMode: _mode, ...extra } = entry;
      status = 'running';
      revision++;
      check(!Object.keys(extra).length && itemId === row.itemId && assignedAgentId === parent.assignedAgentId
        && itemRevision === revision && !ids.has(attemptId) && !/acb-[a-f0-9]{32}/i.test(attemptId)
        && typeof ownerId === 'string' && ownerId.trim() && typeof leaseExpiresAt === 'string'
        && Date.parse(claimedAt) < Date.parse(initialExpiry(entry)));
      ids.add(attemptId);
      const attempt = standaloneItemAttempt(ledger, claimOf(ledger, row, entry), expectedSessionId, toolName, row.ordinal, log);
      verifyLease(attempt, entry, renewalIds);
      check(isDeepStrictEqual(log[index++], itemClaimOperation(attempt, entry)));
      if (confirmedAt !== undefined) {
        check(Date.parse(confirmedAt) >= Date.parse(claimedAt) && Date.parse(confirmedAt) < Date.parse(leaseExpiresAt)
          && isDeepStrictEqual(log[index++], itemConfirmationOperation(attempt, confirmedAt)));
      }
      let lastTime = Math.max(Date.parse(confirmedAt ?? claimedAt),
        Date.parse(entry.renewals?.at(-1)?.renewedAt ?? claimedAt));
      if (log[index]?.kind === 'item-issue') {
        const operation = log[index++]!;
        const reported = interruption ?? issue;
        check(reported && typeof reported.recordedAt === 'string' && Date.parse(reported.recordedAt) >= lastTime
          && Date.parse(reported.recordedAt) < Date.parse(leaseExpiresAt)
          && isDeepStrictEqual(operation, issueOperation(attempt, reported)));
        if (reported.stopped) exits.add(operation);
        status = reported.status;
        lastTime = Date.parse(reported.recordedAt);
        revision++;
      }
      const recovering = log[index]?.kind === 'item-reconcile';
      if (recovering) {
        check(status === 'running' ? interruption === undefined
          : status === 'unknown' && interruption?.status === 'unknown');
      } else {
        check(interruption === undefined && (issue === undefined) === (status === 'running'));
      }
      let dispatched = !!confirmedAt;
      let recoveredSubmission: { recordedAt: string; evidenceHash: string } | undefined;
      while (log[index]?.kind === 'item-reconcile') {
        const operation = log[index++]!;
        const { reconciliation, recordedAt, operationId } = operation;
        const stopRequestedAt = afterStop.has(operation) ? ledger.stopRequestedAt : undefined;
        check(reconciliation && operation.workerAttemptId === entry.attemptId
          && Date.parse(recordedAt) >= lastTime && (status === 'unknown' || status === 'running'
            && (stopRequestedAt || Date.parse(recordedAt) >= Date.parse(leaseExpiresAt))));
        const { observation, reconcilerId } = reconciliation;
        check(!dispatched || observation.state !== 'not_dispatched');
        if (observation.state === 'running') dispatched = true;
        const ticket = { operationId, attempt, ownerId, leaseExpiresAt, confirmedAt, stopRequestedAt,
          expectedItemRevision: revision };
        check(isDeepStrictEqual(operation, reconciliationOperation(ticket, observation, reconcilerId, recordedAt)));
        status = recoveryStatus(observation.state, stopRequestedAt);
        if (status === 'submitted') {
          check(observation.state === 'completed' && submission);
          recoveredSubmission = { recordedAt, evidenceHash: observation.evidenceHash };
        } else if (status !== 'unknown') exits.add(operation);
        lastTime = Date.parse(recordedAt);
        revision++;
      }
      if (recovering) {
        check(isDeepStrictEqual(issue, status === 'failed' ? recoveryFailure(log[index - 1]!.recordedAt) : undefined));
        check(status === 'pending' || row.workerAttempts.at(-1) === entry || log[index]?.kind === 'item-resume');
      }
      if (status === 'unknown') check(row.workerAttempts.at(-1) === entry);
      if (submission !== undefined) {
        const operation = log[index++];
        const { recordedAt } = submission;
        check(confirmedAt && operation && Date.parse(recordedAt) >= lastTime
          && (recoveredSubmission
            ? recordedAt === recoveredSubmission.recordedAt && operation.payloadHash === recoveredSubmission.evidenceHash
            : status === 'running' && Date.parse(recordedAt) < Date.parse(leaseExpiresAt)));
        const receipt = verifyStandaloneItemReceipt(submission.receipt, attempt, operation.payloadHash);
        check(isDeepStrictEqual(submission, submittedGroup(receipt, recordedAt))
          && isDeepStrictEqual(operation, submitOperation(attempt, recordedAt, receipt.evidenceHash)));
        exits.add(operation);
        status = 'submitted';
        revision++;
      }
      while (log[index]?.kind === 'item-resume') {
        const operation = log[index++]!;
        const data = operation.resumption;
        check(!legacy && data && issue?.stopped && Date.parse(operation.recordedAt) >= lastTime
          && (status === 'failed' && data.action === 'retryItem' || status === 'needs_input' && data.action === 'supplementItem')
          && isDeepStrictEqual(operation, resumeOperation(attempt, operation.operationId, revision,
            data.action, data.supplement, operation.recordedAt)));
        resumed = true;
        revision++;
        if (log[index]?.kind !== 'item-resume-revoked') {
          status = 'pending';
          break;
        }
        const revoked = log[index++]!;
        lastTime = Date.parse(revoked.recordedAt);
        check(lastTime >= Date.parse(operation.recordedAt)
          && isDeepStrictEqual(revoked, revokedResumeOperation(operation, revoked.recordedAt)));
        revision++;
      }
    }
    check(index === log.length && row.revision === revision && row.status === status);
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
function matchingAttempt(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, toolName: string,
) {
  const parent = ledger.workItems.find(item => item.id === claim.workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === claim.itemId);
  const entry = row?.workerAttempts?.at(-1);
  if (!parent || !row || !entry || entry.toolName !== toolName
    || ledger.status !== 'running'
    || parent.status !== 'running'
    || !parent.dependsOn.every(id => ledger.workItems.some(item => item.id === id && item.status === 'completed'))
    || !isDeepStrictEqual(claimOf(ledger, row, entry), claim)) return null;
  const attempt = standaloneItemAttempt(ledger, claim, entry.expectedSessionId, entry.toolName, row.ordinal);
  return { parent, row, entry, attempt };
}

function ownedItem(ledger: StandaloneRunLedger, claim: StandaloneItemClaim, owner: ItemOwner) {
  const selected = matchingAttempt(ledger, claim, owner.toolName);
  return ledger.stopRequestedAt === undefined && selected?.entry.ownerId === owner.ownerId ? selected : null;
}

function withinLease(entry: StandaloneBatchItemAttempt, now: Date) {
  return Date.parse(entry.confirmedAt ?? entry.claimedAt) <= now.getTime()
    && Date.parse(entry.renewals?.at(-1)?.renewedAt ?? entry.claimedAt) <= now.getTime()
    && now.getTime() < Date.parse(entry.leaseExpiresAt);
}

function isLive(row: StandaloneBatchItem, entry: StandaloneBatchItemAttempt, now: Date) {
  return row.status === 'running' && row.revision === entry.itemRevision
    && withinLease(entry, now);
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
  check(selected?.entry.confirmedAt && (selected.entry.submission
    ? withinLease(selected.entry, now) : isLive(selected.row, selected.entry, now)));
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
  // Replacing a generation invalidates the outstanding review in the same snapshot.
  const superseded = parent.status === 'waiting_hitl' && operations[0]?.kind === 'item-claim';
  check(parent.status === 'running' || superseded);
  const updated = {
    ...parent, revision: parent.revision + operations.length, batch: { ...parent.batch, items },
    ...(superseded ? { status: 'running' as const, machineReceipt: undefined, workerReceipt: undefined } : {}),
  };
  return {
    ...ledger, revision: ledger.revision + operations.length, operations: [...ledger.operations, ...operations],
    workItems: ledger.workItems.map(item => item === parent ? updated : item),
  };
}

function updateAttempt(
  ledger: StandaloneRunLedger, { parent, row, entry }: NonNullable<ReturnType<typeof ownedItem>>,
  next: StandaloneBatchItemAttempt, status: StandaloneBatchItem['status'], ...operations: StandaloneRunOperation[]
) {
  check(parent.batch && row.workerAttempts);
  const updated = {
    ...row, status, revision: row.revision + (operations[0]?.kind === 'item-confirm' ? 0 : operations.length),
    workerAttempts: row.workerAttempts.map(value => value === entry ? next : value),
  };
  const items = parent.batch.items.map(item => item === row ? updated : item);
  if (operations.length) return appendItemChanges(ledger, parent, items, operations);
  const renewed = { ...parent, batch: { ...parent.batch, items } };
  return { ...ledger, workItems: ledger.workItems.map(item => item === parent ? renewed : item) };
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
  check(selected && withinLease(selected.entry, now));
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
  receipt: StandaloneItemReceipt, recordedAt: string, recovery?: StandaloneRunOperation,
): StandaloneRunLedger {
  const { entry, attempt } = selected;
  const operation = submitOperation(attempt, recordedAt, receipt.evidenceHash);
  check(!entry.submission && (!entry.issue || recovery && entry.issue.status === 'unknown'));
  const submission = submittedGroup(receipt, recordedAt);
  const next = recovery ? resolvedEntry(entry) : entry;
  const operations = recovery ? [recovery, operation] : [operation];
  return updateAttempt(ledger, selected, { ...next, submission }, 'submitted', ...operations);
}

export function renewItemLease(
  ledger: StandaloneRunLedger, request: StandaloneItemRenewalRequest, owner: ItemOwner, now: Date,
) {
  const { claim, operationId } = request;
  const selected = ownedItem(ledger, claim, owner);
  check(selected && isLive(selected.row, selected.entry, now));
  const { entry, attempt } = selected;
  if (entry.renewals?.some(r => r.operationId === operationId)) return ledger;
  check(!selected.parent.batch!.items.some(row => row.workerAttempts?.some(value =>
    value.renewals?.some(r => r.operationId === operationId))));
  const { leaseExpiresAt, renewal } = extendLease(attempt, entry, operationId, now);
  return updateAttempt(ledger, selected, {
    ...entry, leaseExpiresAt, renewals: [...(entry.renewals ?? []), renewal],
  }, 'running');
}

function resolvedEntry(entry: StandaloneBatchItemAttempt): StandaloneBatchItemAttempt {
  const { issue, ...rest } = entry;
  if (!issue) return rest;
  check(issue.status === 'unknown');
  return { ...rest, interruption: issue };
}

/** Same request after a lost acknowledgement, even if a successor has since been claimed. */
export function replayReconciliation(
  ledger: StandaloneRunLedger, request: StandaloneItemReconciliationRequest, toolName: string,
) {
  const { claim, operationId, expectedItemRevision } = request;
  const previous = ledger.operations.find(op => op.operationId === operationId);
  if (!previous) return;
  const parent = ledger.workItems.find(item => item.id === claim.workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === claim.itemId);
  const entry = row?.workerAttempts?.find(item => item.attemptId === claim.attemptId);
  check(previous.kind === 'item-reconcile' && previous.reconciliation?.expectedItemRevision === expectedItemRevision
    && previous.workItemId === claim.workItemId && previous.itemId === claim.itemId
    && previous.workerAttemptId === claim.attemptId && row && entry?.toolName === toolName
    && isDeepStrictEqual(claimOf(ledger, row, entry), claim));
  return previous.reconciliation.observation;
}

/** The read ticket is never a Worker credential. A competing operation invalidates it by advancing this row. */
export function openReconciliation(
  ledger: StandaloneRunLedger, request: StandaloneItemReconciliationRequest, toolName: string, now: Date,
) {
  const { claim, operationId, expectedItemRevision } = request;
  const selected = matchingAttempt(ledger, claim, toolName);
  if (!selected || selected.row.revision !== expectedItemRevision) {
    throw new CollaborationMutationConflictError('核对尝试或子项版本已变更');
  }
  const { attempt, row, entry } = selected;
  const { ownerId, leaseExpiresAt, confirmedAt } = entry;
  const { stopRequestedAt } = ledger;
  check(!stopRequestedAt || ledger.operations.some(op => op.kind === 'batch-stop'));
  check(row.status === 'unknown' || row.status === 'running' && (stopRequestedAt || now.getTime() >= Date.parse(leaseExpiresAt)));
  const ticket: StandaloneItemRecoveryTicket = Object.freeze({
    operationId, attempt, ownerId, leaseExpiresAt, confirmedAt, expectedItemRevision, stopRequestedAt,
  });
  return { selected, ticket };
}

export function commitReconciliation(
  ledger: StandaloneRunLedger, selected: NonNullable<ReturnType<typeof matchingAttempt>>,
  ticket: StandaloneItemRecoveryTicket, proof: StandaloneItemObservation, hostId: string,
  now: Date, receipt?: StandaloneItemReceipt,
): StandaloneRunLedger {
  const recordedAt = now.toISOString();
  const operation = reconciliationOperation(ticket, proof, hostId, recordedAt);
  const status = recoveryStatus(proof.state, ledger.stopRequestedAt);
  if (status === 'submitted') {
    check(receipt && proof.state === 'completed' && receipt.evidenceHash === proof.evidenceHash);
    return appendStandaloneItemResult(ledger, selected, receipt, recordedAt, operation);
  }
  const next = resolvedEntry(selected.entry);
  return updateAttempt(ledger, selected, status === 'failed' ? { ...next, issue: recoveryFailure(recordedAt) } : next,
    status, operation);
}
