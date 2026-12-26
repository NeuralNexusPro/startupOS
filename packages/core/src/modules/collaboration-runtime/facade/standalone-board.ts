import { createHash } from 'node:crypto';
import {
  getPublishedAgentCollaboration, normalizeBoardRequest, prepareBoardRunBinding, readBoardRequestIndex,
  readAgentCollaborationRunBinding, type BoardAgents, type BoardLaunchRequest, type CollaborationExecutionCapabilities,
} from '../../../lib/features/agent-collaboration';
import { NotificationManager, NotificationType } from '../../../lib/integrations/pi-agent/notification-system';
import { getDataRoot } from '../../../lib/paths';
import type { CollaborationExecutionStore } from './contract-execution';
import { FileCollaborationMutationLock } from './contract-execution-lock';
import { firstClaimId, handoffHash, readyCollection } from './standalone-batch-handoff';
import { canRetryBatchTask } from './standalone-batch-ledger';
import { CollaborationMutationConflictError } from './contract-execution-shared';
import { claimOf } from './standalone-item-ledger';
import type { StandaloneItemClaim } from './standalone-item-receipt';
import { cancellationRequest, reconciliationRequest, type StandaloneItemReconciliationRequest } from './standalone-item-recovery';
import { availableItemAction, type StandaloneItemResumeRequest } from './standalone-item-resumption';
import { standaloneQueryStore, type StandaloneWorkerSessionAccess } from './standalone-worker-session';
import { locatorSchema } from './standalone-item-schema';
import { executeStandaloneWorkItem, notifyStandaloneReview, type StandaloneRunExecutionPorts } from './standalone-run-executor';
import {
  assertStandaloneExecutionSupported, type StandaloneBatchItem, type StandaloneItemIssue, type StandaloneRunLedger,
} from './standalone-work-item-plan';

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
const taskRetry = cancellationRequest.extend({
  workItemId: locatorSchema.shape.workItemId, expectedWorkItemRevision: reconciliationRequest.shape.expectedItemRevision,
});
export type StandaloneTaskRetryRequest = Readonly<Required<ReturnType<typeof taskRetry.parse>>>;

