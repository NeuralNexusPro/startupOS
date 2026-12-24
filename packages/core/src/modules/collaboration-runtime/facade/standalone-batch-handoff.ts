import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { standaloneBatchCollection, type StandaloneBatchCollection } from './standalone-batch-collection';
import { collectionReceipt } from './standalone-batch-files';
import type {
  StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkItemState,
} from './standalone-work-item-plan';

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('整批交付与当前证据、验收或认领记录不一致');
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type Decision = NonNullable<StandaloneRunOperation['batchDecision']>;
export function batchDecisionHash(decision: Decision, approverName: string, evidenceHash: string): string {
  return hash([decision.payloadHash, approverName, decision.decision, decision.note, evidenceHash]);
}

/** Same payload as the existing board command. The caller must retain the reviewed snapshot. */
export function standaloneBatchDecisionPayloadHash(
  { decision, note }: Pick<Decision, 'decision' | 'note'>,
  evidenceHash: string,
): string {
  return hash({ decision, note, evidenceHash });
}

/** An older archive may contain a superseded reservation with no proof of exit. Keep it readable,
 * but do not treat the current submission as proof that the older generation stopped. */
export function readyCollection(ledger: StandaloneRunLedger, parent: StandaloneWorkItemState) {
  const collection = standaloneBatchCollection(ledger, parent.id);
  if (!collection || !parent.batch) return;
  const unstarted = new Set(ledger.operations.filter(op => op.workItemId === parent.id
    && op.reconciliation?.observation.state === 'not_dispatched').map(op => op.workerAttemptId));
  if (parent.batch.items.some(row => row.workerAttempts?.some(entry =>
    !entry.submission && !entry.issue?.stopped && !unstarted.has(entry.attemptId)))) return;
  return collection;
}

function collectionOperation(collection: StandaloneBatchCollection, recordedAt: string): StandaloneRunOperation {
  const { evidenceHash, manifest: { workItemId, roundId } } = collection;
  return {
    kind: 'collection', operationId: `collection-${roundId}`, workItemId, payloadHash: evidenceHash, recordedAt,
  };
}

/** No Worker, session, or lease is created for the parent. */
export function acceptCollection(
  current: StandaloneRunLedger, parent: StandaloneWorkItemState, collection: StandaloneBatchCollection,
  status: 'accepted' | 'pending_hitl', checkedAt: string,
): StandaloneRunLedger {
  const operation = collectionOperation(collection, checkedAt);
  check(!current.stopRequestedAt && parent.status === 'running' && parent.batch
    && !current.operations.some(op => op.operationId === operation.operationId));
  const workItems = current.workItems.map(item => item !== parent ? item : {
    ...item, revision: item.revision + 1, status: status === 'accepted' ? 'completed' as const : 'waiting_hitl' as const,
    machineReceipt: { operationId: operation.operationId, checkedAt, status },
    workerReceipt: collectionReceipt(collection),
  });
  return {
    ...current, workItems, revision: current.revision + 1, operations: [...current.operations, operation],
    status: workItems.every(item => item.status === 'completed') ? 'completed' : 'running',
  };
}

/** Replay against the submissions that actually preceded each check. A later stop must not erase history. */
export function verifyCollections(
  ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, operations: readonly StandaloneRunOperation[],
) {
  check(parent.batch && parent.workerAttempts === undefined && parent.claimOperationId === undefined
    && parent.failureReason === undefined && parent.leaseExpiresAt === undefined);
  const versions = new Map<string, number>();
  const submissions = new Map<string, string>();
  let latest: StandaloneRunOperation | undefined;
  let approval: StandaloneRunOperation | undefined;
  for (const op of operations) {
    if (op.itemId) {
      if (latest) {
        // A new generation can supersede an open review, never an accepted delivery.
        check(parent.requiresHitl && !approval && op.kind === 'item-claim');
        latest = undefined;
      }
      if (op.kind !== 'item-confirm') versions.set(op.itemId, (versions.get(op.itemId) ?? 0) + 1);
      if (op.kind === 'item-submit') submissions.set(op.itemId, op.workerAttemptId!);
      if (op.kind === 'item-claim') submissions.delete(op.itemId);
    } else if (op.kind === 'collection') {
      check(!latest);
      const items = parent.batch.items.map(row => {
        const entry = row.workerAttempts?.find(attempt => attempt.attemptId === submissions.get(row.itemId));
        check(entry?.submission);
        return { ...row, revision: versions.get(row.itemId)!, status: 'submitted' as const, workerAttempts: [entry] };
      });
      const snapshot = { ...parent, batch: { ...parent.batch, items } };
      const collection = standaloneBatchCollection({ ...ledger, stopRequestedAt: undefined, workItems: [snapshot] }, parent.id);
      check(collection && isDeepStrictEqual(op, collectionOperation(collection, op.recordedAt)));
      latest = op;
    } else {
      check(op.kind === 'decision' && latest && !approval && parent.requiresHitl && parent.approverName
        && op.batchDecision && op.batchDecision.payloadHash === standaloneBatchDecisionPayloadHash(op.batchDecision, latest.payloadHash));
      const { decision, note } = op.batchDecision;
      check(['approve', 'reject', 'revise'].includes(decision) && (note === undefined || typeof note === 'string')
        && op.payloadHash === batchDecisionHash(op.batchDecision, parent.approverName, latest.payloadHash)
        && isDeepStrictEqual(parent.approvalReceipt, {
          decision, approverName: parent.approverName, operationId: op.operationId, decidedAt: op.recordedAt,
          ...(note === undefined ? {} : { note }),
        }));
      approval = op;
    }
  }
  if (!latest) {
    check(parent.status === 'running' && !parent.machineReceipt && !parent.workerReceipt && !parent.approvalReceipt);
    return;
  }
  const current = readyCollection({ ...ledger, stopRequestedAt: undefined }, parent);
  check(current && isDeepStrictEqual(parent.workerReceipt, collectionReceipt(current))
    && isDeepStrictEqual(parent.machineReceipt, {
      operationId: latest.operationId, checkedAt: latest.recordedAt, status: parent.requiresHitl ? 'pending_hitl' : 'accepted',
    }));
  if (approval) check(parent.status === (approval.batchDecision!.decision === 'approve' ? 'completed' : 'revision'));
  else check(!parent.approvalReceipt && parent.status === (parent.requiresHitl ? 'waiting_hitl' : 'completed'));
}

