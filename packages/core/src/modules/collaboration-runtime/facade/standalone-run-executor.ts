import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getAgentCollaborationRunDirectory, isPathCollection, openBoardWorkerInputs } from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import { NotificationManager, NotificationType } from '../../../lib/integrations/pi-agent/notification-system';
import type { CollaborationExecutionStore } from './contract-execution';
import { CollaborationMutationConflictError } from './contract-execution-shared';
import {
  executeStandaloneItemWorker, originOSStandaloneWorker, type InspectStandaloneItemIssue,
  type StandaloneItemWorkerResult, type StandaloneWorkerPort, type StandaloneWorkerRequest, type StandaloneWorkerResult,
} from './standalone-agent-worker';
import {
  standaloneItemAttempt, standaloneItemSessionId, type StandaloneItemAttempt, type StandaloneItemClaim,
} from './standalone-item-receipt';
import type { ItemQuestions } from './standalone-item-questions';
import { itemBoardInstructions } from './standalone-item-instructions';
import { assertSessionReader, isSessionHost, type StandaloneItemExecutionHost } from './standalone-item-session-result';
import {
  completionProof, superviseLease, watchDispatch, type StandaloneItemSupervision,
} from './standalone-execution-supervision';
import { openBatchUpstream } from './standalone-batch-upstream';
import { batchDependencies } from './standalone-batch-handoff';
import { isBatchDispatcher } from './standalone-batch-ledger';
import { boardSelectionDigest } from './standalone-batch-manifest';
import { resolveStandaloneWorkerIdentity, type StandaloneWorkerIdentity } from './standalone-worker-identity';
import type {
  StandaloneBatchItemAttempt, StandaloneItemIssue, StandaloneWorkItemState, StandaloneRunLedger,
} from './standalone-work-item-plan';

export interface StandaloneRunExecutionPorts {
  readonly worker: StandaloneWorkerPort;
  readonly resolveIdentity: (item: StandaloneWorkItemState) => Promise<StandaloneWorkerIdentity>;
}

const defaultPorts: StandaloneRunExecutionPorts = {
  worker: originOSStandaloneWorker,
  resolveIdentity: (item) => resolveStandaloneWorkerIdentity(item),
};

interface StandaloneExecutionInput {
  definitionId: string;
  runId: string;
  workItemId: string;
  operationId: string;
  /** An automatic advance may only claim the pending attempt it originally saw. */
  pendingRevision?: number;
  retryTask?: boolean;
  expectedRunRevision?: number;
  expectedWorkItemRevision?: number;
}

// Never share a trusted host's in-flight dispatch with another store's request.
const executionsByStore = new WeakMap<CollaborationExecutionStore, Map<string, Promise<StandaloneRunLedger>>>();

/** Close the callback as soon as the Worker settles, including the gap before the ledger submit/failure. */
async function dispatchWorker(
  store: CollaborationExecutionStore, input: StandaloneExecutionInput,
  worker: StandaloneWorkerPort, request: StandaloneWorkerRequest,
): Promise<StandaloneWorkerResult> {
  const { definitionId, runId, workItemId, operationId: claimOperationId } = input;
  const assignedAgentId = request.identity.entryId;
  let active = true;
  let confirmed = false;
  const inputs = request.boardInputs;
  const template = request.item.artifactPath;
  const assertPathClaim = template && isPathCollection(template) ? async () => {
    await store.assertStandalonePathClaim(input, template, request.artifactRoot);
    if (!active || !confirmed) throw new TypeError('本次任务的执行授权已失效');
  } : undefined;
  try {
    return await worker.execute({
      ...request,
      ...(assertPathClaim ? { assertPathClaim } : {}),
      ...(inputs ? { boardInputs: {
        attachments: inputs.attachments,
        async read(id: string) {
          if (!active || !confirmed) throw new TypeError('本次任务的附件读取权限无效');
          const bytes = await inputs.read(id);
          if (assertPathClaim) {
            await assertPathClaim();
            return bytes;
          }
          const ledger = await store.inspectStandaloneRun(definitionId, runId);
          const item = ledger.workItems.find(row => row.id === workItemId);
          if (!active || ledger.stopRequestedAt || item?.status !== 'running' || item.claimOperationId !== claimOperationId
            || !item.workerAttempts?.at(-1)?.confirmedAt || !item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) <= Date.now()) {
            throw new TypeError('本次任务的附件读取权限已失效');
          }
          return bytes;
        },
      } } : {}),
      onSessionStarted: async (sessionId) => {
        if (!active) { throw new Error('Worker 启动确认晚于执行结束'); }
        await store.confirmStandaloneWorkerSession({
          definitionId, runId, workItemId, claimOperationId, assignedAgentId, sessionId,
        });
        confirmed = true;
      },
    });
  } finally {
    active = false;
  }
}

