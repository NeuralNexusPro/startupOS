import {
  AgentCollaborationValidationError, validateDeliveryExecution,
  type AgentCollaborationRunBinding, type CollaborationExecutionCapabilities, type CollaborationPlanStep,
} from '../../../lib/features/agent-collaboration';

import type { StandaloneBatchReceipt } from './standalone-batch-manifest';
import type { StandaloneItemObservation, StandaloneItemReceipt, StandaloneItemSupplement } from './standalone-item-schema';

export interface StandaloneWorkItemPlan {
  readonly id: string;
  readonly deliveryId: string;
  readonly assignedAgentId: string;
  readonly agentType: CollaborationPlanStep['agentType'];
  readonly dependsOn: readonly string[];
  readonly execution?: CollaborationPlanStep['execution'];
  readonly externalInputs: readonly string[];
  readonly inputArtifactRefs: readonly string[];
  readonly outputArtifactRef: string;
  readonly artifactPath?: string;
  readonly artifactDisplay?: CollaborationPlanStep['artifactDisplay'];
  readonly criteria: CollaborationPlanStep['criteria'];
  readonly requiresHitl: boolean;
  readonly approverName?: string;
}

export interface StandaloneRunLedger {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly status: 'prepared' | 'running' | 'completed';
  /** A stop request fences dispatch and late writes before Workers have necessarily exited. */
  readonly stopRequestedAt?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly workItems: readonly StandaloneWorkItemState[];
  readonly operations: readonly StandaloneRunOperation[];
}

/** The expected ID is a reservation only. A confirmed attempt survives failures and retries. */
export interface StandaloneWorkerAttempt {
  readonly attemptId: string;
  readonly claimOperationId: string;
  readonly assignedAgentId: string;
  readonly itemId?: string;
  readonly expectedSessionId: string;
  readonly confirmedAt?: string;
  readonly failureReason?: string;
}

/** Only a known exit (including failure before launch) releases a slot. */
export type StandaloneItemIssue =
  | { readonly status: 'failed' | 'needs_input'; readonly stopped: true; readonly reason: string }
  | { readonly status: 'unknown'; readonly stopped: false; readonly reason: string };

export interface StandaloneLeaseRenewal {
  readonly operationId: string;
  readonly previousExpiresAt: string;
  readonly renewedAt: string;
  readonly payloadHash: string;
}

/** The scheduler owns reservations and confirmations. Only a confirmed attempt can have a submission. */
export interface StandaloneBatchItemAttempt extends Omit<StandaloneWorkerAttempt, 'failureReason'> {
  readonly itemId: string;
  readonly itemRevision: number;
  readonly ownerId: string;
  readonly toolName: string;
  /** Absent on historical dedicated-tool claims. Bound into every operation hash. */
  readonly executionMode?: 'agent-session-v1';
  readonly claimedAt: string;
  readonly leaseExpiresAt: string;
  readonly renewals?: readonly StandaloneLeaseRenewal[];
  /** Preserve the original loss-of-contact report when a reconciler later resolves it. */
  readonly interruption?: Extract<StandaloneItemIssue, { status: 'unknown' }> & { readonly recordedAt: string };
  readonly issue?: StandaloneItemIssue & { readonly recordedAt: string };
  readonly submission?: {
    readonly recordedAt: string;
    readonly evidenceRef: string;
    readonly evidenceText: string;
    readonly receipt: StandaloneItemReceipt;
  };
}

export interface StandaloneBatchItem {
  readonly runId: string;
  readonly workItemId: string;
  readonly itemId: string;
  readonly ordinal: number;
  readonly sourceKey: string;
  readonly displayName: string;
  readonly inputRef: string;
  readonly digest: string;
  readonly revision: number;
  /** Submitted records the handoff. File availability is checked at the time of use. */
  readonly status: 'pending' | 'running' | 'submitted' | 'canceled' | StandaloneItemIssue['status'];
  readonly workerAttempts?: readonly StandaloneBatchItemAttempt[];
}

/** The submit operation keeps the original tool receipt. Only accepted entries become items. */
export interface StandaloneBatch {
  readonly submissionId: string;
  readonly source: StandaloneBatchReceipt['source'];
  readonly manifestDigest: string;
  readonly schemaVersion: 1;
  readonly batchId: string;
  readonly exclusions: StandaloneBatchReceipt['manifest']['exclusions'];
  readonly items: readonly StandaloneBatchItem[];
}

export interface StandaloneWorkItemState extends StandaloneWorkItemPlan {
  readonly status: 'pending' | 'running' | 'revision' | 'waiting_hitl' | 'completed' | 'failed';
  readonly revision: number;
  readonly claimOperationId?: string;
  readonly batch?: StandaloneBatch;
  readonly workerAttempts?: readonly StandaloneWorkerAttempt[];
  readonly leaseExpiresAt?: string;
  readonly machineReceipt?: {
    readonly operationId: string;
    readonly status: 'accepted' | 'pending_hitl' | 'rework';
    readonly checkedAt: string;
    readonly reason?: string;
  };
  readonly approvalReceipt?: {
    readonly operationId: string;
    readonly decision: 'approve' | 'reject' | 'revise';
    readonly approverName: string;
    readonly decidedAt: string;
    readonly note?: string;
  };
  readonly workerReceipt?: {
    readonly sessionId?: string;
    readonly evidenceRef: string;
    readonly evidenceHash: string;
  };
  readonly failureReason?: string;
}

