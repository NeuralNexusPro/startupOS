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
  /** Relative to this collaboration run's artifact directory. */
  artifactPath?: string;
  /** Inputs supplied by the user rather than an upstream delivery. */
  externalInputs?: string[];
  criteria: DeliveryCriterion[];
  dependsOn: string[];
  requiresHitl: boolean;
  approverName?: string;
  notificationConnectorIds: string[];
}

/** Optional presentation metadata. Never used to resolve execution order. */
export interface CollaborationEditorLayout {
  schemaVersion: 1;
  nodes: Record<string, { x: number; y: number }>;
  viewport: { x: number; y: number; zoom: number };
}

export interface AgentCollaborationDefinition {
  id: string;
  name: string;
  goal: string;
  finalDeliverable: string;
  deliveries: CollaborationDelivery[];
  editorLayout?: CollaborationEditorLayout;
  version: number;
  status: 'draft' | 'published';
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationValidationIssue {
  path: string;
  message: string;
}