/** Execute one ready delivery. The ledger, never the Worker reply, decides acceptance. */
export function executeStandaloneWorkItem(
  store: CollaborationExecutionStore,
  input: StandaloneExecutionInput,
  root = getDataRoot(),
  ports: StandaloneRunExecutionPorts = defaultPorts,
  shutdown = store.standaloneShutdown,
): Promise<StandaloneRunLedger> {
  const key = `${root}\0${input.definitionId}\0${input.runId}\0${input.workItemId}\0${input.operationId}`;
  const activeExecutions = executionsByStore.get(store) ?? new Map<string, Promise<StandaloneRunLedger>>();
  executionsByStore.set(store, activeExecutions);
  const active = activeExecutions.get(key);
  if (active) return active;
  const dispatch = watchDispatch(root, input, shutdown);
  const execution = runStandaloneWorkItem(store, { ...input }, root, ports, dispatch.signal, dispatch.cancellation)
    .finally(dispatch.dispose);
  activeExecutions.set(key, execution);
  void execution.finally(() => {
    if (activeExecutions.get(key) === execution) activeExecutions.delete(key);
  }).catch(() => undefined);
  return execution;
}

async function runStandaloneWorkItem(
  store: CollaborationExecutionStore,
  input: StandaloneExecutionInput,
  root: string,
  ports: StandaloneRunExecutionPorts,
  shutdown: AbortSignal,
  cancellation: AbortSignal,
): Promise<StandaloneRunLedger> {
  const { binding, ledger: before, batchWorker } = await store.inspectStandaloneRunForExecution(input.definitionId, input.runId);
  shutdown?.throwIfAborted();
  if (before.stopRequestedAt) return before;
  const item = before.workItems.find((candidate) => candidate.id === input.workItemId);
  if (!item) throw new Error('交付工作项不存在');
  if (item.execution?.mode === 'forEach') throw new Error('不能将逐项父任务交给普通 Worker');
  const dispatcher = isBatchDispatcher(before, item.id);
  const worker = dispatcher ? batchWorker : ports.worker;
  if (!worker) throw new Error('缺少分发工具宿主授权');
  if (input.pendingRevision !== undefined && (item.status !== 'pending' || item.revision !== input.pendingRevision)) return before;
  if (input.retryTask && (before.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision
    || item.status !== 'revision')) throw new CollaborationMutationConflictError('任务状态或版本已变更');
  const priorClaim = before.operations.find((operation) => operation.operationId === input.operationId);
  if (priorClaim?.kind === 'claim' && priorClaim.workItemId === item.id && item.status !== 'running') {
    return before;
  }
  if (priorClaim?.kind === 'claim' && priorClaim.workItemId === item.id && item.status === 'running'
    && (!item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) > Date.now())) {
    throw new Error('交付工作项仍由有效租约执行');
  }
  const step = binding.plan.levels.flat().find((candidate) => candidate.deliveryId === item.deliveryId);
  if (!step) throw new Error('交付工作项不在冻结计划中');
  const payloadHash = createHash('sha256').update(JSON.stringify({
    definitionVersion: binding.definitionVersion, step, goal: binding.plan.goal, boardRequest: binding.boardRequest,
  })).digest('hex');
  const claimed = await store.claimStandaloneWorkItem({
    ...input, payloadHash, requireNewClaim: true, expectedRunRevision: before.revision,
    expectedWorkItemRevision: item.revision,
  });
  shutdown?.throwIfAborted();
  const active = claimed.workItems.find((candidate) => candidate.id === item.id)!;
  if (active.status !== 'running' || active.claimOperationId !== input.operationId) return claimed;
  const lifetime = new AbortController();
  let dispatched = false;
  try {
    const identity = await ports.resolveIdentity(active);
    shutdown?.throwIfAborted();
    if (identity.entryId !== item.assignedAgentId
      || identity.entryType !== (item.agentType === 'assistant' ? 'agent' : 'role-agent')) {
      throw new Error('Worker 身份与冻结计划不一致');
    }
    const artifactRoot = path.join(getAgentCollaborationRunDirectory(input.definitionId, input.runId, root), 'artifacts');
    const request = binding.boardRequest;
    const boardInputs = request?.attachments && (dispatcher || !active.dependsOn.length)
      ? await openBoardWorkerInputs(input.definitionId, input.runId, active.deliveryId, root) : undefined;
    const batches = batchDependencies(claimed, active);
    const upstreamArtifacts = await Promise.all(active.dependsOn.map(async (parent) => {
      const dependency = claimed.workItems.find((candidate) => candidate.id === parent);
      if (!dependency || dependency.status !== 'completed') throw new Error('上游交付尚未验收通过');
      if (dependency.batch) {
        const access = shutdown ? AbortSignal.any([shutdown, lifetime.signal]) : lifetime.signal;
        const collection = await openBatchUpstream(store, input, parent, access);
        return { name: dependency.outputArtifactRef, collection };
      }
      // A path template is not a readable file. Sibling consumers receive the verified evidence only.
      const relative = isPathCollection(dependency.artifactPath) ? dependency.workerReceipt?.evidenceRef
        : dependency.artifactPath ?? dependency.workerReceipt?.evidenceRef;
      const evidence = binding.boardRequest && dependency.workerReceipt
        ? await store.readStandaloneEvidence(input.definitionId, input.runId, parent) : undefined;
      return {
        name: dependency.outputArtifactRef, path: relative ? path.join(artifactRoot, relative) : undefined,
        evidence,
      };
    }));
    if (claimed.workItems.some(task => task.execution?.mode === 'forEach')) {
      const latest = await store.inspectStandaloneRun(input.definitionId, input.runId);
      const current = latest.workItems.find(task => task.id === item.id);
      if (latest.stopRequestedAt || current?.status !== 'running' || current.claimOperationId !== input.operationId) {
        return latest;
      }
    }
    shutdown?.throwIfAborted();
    dispatched = true;
    const result = await dispatchWorker(store, input, worker, {
      runId: input.runId, operationId: input.operationId, item: active,
      goal: binding.plan.goal, finalDeliverable: binding.plan.finalDeliverable,
      ...(request ? {
        boardRequest: { requestId: request.requestId, message: request.message },
        title: step.title, artifactName: step.artifactName,
      } : {}),
      ...(dispatcher && request?.attachments ? { boardSelectionDigest: boardSelectionDigest(request.attachments) } : {}),
      ...(dispatcher && isPathCollection(active.artifactPath) ? { cancellation } : {}),
      ...(boardInputs ? { boardInputs } : {}),
      artifactRoot, upstreamArtifacts, identity, shutdown,
      ...(batches.length ? { batchUserId: batches[0]!.batch!.source.userId } : {}),
    }).finally(() => lifetime.abort());
    const submit = async () => {
      const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
      const currentItem = current.workItems.find(candidate => candidate.id === item.id);
      if (currentItem?.status !== 'running' || currentItem.claimOperationId !== input.operationId) {
        throw new Error('Worker 结果晚于当前执行租约');
      }
      return store.submitStandaloneDelivery({
        ...input, claimOperationId: input.operationId, operationId: `${input.operationId}:submit`,
        payloadHash: createHash('sha256').update(result.evidenceText).digest('hex'),
        evidenceText: result.evidenceText, workerSessionId: result.sessionId, batchReceipt: result.batchReceipt,
        expectedRunRevision: current.revision, expectedWorkItemRevision: currentItem.revision,
      });
    };
    // A sibling can advance the run while the host hashes a large collection. Retry only this same receipt.
    const submitted = await (batches.length || dispatcher && isPathCollection(active.artifactPath) ? writeItem(submit) : submit());
    await notifyStandaloneReview(root, submitted, item.id, step.artifactName);
    return submitted;
  } catch (error) {
    lifetime.abort();
    if (shutdown?.aborted && (!dispatched || error === shutdown.reason)) throw shutdown.reason;
    const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
    const failed = current.workItems.find((candidate) => candidate.id === item.id);
    if (current.stopRequestedAt) return current;
    if (failed?.status === 'running' && failed.claimOperationId === input.operationId) {
      await store.recordStandaloneWorkerFailure({
        ...input, claimOperationId: input.operationId,
        operationId: `${input.operationId}:failure`,
        reason: error instanceof Error && error.message.trim() ? error.message : 'Worker 执行失败',
        expectedRunRevision: current.revision, expectedWorkItemRevision: failed.revision,
      });
    }
    throw error;
  }
}

