import { getDataRoot } from '../../paths';
import { listUserAgents, type UserAgent } from '../user-registry';
import { AgentCollaborationValidationError, getPublishedAgentCollaboration, validateAgentCollaboration } from './definition';

import type {
  AgentCollaborationDefinition, CollaborationDelivery, CollaborationExecutionCapabilities, CollaborationValidationPurpose, DeliveryExecution,
} from './types';

export interface CollaborationPlanStep {
  readonly deliveryId: string;
  readonly agentId: string;
  readonly agentType: 'assistant' | 'role-agent';
  readonly title: string;
  readonly artifactName: string;
  readonly artifactPath?: string;
  readonly artifactDisplay?: CollaborationDelivery['artifactDisplay'];
  readonly externalInputs: readonly string[];
  readonly dependsOn: readonly string[];
  readonly execution?: Readonly<DeliveryExecution>;
  readonly criteria: CollaborationDelivery['criteria'];
  readonly requiresHitl: boolean;
  readonly approverName?: string;
  readonly notificationConnectorIds: readonly string[];
}

export interface AgentCollaborationExecutionPlan {
  readonly definitionId: string;
  readonly definitionVersion: number;
  readonly goal: string;
  readonly finalDeliverable: string;
  readonly levels: readonly (readonly CollaborationPlanStep[])[];
}

/** Preview every recognized mode, independently of this host's ability to start a run. */
export async function getPublishedAgentCollaborationExecutionPlan(
  definitionId: string,
  version: number,
  root = getDataRoot(),
  availableAgents: readonly Pick<UserAgent, 'id' | 'agentType'>[] = listUserAgents(),
): Promise<AgentCollaborationExecutionPlan> {
  const definition = await getPublishedAgentCollaboration(definitionId, version, root);
  if (!definition || definition.id !== definitionId || definition.version !== version) {
    throw new Error('已发布的协作版本不存在');
  }
  return buildAgentCollaborationExecutionPlan(definition, availableAgents, { supportsForEach: true });
}

/** Compile a published contract for the host. Execution capabilities are never read from the definition. */
export function buildAgentCollaborationExecutionPlan(
  definition: AgentCollaborationDefinition,
  availableAgents: readonly Pick<UserAgent, 'id' | 'agentType'>[],
  capabilities?: CollaborationExecutionCapabilities,
  purpose: CollaborationValidationPurpose = 'current',
): AgentCollaborationExecutionPlan {
  if (definition.status !== 'published') throw new Error('只能从已发布的交付契约启动协作');
  const agentById = new Map(availableAgents.map((agent) => [agent.id, agent]));
  const issues = validateAgentCollaboration(definition, new Set(agentById.keys()), capabilities, purpose);
  if (issues.length > 0) { throw new AgentCollaborationValidationError(issues); }
  const invalidAgent = definition.deliveries.find((delivery) => {
    const type = agentById.get(delivery.agentId)?.agentType;
    return type !== 'assistant' && type !== 'role-agent';
  });
  if (invalidAgent) throw new Error(`交付任务 ${invalidAgent.title} 的 Agent 类型不可运行`);

  const remaining = new Map(definition.deliveries.map((delivery) => [delivery.id, delivery]));
  const completed = new Set<string>();
  const levels: CollaborationPlanStep[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.values()].filter((delivery) => delivery.dependsOn.every((id) => completed.has(id)));
    if (ready.length === 0) throw new Error('交付依赖不能形成循环');
    levels.push(ready.map((delivery) => ({
      deliveryId: delivery.id,
      agentId: delivery.agentId,
      agentType: agentById.get(delivery.agentId)!.agentType as 'assistant' | 'role-agent',
      title: delivery.title,
      artifactName: delivery.artifactName,
      artifactPath: delivery.artifactPath?.trim() || undefined,
      ...(delivery.artifactDisplay === undefined ? {} : { artifactDisplay: delivery.artifactDisplay }),
      externalInputs: delivery.externalInputs ?? [],
      dependsOn: delivery.dependsOn,
      ...(delivery.execution === undefined ? {} : { execution: { ...delivery.execution } }),
      criteria: delivery.criteria,
      requiresHitl: delivery.requiresHitl,
      approverName: delivery.approverName,
      notificationConnectorIds: delivery.notificationConnectorIds,
    })));
    for (const delivery of ready) { remaining.delete(delivery.id); completed.add(delivery.id); }
  }
  return {
    definitionId: definition.id,
    definitionVersion: definition.version,
    goal: definition.goal,
    finalDeliverable: definition.finalDeliverable,
    levels,
  };
}