export interface StandaloneRunOperation {
  /** Only the submitting operation owns the file identity. Evidence may be a different, short text. */
  readonly artifact?: {
    readonly version: string;
    readonly digest: string;
    readonly bytes: number;
    readonly evidenceHash: string;
  };
  readonly operationId: string;
  readonly kind: 'claim' | 'confirm' | 'submit' | 'decision' | 'failure' | 'materialize' | 'collection'
    | 'item-claim' | 'item-confirm' | 'item-submit' | 'item-issue' | 'item-reconcile' | 'item-resume' | 'item-resume-revoked' | 'batch-stop';
  readonly resumption?: {
    readonly expectedItemRevision: number;
    readonly action: 'retryItem' | 'supplementItem';
    readonly supplement?: StandaloneItemSupplement;
  };
  readonly stopUserId?: string;
  readonly reconciliation?: {
    readonly expectedItemRevision: number;
    readonly reconcilerId: string;
    readonly observation: StandaloneItemObservation;
  };
  readonly itemId?: string;
  /** The accepted dependency versions, bound to this downstream claim only. */
  readonly handoffHash?: string;
  /** Only a failed delivery or a rework outcome may precede a new claim against the same accepted inputs. */
  readonly handoffOutcome?: 'completed' | 'waiting_hitl' | 'revision';
  readonly batchOwner?: { readonly userId: string; readonly toolName: string };
  readonly batchReceipt?: StandaloneBatchReceipt;
  readonly batchDecision?: {
    readonly decision: 'approve' | 'reject' | 'revise';
    readonly note?: string;
    readonly payloadHash: string;
  };
  /** Marks claims that require a matching attempt, even if the Worker never launches. */
  readonly workerAttemptId?: string;
  readonly workItemId: string;
  readonly payloadHash: string;
  readonly recordedAt: string;
}

/** Strip known execution state only. Unexpected fields must still fail the frozen plan comparison. */
export function standalonePlanFromState(item: StandaloneWorkItemState): StandaloneWorkItemPlan {
  const {
    status: _status, revision: _revision, claimOperationId: _claim, leaseExpiresAt: _lease,
    machineReceipt: _machine, approvalReceipt: _approval, workerReceipt: _worker,
    workerAttempts: _attempts, batch: _batch, failureReason: _failure, ...plan
  } = item;
  return plan;
}

/** Materialize immutable delivery edges without inventing ontology FactTypes or project IDs. */
export function planStandaloneWorkItems(binding: AgentCollaborationRunBinding): StandaloneWorkItemPlan[] {
  if (binding.scope.kind !== 'agent-collaboration'
    || binding.scope.definitionId !== binding.plan.definitionId
    || binding.definitionVersion !== binding.plan.definitionVersion) {
    throw new Error('协作运行绑定与执行计划不一致');
  }
  const steps = binding.plan.levels.flat();
  const byId = new Map(steps.map((step) => [step.deliveryId, step]));
  if (byId.size !== steps.length) throw new Error('交付任务 ID 重复');
  const prior = new Set<string>();
  for (const level of binding.plan.levels) {
    for (const step of level) {
      if (step.dependsOn.some((parent) => !prior.has(parent))) {
        throw new Error(`交付任务 ${step.deliveryId} 的上游尚未完成`);
      }
    }
    for (const step of level) prior.add(step.deliveryId);
  }
  return steps.map((step) => {
    return {
      id: `${binding.runId}:${step.deliveryId}`,
      deliveryId: step.deliveryId,
      assignedAgentId: step.agentId,
      agentType: step.agentType,
      dependsOn: step.dependsOn.map((parent) => `${binding.runId}:${parent}`),
      ...(step.execution === undefined ? {} : { execution: { ...step.execution } }),
      externalInputs: step.externalInputs,
      inputArtifactRefs: step.dependsOn.map((parent) => `artifact:${binding.runId}:${parent}`),
      outputArtifactRef: `artifact:${binding.runId}:${step.deliveryId}`,
      artifactPath: step.artifactPath,
      ...(step.artifactDisplay === undefined ? {} : { artifactDisplay: step.artifactDisplay }),
      criteria: step.criteria,
      requiresHitl: step.requiresHitl,
      approverName: step.approverName,
    };
  });
}

/** Check the entire delivery list before starting even an ordinary upstream Worker. */
export function assertStandaloneExecutionSupported(
  deliveries: readonly Pick<CollaborationPlanStep, 'execution'>[],
  capabilities?: CollaborationExecutionCapabilities,
): void {
  const issues = deliveries.flatMap(({ execution }, index) => validateDeliveryExecution(execution, index, capabilities));
  if (issues.length) throw new AgentCollaborationValidationError(issues);
}
