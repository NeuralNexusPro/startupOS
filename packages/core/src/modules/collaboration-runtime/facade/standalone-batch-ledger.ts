import { isDeepStrictEqual } from 'node:util';
import { isPathCollection, type BoardAttachment } from '../../../lib/features/agent-collaboration';

import { isCapturedStandaloneBatchReceipt } from './standalone-agent-worker';
import { batchDecisionHash, verifyCollections, verifyHandoffClaims } from './standalone-batch-handoff';
import { hashJson } from './standalone-item-receipt';
import { verifyBatchStop } from './standalone-item-recovery';
import { verifyStandaloneItemHistory } from './standalone-item-ledger';
import {
  batchWorkerReceipt, boardSelectionDigest, standaloneBatchEvidence, verifyStandaloneBatchReceipt, type StandaloneBatchReceipt,
} from './standalone-batch-manifest';

import type {
  StandaloneBatch, StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkItemState,
} from './standalone-work-item-plan';

type Owner = NonNullable<StandaloneRunOperation['batchOwner']>;

function check(value: unknown): asserts value {
  if (!value) throw new Error('分发清单与账本、执行尝试或验收记录不一致');
}

export function isBatchDispatcher(ledger: StandaloneRunLedger, workItemId: string): boolean {
  return ledger.workItems.some(item => item.execution?.mode === 'forEach'
    && item.dependsOn.length === 1 && item.dependsOn[0] === workItemId);
}

function verifyBatchMode(receipt: StandaloneBatchReceipt, artifactPath?: string) {
  const pathMode = isPathCollection(artifactPath);
  check(pathMode === (receipt.source.toolCallId === `paths-${receipt.source.sessionId}`));
  check(pathMode === receipt.source.input.ref.startsWith('paths-'));
  if (pathMode) {
    check(receipt.source.input.kind === 'directory' && !receipt.manifest.exclusions.length);
  }
  return pathMode;
}

/** Live capture checks source keys. On replay the signed-off manifest and its evidence are
 * checked separately. Each skipped upload must consume one explicit exclusion of that name. */
export function verifyBoardManifest(
  receipt: StandaloneBatchReceipt, attachments?: readonly BoardAttachment[], artifactPath?: string,
) {
  // Only the frozen path contract permits a different number of outputs than original uploads.
  if (!attachments || verifyBatchMode(receipt, artifactPath)) return;
  const { entries, exclusions } = receipt.manifest;
  if (receipt.source.input.kind !== 'attachment' || !entries.length || entries.length + exclusions.length !== attachments.length) {
    throw new TypeError('分发清单未完整核对本次所选附件');
  }
  const excluded = new Map<string, number>();
  for (const { displayName, reason } of exclusions) {
    if (!reason.trim()) throw new TypeError('清单缺少排除原因');
    excluded.set(displayName, (excluded.get(displayName) ?? 0) + 1);
  }
  let index = 0;
  for (const { name, sha256 } of attachments) {
    const next = entries[index];
    if (next?.displayName === name && next.digest === sha256) {
      index++;
      continue;
    }
    const count = excluded.get(name);
    if (!count) throw new TypeError('分发清单与本次所选附件或顺序不一致');
    excluded.set(name, count - 1);
  }
  if (index !== entries.length) throw new TypeError('分发清单缺少有效附件');
}

/** A retry targets a failed delivery. Per-item parents have separate, attempt-scoped commands. */
export function canRetryBatchTask(ledger: StandaloneRunLedger, item: StandaloneWorkItemState): boolean {
  return !ledger.stopRequestedAt && item.execution?.mode !== 'forEach' && item.status === 'revision'
    && item.dependsOn.every(id => ledger.workItems.some(parent => parent.id === id && parent.status === 'completed'));
}

/** Dispatcher and forEach paths belong to internal manifests, even before the batch exists. */
export function hasStandaloneFileDelivery(ledger: StandaloneRunLedger, item: StandaloneWorkItemState): boolean {
  return !!item.artifactPath && item.execution?.mode !== 'forEach' && !isBatchDispatcher(ledger, item.id);
}

