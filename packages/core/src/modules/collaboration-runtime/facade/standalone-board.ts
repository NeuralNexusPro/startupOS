import { createHash } from 'node:crypto';
import {
  getPublishedAgentCollaboration, normalizeBoardRequest, prepareBoardRunBinding, readBoardRequestIndex,
  readAgentCollaborationRunBinding, type BoardAgents, type BoardLaunchRequest, type CollaborationExecutionCapabilities,
} from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import type { CollaborationExecutionStore } from './contract-execution';
import { FileCollaborationMutationLock } from './contract-execution-lock';
import { batchDependencies, firstClaimId, readyCollection } from './standalone-batch-handoff';
import { CollaborationMutationConflictError } from './contract-execution-shared';
import { claimOf } from './standalone-item-ledger';
import { cancellationRequest, reconciliationRequest, type StandaloneItemReconciliationRequest } from './standalone-item-recovery';
import { locatorSchema } from './standalone-item-schema';
import { executeStandaloneWorkItem, notifyStandaloneReview, type StandaloneRunExecutionPorts } from './standalone-run-executor';
import { assertStandaloneExecutionSupported, type StandaloneRunLedger } from './standalone-work-item-plan';

/** Accept one board message without waiting for any model call. */
export async function launchStandaloneBoardRun(
  store: CollaborationExecutionStore, request: BoardLaunchRequest, root = getDataRoot(), agents?: BoardAgents,
  capabilities?: CollaborationExecutionCapabilities,
): Promise<{ ledger: StandaloneRunLedger; replayed: boolean }> {
  const input = normalizeBoardRequest(request);
  // Reject before even opening the launch lock. Binding creation/recovery rechecks under lock.
  const published = await getPublishedAgentCollaboration(input.definitionId, input.version, root);
  if (published) assertStandaloneExecutionSupported(published.deliveries, capabilities);
  return new FileCollaborationMutationLock(root).withLock(`launch-${input.requestId}`, async () => {
    const { binding, replayed } = await prepareBoardRunBinding(input, root, agents, capabilities);
    const ledger = await store.createStandaloneRunLedger(binding.scope.definitionId, binding.runId, capabilities);
    return { ledger, replayed };
  });
}

