import type { AgentCollaborationRunBinding, CollaborationPlanStep } from '../../../lib/features/agent-collaboration';

export interface StandaloneWorkItemPlan {
  readonly id: string;
  readonly deliveryId: string;
  readonly assignedAgentId: string;
  readonly agentType: CollaborationPlanStep['agentType'];
  readonly dependsOn: readonly string[];
  readonly externalInputs: readonly string[];
  readonly inputArtifactRefs: readonly string[];
  readonly outputArtifactRef: string;
  readonly artifactPath?: string;
  readonly criteria: CollaborationPlanStep['criteria'];
  readonly requiresHitl: boolean;
  readonly approverName?: string;
}

export interface StandaloneRunLedger {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly status: 'prepared' | 'running' | 'completed';
  readonly revision: number;
  readonly createdAt: string;
  readonly workItems: readonly StandaloneWorkItemState[];
  readonly operations: readonly StandaloneRunOperation[];
}

export interface StandaloneWorkItemState extends StandaloneWorkItemPlan {
  readonly status: 'pending' | 'running' | 'revision' | 'waiting_hitl' | 'completed' | 'failed';
  readonly revision: number;
  readonly claimOperationId?: string;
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
  readonly operationId: string;
  readonly kind: 'claim' | 'submit' | 'decision' | 'failure';
  readonly workItemId: string;
  readonly payloadHash: string;
  readonly recordedAt: string;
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
      externalInputs: step.externalInputs,
      inputArtifactRefs: step.dependsOn.map((parent) => `artifact:${binding.runId}:${parent}`),
      outputArtifactRef: `artifact:${binding.runId}:${step.deliveryId}`,
      artifactPath: step.artifactPath,
      criteria: step.criteria,
      requiresHitl: step.requiresHitl,
      approverName: step.approverName,
    };
  });
}
