export interface DeliveryCriterion {
  id: string;
  description: string;
  check: 'artifact_exists' | 'human';
}

export interface CollaborationDelivery {
  id: string;
  agentId: string;
  title: string;
  artifactName: string;
  criteria: DeliveryCriterion[];
  dependsOn: string[];
  requiresHitl: boolean;
  approverName?: string;
  notificationConnectorIds: string[];
}

export interface AgentCollaborationDefinition {
  id: string;
  name: string;
  goal: string;
  finalDeliverable: string;
  deliveries: CollaborationDelivery[];
  version: number;
  status: 'draft' | 'published';
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationValidationIssue {
  path: string;
  message: string;
}
