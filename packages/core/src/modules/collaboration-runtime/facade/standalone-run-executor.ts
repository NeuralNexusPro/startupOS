import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getAgentCollaborationRunDirectory } from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import { NotificationManager, NotificationType } from '../../../lib/integrations/pi-agent/notification-system';
import type { CollaborationExecutionStore } from './contract-execution';
import {
  executeStandaloneItemWorker, originOSStandaloneWorker,
  type StandaloneWorkerPort, type StandaloneWorkerRequest, type StandaloneWorkerResult,
} from './standalone-agent-worker';
import { standaloneItemAttempt, standaloneItemSessionId, type StandaloneItemClaim } from './standalone-item-receipt';
import type { StandaloneItemHost } from './standalone-item-tool';
import { isBatchDispatcher } from './standalone-batch-ledger';
import { resolveStandaloneWorkerIdentity, type StandaloneWorkerIdentity } from './standalone-worker-identity';
import type { StandaloneWorkItemState, StandaloneRunLedger } from './standalone-work-item-plan';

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
  try {
    return await worker.execute({
      ...request,
      onSessionStarted: async (sessionId) => {
        if (!active) { throw new Error('Worker 启动确认晚于执行结束'); }
        await store.confirmStandaloneWorkerSession({
          definitionId, runId, workItemId, claimOperationId, assignedAgentId, sessionId,
        });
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
): Promise<StandaloneRunLedger> {
  const key = `${root}\0${input.definitionId}\0${input.runId}\0${input.workItemId}\0${input.operationId}`;
  const activeExecutions = executionsByStore.get(store) ?? new Map<string, Promise<StandaloneRunLedger>>();
  executionsByStore.set(store, activeExecutions);
  const active = activeExecutions.get(key);
  if (active) return active;
  const execution = runStandaloneWorkItem(store, { ...input }, root, ports);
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
): Promise<StandaloneRunLedger> {
  const { binding, ledger: before, batchWorker } = await store.inspectStandaloneRunForExecution(input.definitionId, input.runId);
  const item = before.workItems.find((candidate) => candidate.id === input.workItemId);
  if (!item) throw new Error('交付工作项不存在');
  if (item.execution?.mode === 'forEach') throw new Error('不能将逐项父任务交给普通 Worker');
  const worker = isBatchDispatcher(before, item.id) ? batchWorker : ports.worker;
  if (!worker) throw new Error('缺少分发工具宿主授权');
  if (input.pendingRevision !== undefined && (item.status !== 'pending' || item.revision !== input.pendingRevision)) return before;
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
  const active = claimed.workItems.find((candidate) => candidate.id === item.id)!;
  if (active.status !== 'running' || active.claimOperationId !== input.operationId) return claimed;
  try {
    const identity = await ports.resolveIdentity(active);
    if (identity.entryId !== item.assignedAgentId
      || identity.entryType !== (item.agentType === 'assistant' ? 'agent' : 'role-agent')) {
      throw new Error('Worker 身份与冻结计划不一致');
    }
    const artifactRoot = path.join(getAgentCollaborationRunDirectory(input.definitionId, input.runId, root), 'artifacts');
    const upstreamArtifacts = await Promise.all(active.dependsOn.map(async (parent) => {
      const dependency = claimed.workItems.find((candidate) => candidate.id === parent);
      if (!dependency || dependency.status !== 'completed') throw new Error('上游交付尚未验收通过');
      const relative = dependency.artifactPath ?? dependency.workerReceipt?.evidenceRef;
      const evidence = binding.boardRequest && dependency.workerReceipt
        ? await store.readStandaloneEvidence(input.definitionId, input.runId, parent) : undefined;
      return { name: dependency.outputArtifactRef, path: relative ? path.join(artifactRoot, relative) : undefined, evidence };
    }));
    const result = await dispatchWorker(store, input, worker, {
      runId: input.runId, operationId: input.operationId, item: active,
      goal: binding.plan.goal, finalDeliverable: binding.plan.finalDeliverable,
      ...(binding.boardRequest ? { boardRequest: binding.boardRequest, title: step.title, artifactName: step.artifactName } : {}),
      artifactRoot, upstreamArtifacts, identity,
    });
    const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
    const currentItem = current.workItems.find((candidate) => candidate.id === item.id);
    if (currentItem?.status !== 'running' || currentItem.claimOperationId !== input.operationId) {
      throw new Error('Worker 结果晚于当前执行租约');
    }
    const submitted = await store.submitStandaloneDelivery({
      ...input, claimOperationId: input.operationId, operationId: `${input.operationId}:submit`,
      payloadHash: createHash('sha256').update(result.evidenceText).digest('hex'),
      evidenceText: result.evidenceText, workerSessionId: result.sessionId, batchReceipt: result.batchReceipt,
      expectedRunRevision: current.revision, expectedWorkItemRevision: currentItem.revision,
    });
    const submittedItem = submitted.workItems.find((candidate) => candidate.id === item.id);
    if (submittedItem?.status === 'waiting_hitl') {
      try {
        await new NotificationManager(root).createNotification(
          NotificationType.SYSTEM_MESSAGE,
          'Agent 协作交付等待验收',
          `${step.artifactName} 等待 ${submittedItem.approverName ?? '审批人'} 在任务看板验收`,
          { source: 'agent-collaboration', definitionId: input.definitionId, runId: input.runId,
            workItemId: item.id, evidenceHash: submittedItem.workerReceipt?.evidenceHash,
            activationTarget: { entryType: 'agent-collaboration', entryId: input.definitionId, runId: input.runId } },
          { sessionId: input.runId,
            idempotencyKey: `agent-collaboration:${input.definitionId}:${input.runId}:${item.id}:${input.operationId}` },
        );
      } catch (notificationError) {
        console.error('[agent-collaboration] HITL notification failed:', notificationError);
      }
    }
    return submitted;
  } catch (error) {
    const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
    const failed = current.workItems.find((candidate) => candidate.id === item.id);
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

/** Implemented by the claim owner. No default ports: a materialized row alone is not a claim. */
export interface StandaloneItemExecutionPorts {
  readonly host: StandaloneItemHost;
  readonly resolveIdentity?: StandaloneRunExecutionPorts['resolveIdentity'];
  /** Return just the live claim and, after durable confirmation, its actual session. Expired claims return null. */
  currentClaim(target: StandaloneItemClaim): Promise<(StandaloneItemClaim & { readonly sessionId?: string }) | null>;
  confirmSession(claim: StandaloneItemClaim, sessionId: string): Promise<void>;
}

/** ACB.9 owns claim/lease transitions. The caller must still fence submission in the ledger lock. */
export async function executeStandaloneBatchItem(
  store: Pick<CollaborationExecutionStore, 'inspectStandaloneRunForExecution'>,
  input: StandaloneItemClaim, ports: StandaloneItemExecutionPorts, root = getDataRoot(),
) {
  const claim = Object.freeze({ ...input });
  const sessionId = standaloneItemSessionId(claim);
  const { definitionId, runId, workItemId, itemId } = claim;
  const { binding, ledger } = await store.inspectStandaloneRunForExecution(definitionId, runId);
  const parent = ledger.workItems.find(item => item.id === workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === itemId);
  const step = binding.plan.levels.flat().find(candidate => candidate.deliveryId === parent?.deliveryId);
  if (!parent || !row || ledger.status !== 'running' || parent.status !== 'running'
    || row.revision !== claim.itemRevision || step?.execution?.mode !== 'forEach'
    || step.agentId !== parent.assignedAgentId || step.agentType !== parent.agentType
    || !parent.dependsOn.every(id => ledger.workItems.some(item => item.id === id && item.status === 'completed'))) {
    throw new Error('逐项执行与冻结计划或子项版本不一致');
  }
  const host = ports.host;
  if (!host || host.userId !== parent.batch?.source.userId || typeof host.authorize !== 'function'
    || typeof host.isIsolatedTool !== 'function' || typeof ports.confirmSession !== 'function'
    || typeof ports.currentClaim !== 'function') {
    throw new Error('逐项执行缺少有效认领或隔离授权');
  }
  const attempt = standaloneItemAttempt(ledger, claim, sessionId, host.toolName);
  try {
    if (!isDeepStrictEqual(await ports.currentClaim(claim), claim)) throw new Error('逐项认领无效');
    const identity = await (ports.resolveIdentity ?? defaultPorts.resolveIdentity)(parent);
    return await executeStandaloneItemWorker({
      root, identity, attempt, host, item: { assignedAgentId: step.agentId, agentType: step.agentType },
      confirmSession: actual => ports.confirmSession(claim, actual),
      async assertCurrent() {
        if (!isDeepStrictEqual(await ports.currentClaim(claim), { ...claim, sessionId })) {
          throw new Error('逐项 Worker 已失去当前执行权');
        }
      },
    });
  } catch {
    // Launcher, grant and tool failures may include private paths and session identifiers.
    throw new Error('逐项 Worker 的认领、授权、执行尝试或文件回执无效');
  }
}