/** Interrupted initialization is resumed only by resubmitting the same request, never by reading it. */
export async function findStandaloneBoardRun(
  store: CollaborationExecutionStore, requestId: string, root = getDataRoot(),
): Promise<StandaloneRunLedger | null> {
  const index = await readBoardRequestIndex(requestId, root);
  if (!index || !await readAgentCollaborationRunBinding(index.definitionId, index.runId, root)) return null;
  try { return await store.inspectStandaloneRun(index.definitionId, index.runId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Drive only unattempted, ready work. Failure, rework and lease recovery require explicit intervention. */
export async function advanceStandaloneBoardRun(
  store: CollaborationExecutionStore, input: { definitionId: string; runId: string },
  root = getDataRoot(), ports?: StandaloneRunExecutionPorts, shutdown = store.standaloneShutdown,
): Promise<StandaloneRunLedger> {
  const { definitionId, runId } = input;
  while (true) {
    const { binding, ledger } = await store.inspectStandaloneRunForExecution(definitionId, runId);
    if (!binding.boardRequest) throw new Error('仅看板发起的任务支持自动推进');
    if (shutdown?.aborted || ledger.stopRequestedAt !== undefined) return ledger;
    const done = new Set(ledger.workItems.filter(item => item.status === 'completed').map(item => item.id));
    const ready = ledger.workItems.find(item => item.execution?.mode === 'forEach'
      ? item.status === 'running' && readyCollection(ledger, item)
      : item.status === 'pending' && item.dependsOn.every(id => done.has(id)));
    if (!ready) return ledger;
    try {
      if (ready.execution?.mode === 'forEach') {
        const result = await store.finalizeStandaloneBatch({ definitionId, runId, workItemId: ready.id });
        if (result.submitted) {
          const step = binding.plan.levels.flat().find(entry => entry.deliveryId === ready.deliveryId)!;
          await notifyStandaloneReview(root, result.ledger, ready.id, step.artifactName);
        }
        if (result.ledger.revision === ledger.revision) return result.ledger;
        continue;
      }
      const operationId = firstClaimId(ledger, ready);
      const after = await executeStandaloneWorkItem(store, {
        definitionId, runId, workItemId: ready.id, operationId, pendingRevision: ready.revision,
      }, root, ports, shutdown);
      if (shutdown?.aborted) return after;
      if (after.revision === ledger.revision) throw new Error('协作任务未推进，请核对执行记录');
    } catch (error) {
      const current = await store.inspectStandaloneRun(definitionId, runId);
      if (shutdown?.aborted && error === shutdown.reason) return current;
      // A failed delivery is recorded as revision. Continue other independent branches.
      if (current.revision === ledger.revision) throw error;
    }
  }
}

/** External commands identify the attempt but never supply dispatch credentials, observations or files. */
const summaryRetry = cancellationRequest.extend({
  workItemId: locatorSchema.shape.workItemId, expectedWorkItemRevision: reconciliationRequest.shape.expectedItemRevision,
});
export type StandaloneSummaryRetryRequest = Readonly<Required<ReturnType<typeof summaryRetry.parse>>>;

/** A versioned, explicit retry of one failed downstream only. Never wake or enqueue its parents. */
export async function retryStandaloneBatchSummary(
  store: CollaborationExecutionStore, input: StandaloneSummaryRetryRequest,
  root = getDataRoot(), ports?: StandaloneRunExecutionPorts,
): Promise<StandaloneRunLedger> {
  const request = summaryRetry.parse(input) as StandaloneSummaryRetryRequest;
  const { operationId, workItemId, expectedRunRevision, expectedWorkItemRevision } = request;
  const inspect = () => inspectBoardBatch(store, request);
  const before = await inspect();
  const item = before.workItems.find(entry => entry.id === workItemId);
  if (!item || item.execution?.mode === 'forEach' || !batchDependencies(before, item).length) {
    throw new Error('仅可重试整批下游交付');
  }
  const replayed = (ledger: StandaloneRunLedger) => {
    const index = ledger.operations.findIndex(op => op.operationId === operationId);
    if (index < 0) return false;
    const op = ledger.operations[index]!;
    if (index !== expectedRunRevision || !expectedWorkItemRevision || op.kind !== 'claim'
      || !op.handoffHash || op.workItemId !== workItemId
      || ledger.operations.slice(0, index).filter(entry => entry.workItemId === workItemId).length !== expectedWorkItemRevision) {
      throw new CollaborationMutationConflictError('汇总重试操作与已有记录冲突');
    }
    return true;
  };
  if (replayed(before)) return before;
  if (before.stopRequestedAt || item.status !== 'revision' || before.revision !== expectedRunRevision
    || item.revision !== expectedWorkItemRevision) throw new CollaborationMutationConflictError('汇总状态或版本已变更');
  try {
    return await executeStandaloneWorkItem(store, { ...request, retrySummary: true }, root, ports);
  } catch (error) {
    const latest = await inspect();
    if (replayed(latest)) return latest;
    throw error;
  }
}

export const recoveryTarget = cancellationRequest.omit({ expectedRunRevision: true });
const boardReconciliation = locatorSchema.extend(reconciliationRequest.pick({
  operationId: true, expectedItemRevision: true,
}).shape);

export type StandaloneBoardRecoveryRequest = Readonly<Required<ReturnType<typeof recoveryTarget.parse>>>;
export type StandaloneBoardReconciliationRequest = Readonly<Required<ReturnType<typeof boardReconciliation.parse>>>;

export async function inspectBoardBatch(
  store: CollaborationExecutionStore, { definitionId, runId }: { definitionId: string; runId: string },
) {
  const { ledger, binding } = await store.inspectStandaloneRunForExecution(definitionId, runId);
  if (!binding.boardRequest || !ledger.workItems.some(item => item.execution?.mode === 'forEach')) {
    throw new Error('仅支持看板发起的逐项协作');
  }
  return ledger;
}

export async function reconcileStandaloneBoardItem(
  store: CollaborationExecutionStore, input: StandaloneBoardReconciliationRequest,
) {
  const request = boardReconciliation.parse(input) as StandaloneBoardReconciliationRequest;
  const ledger = await inspectBoardBatch(store, request);
  const row = ledger.workItems.find(item => item.id === request.workItemId)?.batch?.items
    .find(item => item.itemId === request.itemId);
  // Even a historical generation may have an idempotent receipt. The store alone can accept replay.
  const entry = row?.workerAttempts?.find(attempt => attempt.attemptId === request.attemptId);
  if (!row || !entry) throw new Error('待核对的原始尝试不存在');
  return store.reconcileStandaloneItem({
    claim: claimOf(ledger, row, entry), operationId: request.operationId, expectedItemRevision: request.expectedItemRevision,
  });
}

/** Startup and post-stop sweep. Never revive a lease or grant dispatch rights from a persisted row. */
export function recoveryCommands(
  ledger: StandaloneRunLedger, input: StandaloneBoardRecoveryRequest, now: Date, stopping = false,
) {
  const { definitionId, runId, operationId } = input;
  if (definitionId !== ledger.scope.definitionId || runId !== ledger.runId) throw new Error('核对范围不一致');
  const prior = new Set(ledger.operations.map(op => op.operationId));
  const commands: StandaloneItemReconciliationRequest[] = [];
  for (const parent of ledger.workItems) {
    for (const row of parent.batch?.items ?? []) {
      const entry = row.workerAttempts?.at(-1);
      if (!entry || !(row.status === 'unknown' || row.status === 'running'
        && (ledger.stopRequestedAt || Date.parse(entry.leaseExpiresAt) <= now.getTime()))) continue;
      const id = 'inspect-' + createHash('sha256').update(JSON.stringify([
        stopping ? 'stop' : 'recover', definitionId, runId, operationId, entry.claimOperationId,
        stopping ? ledger.stopRequestedAt : undefined,
      ])).digest('hex');
      if (!prior.has(id)) commands.push({
        claim: claimOf(ledger, row, entry), expectedItemRevision: row.revision, operationId: id,
      });
    }
  }
  return commands;
}