export async function notifyStandaloneReview(
  root: string, ledger: StandaloneRunLedger, workItemId: string, artifactName: string,
) {
  const { scope: { definitionId }, runId } = ledger;
  const item = ledger.workItems.find(entry => entry.id === workItemId);
  if (item?.status !== 'waiting_hitl') return;
  const operationId = item.claimOperationId ?? item.machineReceipt!.operationId;
  try {
    await new NotificationManager(root).createNotification(
      NotificationType.SYSTEM_MESSAGE,
      'Agent 协作交付等待验收',
      `${artifactName} 等待 ${item.approverName ?? '审批人'} 在任务看板验收`,
      { source: 'agent-collaboration', definitionId, runId,
        workItemId: item.id, evidenceHash: item.workerReceipt?.evidenceHash,
        activationTarget: { entryType: 'agent-collaboration', entryId: definitionId, runId } },
      { sessionId: runId,
        idempotencyKey: `agent-collaboration:${definitionId}:${runId}:${item.id}:${operationId}` },
    );
  } catch (notificationError) {
    console.error('[agent-collaboration] HITL notification failed:', notificationError);
  }
}

/** Implemented by the claim owner. No default ports: a materialized row alone is not a claim. */
export interface StandaloneItemExecutionPorts {
  readonly host: StandaloneItemExecutionHost;
  readonly resolveIdentity?: StandaloneRunExecutionPorts['resolveIdentity'];
  readonly inspectIssue?: InspectStandaloneItemIssue;
  /** Return just the live claim and, after durable confirmation, its actual session. Expired claims return null. */
  currentClaim(target: StandaloneItemClaim): Promise<(StandaloneItemClaim & { readonly sessionId?: string }) | null>;
  confirmSession(claim: StandaloneItemClaim, sessionId: string): Promise<void>;
}