function verifiedReceipt(
  runId: string, item: StandaloneWorkItemState, claim: StandaloneRunOperation,
  value: unknown, evidenceHash: string,
): StandaloneBatchReceipt {
  const attempt = item.workerAttempts?.find(entry => entry.claimOperationId === claim.operationId);
  check(claim.batchOwner && attempt?.confirmedAt && !attempt.failureReason);
  const receipt = verifyStandaloneBatchReceipt(value, {
    runId, workItemId: item.id, assignedAgentId: item.assignedAgentId, userId: claim.batchOwner.userId,
    claimOperationId: claim.operationId, attemptId: attempt.attemptId,
    sessionId: attempt.expectedSessionId, evidenceHash,
  });
  check(receipt.source.toolName === claim.batchOwner.toolName);
  verifyBatchMode(receipt, item.artifactPath);
  return receipt;
}

/** The live capability is consumed only on first admission. JSON is never a substitute. */
export function acceptBatchSubmission(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState, input: {
    batchReceipt?: StandaloneBatchReceipt; claimOperationId: string; operationId: string;
    evidenceText?: string; payloadHash: string; workerSessionId?: string;
  }, now: Date, attachments?: readonly BoardAttachment[],
): StandaloneBatchReceipt {
  const template = isPathCollection(item.artifactPath) ? item.artifactPath : undefined;
  if (!isCapturedStandaloneBatchReceipt(input.batchReceipt, attachments && boardSelectionDigest(attachments), template)) {
    throw new Error('缺少可信分发工具回执');
  }
  const claim = ledger.operations.find(op => op.operationId === input.claimOperationId);
  check(claim?.workItemId === item.id && claim.kind === 'claim' && item.claimOperationId === input.claimOperationId
    && item.status === 'running' && item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) > now.getTime());
  const receipt = verifiedReceipt(ledger.runId, item, claim, input.batchReceipt, input.payloadHash);
  check(input.operationId === `${claim.operationId}:submit` && input.workerSessionId === receipt.source.sessionId
    && input.evidenceText === standaloneBatchEvidence(receipt));
  for (const op of ledger.operations) {
    if (op.workItemId === item.id && op.batchReceipt?.manifest.batchId === receipt.manifest.batchId
      && op.batchReceipt.manifestDigest !== receipt.manifestDigest) throw new Error('同一批次不能替换清单');
  }
  return receipt;
}

function frozenBatch(
  runId: string, workItemId: string, submissionId: string, receipt: StandaloneBatchReceipt,
): StandaloneBatch {
  const { source, manifestDigest, manifest: { batchId, schemaVersion, entries, exclusions } } = receipt;
  return {
    submissionId, source, manifestDigest, schemaVersion, batchId, exclusions,
    items: entries.map((entry, index) => ({
      sourceKey: entry.sourceKey, displayName: entry.displayName, inputRef: entry.inputRef, digest: entry.digest,
      runId, workItemId, ordinal: index + 1, status: 'pending', revision: 0,
      itemId: `item-${hashJson([runId, workItemId, manifestDigest, entry.sourceKey])}`,
    })),
  };
}

function materialization(
  workItemId: string, receipt: StandaloneBatchReceipt, accepted: StandaloneRunOperation,
): StandaloneRunOperation {
  const payloadHash = hashJson([workItemId, receipt.evidenceHash, accepted.operationId, accepted.payloadHash]);
  return { workItemId, kind: 'materialize', operationId: `materialize-${payloadHash}`, payloadHash,
    recordedAt: accepted.recordedAt };
}

/** Append to the same snapshot as submit/approve, before its single atomic rename. */
export function materializeAcceptedBatch(
  ledger: StandaloneRunLedger, sourceId: string, receipt: StandaloneBatchReceipt,
): StandaloneRunLedger {
  const accepted = ledger.operations.at(-1);
  const source = ledger.workItems.find(item => item.id === sourceId);
  check(accepted?.workItemId === sourceId && source?.status === 'completed' && source.machineReceipt
    && source.workerReceipt?.evidenceHash === receipt.evidenceHash);
  const submissionId = source.machineReceipt.operationId;
  const operations = [...ledger.operations];
  const workItems = ledger.workItems.map(item => {
    if (item.execution?.mode !== 'forEach' || item.dependsOn[0] !== source.id) return item;
    check(item.dependsOn.length === 1 && item.status === 'pending' && item.revision === 0 && !item.batch);
    const operation = materialization(item.id, receipt, accepted);
    check(!operations.some(op => op.operationId === operation.operationId));
    operations.push(operation);
    return { ...item, revision: 1, status: 'running' as const,
      batch: frozenBatch(ledger.runId, item.id, submissionId, receipt) };
  });
  check(operations.length > ledger.operations.length);
  return { ...ledger, revision: operations.length, workItems, operations };
}

