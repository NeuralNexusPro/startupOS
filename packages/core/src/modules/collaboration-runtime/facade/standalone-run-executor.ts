import { createHash } from 'node:crypto';
import path from 'node:path';

import { getAgentCollaborationRunDirectory, readAgentCollaborationRunBinding } from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import type { CollaborationExecutionStore } from './contract-execution';
import { originOSStandaloneWorker, type StandaloneWorkerPort, type StandaloneWorkerResult } from './standalone-agent-worker';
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

const activeExecutions = new Map<string, Promise<StandaloneRunLedger>>();

/** Execute one ready delivery. The ledger, never the Worker reply, decides acceptance. */
export function executeStandaloneWorkItem(
  store: CollaborationExecutionStore,
  input: { definitionId: string; runId: string; workItemId: string; operationId: string },
  root = getDataRoot(),
  ports: StandaloneRunExecutionPorts = defaultPorts,
): Promise<StandaloneRunLedger> {
  const key = `${root}\0${input.definitionId}\0${input.runId}\0${input.workItemId}\0${input.operationId}`;
  const active = activeExecutions.get(key);
  if (active) return active;
  const execution = runStandaloneWorkItem(store, input, root, ports);
  activeExecutions.set(key, execution);
  void execution.finally(() => {
    if (activeExecutions.get(key) === execution) activeExecutions.delete(key);
  }).catch(() => undefined);
  return execution;
}

async function runStandaloneWorkItem(
  store: CollaborationExecutionStore,
  input: { definitionId: string; runId: string; workItemId: string; operationId: string },
  root: string,
  ports: StandaloneRunExecutionPorts,
): Promise<StandaloneRunLedger> {
  const binding = await readAgentCollaborationRunBinding(input.definitionId, input.runId, root);
  if (!binding) throw new Error('协作运行绑定不存在');
  const before = await store.inspectStandaloneRun(input.definitionId, input.runId);
  const item = before.workItems.find((candidate) => candidate.id === input.workItemId);
  if (!item) throw new Error('交付工作项不存在');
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
  const identity = await ports.resolveIdentity(item);
  const payloadHash = createHash('sha256').update(JSON.stringify({
    definitionVersion: binding.definitionVersion, step, goal: binding.plan.goal,
  })).digest('hex');
  const claimed = await store.claimStandaloneWorkItem({
    ...input, payloadHash, expectedRunRevision: before.revision,
    expectedWorkItemRevision: item.revision,
  });
  const active = claimed.workItems.find((candidate) => candidate.id === item.id)!;
  if (active.status !== 'running' || active.claimOperationId !== input.operationId) return claimed;
  const artifactRoot = path.join(getAgentCollaborationRunDirectory(input.definitionId, input.runId, root), 'artifacts');
  const upstreamArtifacts = active.dependsOn.map((parent) => {
    const dependency = claimed.workItems.find((candidate) => candidate.id === parent);
    if (!dependency || dependency.status !== 'completed') throw new Error('上游交付尚未验收通过');
    const relative = dependency.artifactPath ?? dependency.workerReceipt?.evidenceRef;
    return { name: dependency.outputArtifactRef, path: relative ? path.join(artifactRoot, relative) : undefined };
  });
  let result: StandaloneWorkerResult;
  try {
    result = await ports.worker.execute({
      runId: input.runId, operationId: input.operationId, item: active,
      goal: binding.plan.goal, finalDeliverable: binding.plan.finalDeliverable,
      artifactRoot, upstreamArtifacts, identity,
    });
  } catch (error) {
    const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
    const failed = current.workItems.find((candidate) => candidate.id === item.id);
    if (failed?.status === 'running' && failed.claimOperationId === input.operationId) {
      await store.recordStandaloneWorkerFailure({
        ...input, claimOperationId: input.operationId,
        operationId: `${input.operationId}:failure`,
        reason: error instanceof Error ? error.message : 'Worker 执行失败',
        expectedRunRevision: current.revision, expectedWorkItemRevision: failed.revision,
      });
    }
    throw error;
  }
  const current = await store.inspectStandaloneRun(input.definitionId, input.runId);
  const currentItem = current.workItems.find((candidate) => candidate.id === item.id);
  if (!currentItem || currentItem.claimOperationId !== input.operationId) {
    throw new Error('Worker 结果晚于当前执行租约');
  }
  return store.submitStandaloneDelivery({
    ...input, claimOperationId: input.operationId, operationId: `${input.operationId}:submit`,
    payloadHash: createHash('sha256').update(result.evidenceText).digest('hex'),
    evidenceText: result.evidenceText, workerSessionId: result.sessionId,
    expectedRunRevision: current.revision, expectedWorkItemRevision: currentItem.revision,
  });
}