export function batchDependencies(ledger: StandaloneRunLedger, item: StandaloneWorkItemState) {
  return ledger.workItems.filter(parent => parent.execution?.mode === 'forEach' && item.dependsOn.includes(parent.id));
}

/** The first claim and every explicit retry bind all accepted dependencies, in frozen edge order. */
export function handoffHash(ledger: StandaloneRunLedger, item: StandaloneWorkItemState): string | undefined {
  if (!batchDependencies(ledger, item).length) return;
  return hash([ledger.scope.definitionId, ledger.definitionVersion, ledger.runId, item.id, item.dependsOn.map(id => {
    const parent = ledger.workItems.find(candidate => candidate.id === id);
    check(parent?.status === 'completed' && parent.machineReceipt);
    return [id, parent.revision, parent.workerReceipt?.evidenceHash,
      parent.machineReceipt.operationId, parent.approvalReceipt?.operationId];
  })]);
}

export function firstClaimId(ledger: StandaloneRunLedger, item: StandaloneWorkItemState): string {
  const version = handoffHash(ledger, item);
  return 'advance-' + hash(version ? [ledger.runId, item.id, version] : [ledger.runId, item.id, item.revision]);
}

export function verifyHandoffClaims(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState, operations: readonly StandaloneRunOperation[],
) {
  if (!batchDependencies(ledger, item).length) {
    check(!operations.some(op => op.handoffHash !== undefined || op.handoffOutcome !== undefined));
    return;
  }
  if (!operations.length) {
    check(item.status === 'pending' && !item.workerReceipt && !item.approvalReceipt && !item.failureReason);
    return;
  }
  const first = operations[0]!;
  check(first.kind === 'claim' && first.operationId === firstClaimId(ledger, item));
  const prior = ledger.operations.slice(0, ledger.operations.indexOf(first));
  for (const id of item.dependsOn) {
    const parent = ledger.workItems.find(candidate => candidate.id === id)!;
    const accepted = parent.approvalReceipt ?? parent.machineReceipt;
    check(accepted && prior.some(op => op.workItemId === id && op.operationId === accepted.operationId)
      && !ledger.operations.slice(prior.length).some(op => op.workItemId === id && op.kind !== 'batch-stop'));
  }
  const version = handoffHash(ledger, item);
  for (const [index, op] of operations.entries()) {
    const previous = operations[index - 1];
    if (op.kind === 'claim') {
      check(op.workerAttemptId && op.handoffHash === version
        && (!previous || previous.kind === 'failure' || previous.handoffOutcome === 'revision'));
    } else if (op.kind === 'submit') {
      check(op.handoffOutcome === 'revision' || op.handoffOutcome === (item.requiresHitl ? 'waiting_hitl' : 'completed'));
    } else if (op.kind === 'decision') {
      check(previous?.handoffOutcome === 'waiting_hitl'
        && (op.handoffOutcome === 'completed' || op.handoffOutcome === 'revision'));
    }
  }
  const last = operations.at(-1)!;
  if (last.kind === 'failure') check(item.status === 'revision' && item.failureReason);
  if (last.kind === 'submit' || last.kind === 'decision') {
    const machine = item.machineReceipt;
    const decision = item.approvalReceipt;
    check(machine && item.status === last.handoffOutcome && !item.failureReason && !item.leaseExpiresAt);
    if (last.kind === 'decision') {
      check(machine.status === 'pending_hitl' && decision?.operationId === last.operationId
        && decision.approverName === item.approverName && decision.decidedAt === last.recordedAt
        && (decision.decision === 'approve') === (item.status === 'completed'));
    } else {
      check(!decision && machine.checkedAt === last.recordedAt && machine.status === (item.status === 'revision'
        ? 'rework' : item.requiresHitl ? 'pending_hitl' : 'accepted'));
    }
  }
}