/** One explicit retry of a failed delivery, regardless of its position in the frozen plan. */
export async function retryStandaloneTask(
  store: CollaborationExecutionStore, input: StandaloneTaskRetryRequest,
  root = getDataRoot(), ports?: StandaloneRunExecutionPorts,
): Promise<StandaloneRunLedger> {
  const request = taskRetry.parse(input) as StandaloneTaskRetryRequest;
  const { operationId, workItemId, expectedRunRevision, expectedWorkItemRevision } = request;
  const inspect = () => inspectBoardBatch(store, request);
  const before = await inspect();
  const item = before.workItems.find(entry => entry.id === workItemId);
  if (!item || item.execution?.mode === 'forEach') {
    throw new CollaborationMutationConflictError('任务不存在或需要按项重试');
  }
  const replayed = (ledger: StandaloneRunLedger) => {
    const index = ledger.operations.findIndex(op => op.operationId === operationId);
    if (index < 0) return false;
    const op = ledger.operations[index]!;
    if (index !== expectedRunRevision || !expectedWorkItemRevision || op.kind !== 'claim'
      || op.workItemId !== workItemId || op.handoffHash !== handoffHash(ledger, item)
      || ledger.operations.slice(0, index).filter(entry => entry.workItemId === workItemId).length !== expectedWorkItemRevision) {
      throw new CollaborationMutationConflictError('任务重试操作与已有记录冲突');
    }
    return true;
  };
  if (replayed(before)) return before;
  if (!canRetryBatchTask(before, item) || before.revision !== expectedRunRevision
    || item.revision !== expectedWorkItemRevision) throw new CollaborationMutationConflictError('任务状态或版本已变更');
  try {
    return await executeStandaloneWorkItem(store, { ...request, retryTask: true }, root, ports);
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

const historyQuery = locatorSchema.omit({ attemptId: true });
export type StandaloneItemHistoryQuery = Readonly<Required<ReturnType<typeof historyQuery.parse>>>;
export interface StandaloneItemHistoryEntry {
  readonly attemptId: string;
  readonly status: Exclude<StandaloneBatchItem['status'], 'pending'> | 'not_dispatched';
  readonly confirmed: boolean;
  readonly reason?: string;
  readonly evidenceHash?: string;
  readonly resumedBy?: StandaloneItemResumeRequest['action'];
}

export type StandaloneItemHistoryResult =
  | { readonly status: 'unavailable' }
  | (StandaloneItemHistoryQuery & {
      readonly status: 'available';
      readonly ordinal: number;
      readonly itemRevision: number;
      readonly itemStatus: StandaloneBatchItem['status'];
      readonly stopped: boolean;
      readonly attemptId?: string;
      readonly executorMismatch?: true;
      readonly resumeAction?: StandaloneItemResumeRequest['action'];
      readonly attempts: readonly StandaloneItemHistoryEntry[];
    });

export function isStandaloneItemHistoryQuery(value: unknown): value is StandaloneItemHistoryQuery {
  return historyQuery.safeParse(value).success;
}

/** Public board diagnostics only. Never forward arbitrary host/legacy errors or supplementary data. */
function publicReason(issue: StandaloneItemIssue | undefined) {
  if (!issue) return;
  if (issue.status === 'unknown') return '尚未确认上一次执行是否结束';
  if (/^[\p{Script=Han}，。！？、（） ]{1,128}$/u.test(issue.reason)
    && !/密码|密钥|凭据|令牌|口令|会话/.test(issue.reason)) return issue.reason;
  return issue.status === 'failed' ? '本项执行失败' : '请补充本项资料';
}

const issueReminders = {
  supplementItem: { title: '待补料', hint: '打开任务看板，补充资料后继续本项。' },
  retryItem: { title: '执行失败', hint: '打开任务看板，核对原因后可单独重试。' },
  reconcile: { title: '待核对', hint: '尚未确认本次执行是否结束，请打开任务看板核对执行状态。' },
};

/** Only the execution host calls this after a committed issue or an authorized recovery.
 * A notice identifies an attempt. It grants no access and carries no inputs or tool output. */
export async function notifyStandaloneItemIssues(
  root: string, ledger: StandaloneRunLedger, userId: string,
  selected?: StandaloneItemClaim,
): Promise<void> {
  if (ledger.stopRequestedAt || ledger.status !== 'running') return;
  const { scope: { definitionId }, runId } = ledger;
  if (selected && (selected.definitionId !== definitionId || selected.runId !== runId)) return;
  for (const parent of ledger.workItems) {
    if (parent.status !== 'running' || !parent.batch || parent.batch.source.userId !== userId
      || (selected && selected.workItemId !== parent.id)) continue;
    for (const row of parent.batch.items) {
      if (selected && selected.itemId !== row.itemId) continue;
      const attempt = row.workerAttempts?.at(-1);
      if (!attempt || (selected && selected.attemptId !== attempt.attemptId)) continue;
      const action = row.status === 'unknown' ? 'reconcile' : availableItemAction(ledger, row);
      if (!action) continue;
      const batchItem = { workItemId: parent.id, itemId: row.itemId, attemptId: attempt.attemptId };
      const { title, hint } = issueReminders[action];
      const reason = action === 'reconcile' ? undefined : publicReason(attempt.issue);
      try {
        await new NotificationManager(root).createNotification(
          NotificationType.SYSTEM_MESSAGE,
          `协作任务 · 第 ${row.ordinal} 项${title}`,
          reason ? `${reason}\n${hint}` : hint,
          { source: 'agent-collaboration', kind: 'batch-item-issue', definitionId, runId, workItemId: parent.id,
            activationTarget: { entryType: 'agent-collaboration', entryId: definitionId, runId, batchItem } },
          { sessionId: runId, idempotencyKey: JSON.stringify(['batch-item-issue', definitionId, runId, batchItem, action]) },
        );
      } catch {
        // Notification delivery cannot reject an already committed result or retain a slot.
        console.warn('[agent-collaboration] 批次子项提醒写入失败，恢复运行时将重新核对');
      }
    }
  }
}

/** No registered execution host, profile scan, real session ID, grant or filesystem location is needed here.
 * Resolve a confirmed entry with readStandaloneWorkerSession and verify its evidence via readStandaloneItemResult. */
export async function readStandaloneItemHistory(
  access: StandaloneWorkerSessionAccess | undefined, input: StandaloneItemHistoryQuery, root = getDataRoot(),
  matchesExecutor?: (ledger: StandaloneRunLedger) => boolean,
): Promise<StandaloneItemHistoryResult> {
  const unavailable = { status: 'unavailable' } as const;
  try {
    const query = historyQuery.parse(input) as StandaloneItemHistoryQuery;
    const { definitionId, runId, workItemId, itemId } = query;
    if (!access?.userId || access.definitionId !== definitionId || access.runId !== runId) return unavailable;
    const { userId } = access;
    const { ledger, binding } = await standaloneQueryStore(root).inspectStandaloneRunWithBinding(definitionId, runId);
    const batch = ledger.workItems.find(item => item.id === workItemId)?.batch;
    const row = batch?.items.find(item => item.itemId === itemId);
    if (!binding.boardRequest || batch?.source.userId !== userId || !row) return unavailable;
    const operations = new Map(ledger.operations.filter(op => op.itemId === itemId).map(op => [op.workerAttemptId, op]));
    const latest = row.status === 'pending' ? undefined : row.workerAttempts?.at(-1);
    const resumeAction = availableItemAction(ledger, row);
    const attempts = (row.workerAttempts ?? []).map((entry): StandaloneItemHistoryEntry => {
      const last = operations.get(entry.attemptId);
      const resumedBy = last?.resumption?.action;
      const status = entry === latest ? row.status : entry.issue?.status ?? (entry.submission ? 'submitted'
        : last?.reconciliation?.observation.state === 'not_dispatched' ? 'not_dispatched' : 'unknown');
      const reason = publicReason(entry.issue);
      return {
        attemptId: entry.attemptId, confirmed: !!entry.confirmedAt, status: status === 'pending' ? 'unknown' : status,
        ...(reason ? { reason } : {}), ...(resumedBy ? { resumedBy } : {}),
        ...(entry.submission ? { evidenceHash: entry.submission.receipt.evidenceHash } : {}),
      };
    });
    return {
      ...query, status: 'available', ordinal: row.ordinal, itemRevision: row.revision, itemStatus: row.status,
      stopped: !!ledger.stopRequestedAt, ...(latest ? { attemptId: latest.attemptId } : {}),
      ...(matchesExecutor && !matchesExecutor(ledger) ? { executorMismatch: true as const } : {}),
      ...(resumeAction ? { resumeAction } : {}), attempts,
    };
  } catch { return unavailable; }
}
