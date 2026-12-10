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
  readonly requiresHitl: boolean;
  readonly approverName?: string;
}

export interface StandaloneRunLedger {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly status: 'prepared';
  readonly revision: 0;
  readonly createdAt: string;
  readonly workItems: readonly StandaloneWorkItemPlan[];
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
      requiresHitl: step.requiresHitl,
      approverName: step.approverName,
    };
  });
}