export interface BatchDelivery {
  readonly item: StandaloneWorkItemState;
  readonly receipt: StandaloneBatchReceipt;
}

/** Validate the operation history even when a later attempt superseded a rejected submission. */
function verifyDispatcher(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState, operations: StandaloneRunOperation[],
  owner?: Owner,
): BatchDelivery | undefined {
  let claim: StandaloneRunOperation | undefined;
  let submit: StandaloneRunOperation | undefined;
  let decision: StandaloneRunOperation | undefined;
  let receipt: StandaloneBatchReceipt | undefined;
  const digests = new Map<string, string>();
  for (const op of operations) {
    if (op.kind === 'claim') {
      if (submit) check(decision?.batchDecision && decision.batchDecision.decision !== 'approve');
      check(op.batchOwner && op.workerAttemptId && typeof op.batchOwner.toolName === 'string'
        && typeof op.batchOwner.userId === 'string' && Object.keys(op.batchOwner).length === 2
        && (!owner || isDeepStrictEqual(op.batchOwner, owner)));
      claim = op;
      submit = undefined;
      decision = undefined;
      receipt = undefined;
    } else if (op.kind === 'submit') {
      check(claim && op.batchReceipt && !op.artifact && op.operationId === `${claim.operationId}:submit`);
      const evidenceHash = item.machineReceipt?.operationId === op.operationId
        ? item.workerReceipt?.evidenceHash : op.batchReceipt.evidenceHash;
      check(evidenceHash);
      receipt = verifiedReceipt(ledger.runId, item, claim, op.batchReceipt, evidenceHash);
      check(op.payloadHash === hashJson({
        claimOperationId: claim.operationId, payloadHash: receipt.evidenceHash,
        evidenceText: standaloneBatchEvidence(receipt), workerSessionId: receipt.source.sessionId,
      }));
      const previous = digests.get(receipt.manifest.batchId);
      check(!previous || previous === receipt.manifestDigest);
      digests.set(receipt.manifest.batchId, receipt.manifestDigest);
      submit = op;
    } else if (op.kind === 'decision') {
      check(receipt && item.requiresHitl && item.approverName && op.batchDecision
        && typeof op.batchDecision.payloadHash === 'string' && op.batchDecision.payloadHash.trim()
        && (op.batchDecision.note === undefined || typeof op.batchDecision.note === 'string')
        && ['approve', 'reject', 'revise'].includes(op.batchDecision.decision)
        && op.payloadHash === batchDecisionHash(op.batchDecision, item.approverName, receipt.evidenceHash));
      decision = op;
    }
  }
  check(claim && claim.operationId === item.claimOperationId);
  if (!receipt || !submit) {
    check(!item.machineReceipt && !item.workerReceipt && !item.approvalReceipt
      && item.status === (operations.at(-1)?.kind === 'failure' ? 'revision' : 'running'));
    return undefined;
  }
  check(!item.leaseExpiresAt && !item.failureReason
    && isDeepStrictEqual(item.workerReceipt, batchWorkerReceipt(receipt))
    && isDeepStrictEqual(item.machineReceipt, {
      operationId: submit.operationId, checkedAt: submit.recordedAt, status: item.requiresHitl ? 'pending_hitl' : 'accepted',
    }));
  if (decision?.batchDecision) {
    const { decision: verdict, note } = decision.batchDecision;
    check(isDeepStrictEqual(item.approvalReceipt, {
      operationId: decision.operationId, decision: verdict, approverName: item.approverName,
      decidedAt: decision.recordedAt, ...(note === undefined ? {} : { note }),
    }) && item.status === (verdict === 'approve' ? 'completed' : 'revision'));
  } else {
    check(!item.approvalReceipt && item.status === (item.requiresHitl ? 'waiting_hitl' : 'completed'));
  }
  if (item.status === 'completed') {
    const accepted = decision ?? submit;
    let index = ledger.operations.indexOf(accepted);
    for (const target of ledger.workItems) {
      if (target.execution?.mode !== 'forEach' || target.dependsOn[0] !== item.id) continue;
      check(isDeepStrictEqual(ledger.operations[++index], materialization(target.id, receipt, accepted)));
      // Strip only fields independently replayed against child operations below.
      check(target.batch && Array.isArray(target.batch.items));
      const items = target.batch.items.map(({ workerAttempts: _attempts, ...row }) =>
        ({ ...row, status: 'pending', revision: 0 }));
      check(isDeepStrictEqual({ ...target.batch, items }, frozenBatch(ledger.runId, target.id, submit.operationId, receipt)));
    }
  }
  return { item, receipt };
}