export interface StandaloneItemExecution {
  readonly claim: StandaloneItemClaim;
  readonly completion: Promise<StandaloneRunLedger>;
}

/** Keep the capture-only API's rejection contract. Never classify foreign exceptions as proof of exit. */
class StandaloneItemWorkerIssue extends Error {
  constructor(readonly issue: StandaloneItemIssue) {
    super(issue.reason);
  }
}

// Each reservation creates its own currentClaim closure. Keep no process-wide history of finished runs.
const startedByGrant = new WeakMap<StandaloneItemExecutionPorts['currentClaim'], Set<string>>();

/** A lock conflict can retry the same immutable write once. Never retry the Worker or a rejected payload. */
async function writeItem<T>(write: () => Promise<T>): Promise<T> {
  try { return await write(); }
  catch (error) {
    if (!(error instanceof CollaborationMutationConflictError)) throw error;
    return write();
  }
}

/**
 * Called after claimStandaloneItems releases the run lock. Attach a wake-up/error handler to each completion
 * immediately. A fulfilled promise means the result/issue is durable, including unknown (still occupied).
 */
export function startStandaloneItems(
  store: CollaborationExecutionStore,
  reservation: Pick<Awaited<ReturnType<CollaborationExecutionStore['claimStandaloneItems']>>, 'claims' | 'ports'>,
  root = getDataRoot(),
  options: Pick<StandaloneItemExecutionPorts, 'resolveIdentity' | 'inspectIssue'>
    & Pick<StandaloneItemSupervision, 'recordItemCompletion'> & {
      readonly clock?: () => Date;
      readonly questions?: ItemQuestions;
      readonly onLeaseError?: (error: unknown) => void;
    } = {},
): readonly StandaloneItemExecution[] {
  if (store.standaloneShutdown?.aborted) return [];
  const ports: StandaloneItemExecutionPorts = {
    ...reservation.ports, resolveIdentity: options.resolveIdentity ?? defaultPorts.resolveIdentity,
    inspectIssue: options.inspectIssue,
  };
  const started = startedByGrant.get(ports.currentClaim) ?? new Set<string>();
  startedByGrant.set(ports.currentClaim, started);
  const executions: StandaloneItemExecution[] = [];
  for (const input of reservation.claims) {
    const claim = Object.freeze({ ...input });
    if (started.has(claim.claimOperationId)) continue;
    started.add(claim.claimOperationId);
    const dispatch = watchDispatch(root, claim, store.standaloneShutdown);
    let stopLease: ReturnType<typeof superviseLease> | undefined;
    let record: ((result: StandaloneItemWorkerResult) => Promise<void>) | undefined;
    const completion = captureBatchItem(store, claim, ports, root, dispatch.signal, (attempt, entry) => {
      stopLease = superviseLease(store, claim, entry, dispatch.signal, options.clock ?? (() => new Date()), options.onLeaseError);
      const save = options.recordItemCompletion;
      if (save) record = result => save(completionProof(attempt, entry.ownerId, result));
    }, options.questions, dispatch.cancellation).then(
      async result => {
        await record?.(result);
        return writeItem(() => store.submitStandaloneItemResult(claim, result));
      },
      (error: unknown) => {
        if (!(error instanceof StandaloneItemWorkerIssue)) throw error;
        return writeItem(() => store.recordStandaloneItemIssue(claim, error.issue));
      },
    ).finally(() => {
      dispatch.dispose();
      return stopLease?.();
    });
    executions.push({ claim, completion });
  }
  return executions;
}

