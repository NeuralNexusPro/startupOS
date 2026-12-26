export interface BoardAttachment {
  id: string;
  name: string;
  size: number;
  sha256: string;
}

export interface DeliveryCriterion {
  id: string;
  description: string;
  check: 'artifact_exists' | 'human';
}

/** Omission preserves a legacy delivery. A limit of one still means once per item. */
export type DeliveryExecution =
  | { mode: 'once'; maxConcurrency?: never }
  | { mode: 'forEach'; maxConcurrency: number };

/** Supplied by the host, never part of a definition, request or frozen plan. */
export interface CollaborationExecutionCapabilities {
  readonly supportsForEach: boolean;
  /** Optional local policy, evaluated against the same snapshot that will be published or launched. */
  readonly permitsBatch?: (definition: AgentCollaborationDefinition) => boolean;
}

/** Omission keeps the original file behavior. Never infer a preview permission from the name. */
export type ArtifactDisplay = 'default' | 'markdown' | 'html';

/** Only inspection of an existing frozen plan may use the pre-display path rules. */
export type CollaborationValidationPurpose = 'current' | 'inspect-frozen';

export interface CollaborationDelivery {
  id: string;
  agentId: string;
  title: string;
  artifactName: string;
  /** Relative to this collaboration run's artifact directory. */
  artifactPath?: string;
  artifactDisplay?: ArtifactDisplay;
  /** Inputs supplied by the user rather than an upstream delivery. */
  externalInputs?: string[];
  criteria: DeliveryCriterion[];
  dependsOn: string[];
  execution?: DeliveryExecution;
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

export type CollaborationFlowData = Pick<AgentCollaborationDefinition,
  'name' | 'goal' | 'finalDeliverable' | 'deliveries' | 'editorLayout'>;

export interface CollaborationValidationIssue {
  path: string;
  message: string;
}