/** Re-derive every dynamic field after the complete static plan and ACB.6 replay have passed. */
export function verifyStandaloneBatches(ledger: StandaloneRunLedger, owner?: Owner): BatchDelivery[] {
  verifyBatchStop(ledger, owner?.userId);
  const groups = new Map(ledger.workItems.map(item => [item.id, [] as StandaloneRunOperation[]]));
  const dispatchers = new Set(ledger.workItems.filter(i => i.execution?.mode === 'forEach').map(i => i.dependsOn[0]));
  const parents = new Set(ledger.workItems.filter(i => i.execution?.mode === 'forEach').map(i => i.id));
  if (parents.size) check((ledger.status === 'completed') === ledger.workItems.every(i => i.status === 'completed'));
  for (const op of ledger.operations) {
    if (op.kind === 'batch-stop') continue;
    check(!parents.has(op.workItemId) || op.handoffOutcome === undefined);
    check(op.batchOwner === undefined || op.batchOwner && op.kind === 'claim' && dispatchers.has(op.workItemId));
    check(op.batchReceipt === undefined || op.batchReceipt && op.kind === 'submit' && dispatchers.has(op.workItemId));
    check(op.batchDecision === undefined || op.batchDecision && op.kind === 'decision'
      && (dispatchers.has(op.workItemId) || parents.has(op.workItemId)));
    groups.get(op.workItemId)!.push(op);
  }
  const deliveries: BatchDelivery[] = [];
  for (const item of ledger.workItems) {
    const operations = groups.get(item.id)!;
    if (item.execution?.mode === 'forEach') {
      if (item.batch === undefined) {
        check(!operations.length && item.status === 'pending' && item.machineReceipt === undefined
          && item.workerReceipt === undefined && item.approvalReceipt === undefined
          && item.failureReason === undefined && item.leaseExpiresAt === undefined);
      } else {
        check(item.batch && operations[0]?.kind === 'materialize'
          && ledger.workItems.some(upstream => upstream.id === item.dependsOn[0] && upstream.status === 'completed'
            && upstream.workerAttempts && upstream.execution?.mode !== 'forEach'));
        verifyStandaloneItemHistory(ledger, item, operations.filter(op => op.itemId !== undefined));
        verifyCollections(ledger, item, operations.slice(1));
      }
    } else {
      check(item.batch === undefined);
      verifyHandoffClaims(ledger, item, operations);
      if (!dispatchers.has(item.id)) continue;
      // ACB.7 can inspect a pre-handshake upstream. It has no trusted receipt and can never seed a batch.
      if (!operations.length) {
        check(item.status === 'pending' && !item.workerReceipt && !item.approvalReceipt && !item.leaseExpiresAt);
        continue;
      }
      if (!item.workerAttempts && !operations.some(op => op.batchOwner || op.batchReceipt || op.batchDecision)) {
        check(!owner && !isPathCollection(item.artifactPath));
        continue;
      }
      check(ledger.status === 'running' || ledger.status === 'completed');
      const delivery = verifyDispatcher(ledger, item, operations, owner);
      if (delivery) deliveries.push(delivery);
    }
  }
  return deliveries;
}