// The claim port returns the original granted object before confirmation, even for a copied request.
// Fence concurrent calls through the lower-level, capture-only API as well as the scheduler.
const dispatchedClaims = new WeakSet<StandaloneItemClaim>();

/** ACB.9 owns claim/lease transitions. The caller must still fence submission in the ledger lock. */
export async function executeStandaloneBatchItem(
  store: Pick<CollaborationExecutionStore, 'inspectStandaloneRunForExecution' | 'standaloneShutdown'>,
  input: StandaloneItemClaim, ports: StandaloneItemExecutionPorts, root = getDataRoot(),
) {
  const dispatch = watchDispatch(root, input, store.standaloneShutdown);
  try { return await captureBatchItem(store, input, ports, root, dispatch.signal); }
  finally { dispatch.dispose(); }
}

async function captureBatchItem(
  store: Pick<CollaborationExecutionStore, 'inspectStandaloneRunForExecution'>,
  input: StandaloneItemClaim, ports: StandaloneItemExecutionPorts, root: string, shutdown: AbortSignal,
  supervise?: (attempt: StandaloneItemAttempt, entry: StandaloneBatchItemAttempt) => void,
  questions?: ItemQuestions, cancellation = shutdown,
) {
  const claim = Object.freeze({ ...input });
  const sessionId = standaloneItemSessionId(claim);
  const { definitionId, runId, workItemId, itemId } = claim;
  const { binding, ledger } = await store.inspectStandaloneRunForExecution(definitionId, runId);
  shutdown?.throwIfAborted();
  const parent = ledger.workItems.find(item => item.id === workItemId);
  const batch = parent?.batch;
  const row = batch?.items.find(item => item.itemId === itemId);
  const step = binding.plan.levels.flat().find(candidate => candidate.deliveryId === parent?.deliveryId);
  if (!parent || !batch || !row || ledger.stopRequestedAt || ledger.status !== 'running' || parent.status !== 'running'
    || row.revision !== claim.itemRevision || step?.execution?.mode !== 'forEach'
    || step.agentId !== parent.assignedAgentId || step.agentType !== parent.agentType
    || !parent.dependsOn.every(id => ledger.workItems.some(item => item.id === id && item.status === 'completed'))) {
    throw new Error('逐项执行与冻结计划或子项版本不一致');
  }
  const host = ports.host;
  if (!host || host.userId !== batch.source.userId || typeof host.authorize !== 'function'
    || (isSessionHost(host) ? !questions : typeof host.isIsolatedTool !== 'function')
    || typeof ports.confirmSession !== 'function'
    || typeof ports.currentClaim !== 'function') {
    throw new Error('逐项执行缺少有效认领或隔离授权');
  }
  const attempt = standaloneItemAttempt(ledger, claim, sessionId, host.toolName);
  if (attempt.executionMode !== host.executionMode) throw new Error('逐项执行来源不匹配');
  if (isSessionHost(host)) assertSessionReader(host);
  const current = await ports.currentClaim(claim);
  shutdown?.throwIfAborted();
  if (!current || !isDeepStrictEqual(current, claim) || dispatchedClaims.has(current)) {
    throw new Error('逐项认领无效或已启动');
  }
  dispatchedClaims.add(current);
  const entry = row.workerAttempts?.at(-1);
  if (supervise) {
    if (entry?.claimOperationId !== claim.claimOperationId || entry.attemptId !== claim.attemptId) {
      throw new Error('逐项认领与执行监督不一致');
    }
    supervise(attempt, entry);
  }
  let identity: StandaloneWorkerIdentity;
  try {
    identity = await (ports.resolveIdentity ?? defaultPorts.resolveIdentity)(parent);
  } catch {
    shutdown?.throwIfAborted();
    throw new StandaloneItemWorkerIssue({ status: 'failed', stopped: true, reason: '逐项 Worker 启动前身份检查失败' });
  }
  shutdown?.throwIfAborted();
  if (!isDeepStrictEqual(await ports.currentClaim(claim), claim)) throw new Error('逐项认领已失效');
  shutdown?.throwIfAborted();
  // Pi sanitizes preparation errors. Preserve the original grant/ledger error outside the tool and model.
  let fenceFailure: { error: unknown } | undefined;
  async function fenced(check: () => Promise<void>) {
    if (fenceFailure) throw fenceFailure.error;
    try { await check(); }
    catch (error) {
      fenceFailure = { error };
      throw error;
    }
  }
  // The Worker also uses "failed" for a rejected post-tool file check. Preserve the execution
  // phase structurally so a lost file grant cannot be mistaken for a tool's own exit report.
  let verifyingFiles = false;
  const guardedHost: StandaloneItemExecutionHost = isSessionHost(host) ? host : {
    userId: host.userId, toolName: host.toolName, isIsolatedTool: execute => host.isIsolatedTool(execute),
    executionTool: host.executionTool,
    authorizeSupplement: host.authorizeSupplement?.bind(host),
    authorize(scope, purpose, signal) {
      if (purpose === 'submit') verifyingFiles = true;
      return host.authorize(scope, purpose, signal);
    },
  };
  let outcome: Awaited<ReturnType<typeof executeStandaloneItemWorker>>;
  try {
    outcome = await executeStandaloneItemWorker({
      root, identity, attempt, host: guardedHost, inspectIssue: ports.inspectIssue, shutdown,
      item: { assignedAgentId: step.agentId, agentType: step.agentType },
      sessionTask: isSessionHost(host) && questions ? {
        questions, displayName: row.displayName, signal: cancellation, shutdown,
        async notifyInterruption({ questionId, question }) {
          const batchItem = { workItemId, itemId, attemptId: claim.attemptId };
          try {
            await new NotificationManager(root).createNotification(
              NotificationType.SYSTEM_MESSAGE, `协作任务 · 第 ${row.ordinal} 项等待你继续`, question,
              { source: 'agent-collaboration', kind: 'batch-item-issue', definitionId, runId, workItemId,
                activationTarget: { entryType: 'agent-collaboration', entryId: definitionId, runId, batchItem } },
              { sessionId: runId, idempotencyKey: JSON.stringify(['item-interrupted', definitionId, runId, batchItem, questionId]) },
            );
          } catch {
            console.warn('[agent-collaboration] 中断提醒写入失败，仍可在任务看板继续本项');
          }
        },
        artifactPath: step.artifactPath,
        text: [
          step.title, step.artifactName, ...step.criteria.map(criterion => criterion.description), binding.plan.goal,
          ...itemBoardInstructions(binding.boardRequest?.message, batch, itemId),
          attempt.supplement?.note,
        ].filter(Boolean).join('\n'),
      } : undefined,
      confirmSession: actual => fenced(() => writeItem(() => ports.confirmSession(claim, actual))),
      assertCurrent: () => fenced(async () => {
        if (!isDeepStrictEqual(await ports.currentClaim(claim), { ...claim, sessionId })) {
          throw new Error('逐项 Worker 已失去当前执行权');
        }
      }),
    });
  } catch (error) {
    if (fenceFailure) throw fenceFailure.error;
    if (shutdown?.aborted && error === shutdown.reason) throw error;
    throw new StandaloneItemWorkerIssue({ status: 'unknown', stopped: false, reason: '逐项 Worker 执行状态待核对' });
  }
  if ('status' in outcome) {
    throw new StandaloneItemWorkerIssue(verifyingFiles
      ? { status: 'unknown', stopped: false, reason: '逐项文件待核对' } : outcome);
  }
  return outcome;
}
