/**
 * Facade — 公共 API（组装层）
 *
 * Story 9.38 迁移后，API Routes 改为直接 import from '../../../modules/collaboration-runtime/facade'
 *
 * createSession / listSessions 等函数与旧 lib/collaboration-runtime-service 接口兼容。
 */

import { eventEmitter } from "./event-bus";
import { createSession as _createSession } from "./session-store";

// ============================================================================
// Re-export — session-store 公共 API
// ============================================================================
export type { CreateSessionInput } from "./session-store";
export { listSessions, getSession, getBlackboardState, getEvents } from "./session-store";

// ============================================================================
// Re-export — event-bus 公共 API
// ============================================================================
export type { SseClient } from "./event-bus";
export { subscribeToEvents, subscribeToRuntimeEvents, unsubscribeFromEvents, clientDisconnected } from "./event-bus";

// ============================================================================
// Re-export — dag-runner 公共 API
// ============================================================================
export { executeSession, abortSession, synchronizeFormalRunSnapshot } from "./dag-runner";
export {
  CollaborationExecutionStore,
  type CollaborationExecutionPort,
  type CollaborationRunSnapshot,
  type CollaborationWorkItem,
  type SolutionTaskBinding,
  type StartCollaborationRunInput,
  type WorkItemExecutionRequest,
  type WorkItemAttempt,
  type WorkerReceipt,
  type VerifierResult,
  type EvidenceReceipt,
  type WorkItemWorkerPort,
  type WorkItemVerifierPort,
  type WorkItemEvidenceSink,
  type CollaborationExecutionDependencies,
  type AcceptedExternalOutputInput,
  type AcceptedExternalOutputResult,
  type CollaborationRunStatus,
  type CollaborationRunTerminalStatus,
  type WorkItemStatus,
  type AttemptStatus,
  type WorkItemUsage,
  type WorkItemExecutionStage,
  type WorkItemReadinessInput,
  type WorkItemReadinessResult,
  type WorkItemReadinessReceipt,
  type WorkItemReadinessPort,
  type WorkerExecutionInput,
  type VerifierExecutionInput,
  type OutcomeCommitInput,
  type OutcomeReceipt,
  type WorkItemOutcomePort,
  type EvidenceSubmissionInput,
  type WorkItemHitlRequest,
  type WorkItemHitlPort,
  type HitlOpenInput,
  type HitlDecision,
  type HitlTrigger,
  type ResolveWorkItemHitlInput,
  type CollaborationMutationLockPort,
  type WorkItemStageClaim,
  type WorkItemHandoffCandidate,
  type ListWorkItemHandoffCandidatesInput,
  type WorkItemHandoffInput,
  type WorkItemHandoffReceipt,
  type WorkItemHandoffResult,
  FileCollaborationMutationLock,
  CollaborationMutationConflictError,
  CollaborationReconciliationError,
  CollaborationWorkItemHandoffError,
} from "./contract-execution";
export { createAgentTaskEvidenceSink } from "./task-runtime-evidence-sink";
export {
  launchStandaloneBoardRun, findStandaloneBoardRun, advanceStandaloneBoardRun,
  retryStandaloneTask, type StandaloneTaskRetryRequest,
  isStandaloneItemHistoryQuery, readStandaloneItemHistory,
  type StandaloneItemHistoryQuery, type StandaloneItemHistoryEntry, type StandaloneItemHistoryResult,
  type StandaloneBoardReconciliationRequest, type StandaloneBoardRecoveryRequest,
} from './standalone-board';
export {
  isStandaloneItemResumeRequest, StandaloneItemResumeAccessError,
  type StandaloneItemResumeRequest, type StandaloneItemResumeReceipt,
} from './standalone-item-resumption';
export type {
  StandaloneItemExecutionHost, StandaloneItemSessionCall, StandaloneItemSessionFile, StandaloneItemSessionHost, StandaloneItemSessionReader,
  StandaloneItemSessionResult, StandaloneItemSessionSource,
} from './standalone-item-session-result';
export { readManagedItemSessionResult } from './standalone-item-session';
export {
  isStandaloneItemQuestionQuery, isStandaloneItemAnswer, type StandaloneItemQuestion, type StandaloneItemAnswer,
} from './standalone-item-questions';
export type { StandaloneItemSupplement } from './standalone-item-schema';
export {
  isStandaloneDeliverablesQuery, isStandaloneDeliverableFileQuery,
  readStandaloneDeliverables, readStandaloneDeliverableFile,
  type StandaloneDeliverable, type StandaloneDeliverableAccess, type StandaloneDeliverableScope,
  type StandaloneDeliverablesQuery, type StandaloneDeliverablesResult,
  type StandaloneDeliverableFileQuery, type StandaloneDeliverableFileResult,
} from './standalone-deliverables';
export { standaloneBatchDecisionPayloadHash } from './standalone-batch-handoff';
export { standaloneStopProgress } from './standalone-batch-stage';
export type { StandaloneBatchUpstream } from './standalone-batch-upstream';
export { resolveStandaloneWorkerIdentity } from './standalone-worker-identity';
export type { StandaloneItemCompletionProof, StandaloneItemSupervision } from './standalone-execution-supervision';
export type {
  InspectStandaloneItemRecovery, StandaloneBatchCancellationRequest, StandaloneItemObservation,
  StandaloneItemReconciliationRequest, StandaloneItemRecoveryTicket, StandaloneItemRenewalRequest,
} from './standalone-item-recovery';
export {
  StandaloneBoardHost, StandaloneItemCapacity, type StandaloneBoardHostOptions, type StandaloneBoardCancellationRequest,
} from './standalone-board-host';
export {
  executeStandaloneBatchItem, executeStandaloneWorkItem, type StandaloneItemExecution, type StandaloneItemExecutionPorts,
  type StandaloneRunExecutionPorts,
} from './standalone-run-executor';
export type {
  StandaloneItemAttempt, StandaloneItemClaim, StandaloneItemLocator, StandaloneItemReceipt, StandaloneItemScope,
} from './standalone-item-receipt';
export type {
  StandaloneItemAccess, StandaloneItemGrant, StandaloneItemHost, StandaloneItemToolParameters,
  StandaloneSupplementGrant, StandaloneSupplementScope,
} from './standalone-item-tool';
export {
  isStandaloneWorkerSessionQuery, readStandaloneWorkerSession,
  type StandaloneExecutionSession, type StandaloneWorkerSessionAccess, type StandaloneWorkerSessionQuery,
  type StandaloneWorkerSessionResult, type StandaloneWorkerSessionEvent,
} from './standalone-worker-session';
export {
  createStandaloneBatchWorker, isCapturedStandaloneBatchReceipt, originOSStandaloneWorker,
  type StandaloneItemWorkerResult, type StandaloneWorkerPort, type StandaloneWorkerRequest, type StandaloneWorkerResult,
} from './standalone-agent-worker';
export {
  verifyStandaloneBatchReceipt, type StandaloneBatchAttempt, type StandaloneBatchCandidate,
  type StandaloneBatchGrant, type StandaloneBatchHost,
  type StandaloneBatchInput, type StandaloneBatchManifest, type StandaloneBatchReceipt, type StandaloneBatchScope,
  type StandaloneBatchToolParameters, type StandaloneBatchToolResult,
} from './standalone-batch-manifest';
export {
  openPathBatchDirectory, capturePathBatch, checkPathBatch, reopenPathBatch, reopenPathBatchItem,
} from './standalone-path-batch';
export type {
  StandaloneBatch, StandaloneBatchItem, StandaloneBatchItemAttempt, StandaloneRunLedger, StandaloneWorkItemState,
} from './standalone-work-item-plan';
export {
  isStandaloneBatchProgressQuery, readStandaloneBatchProgress, isStandaloneBatchCandidateQuery, readStandaloneBatchCandidate,
  type StandaloneBatchObserverScope, type StandaloneBatchWorkbench, type StandaloneBatchProgressAccess,
  type StandaloneBatchProgressQuery, type StandaloneBatchProgressCursor, type StandaloneBatchProgress,
  type StandaloneBatchProgressCounts, type StandaloneBatchProgressItem, type StandaloneBatchProgressResult,
  type StandaloneBatchArtifact, type StandaloneBatchCandidateQuery, type StandaloneBatchCandidateResult,
} from './standalone-batch-progress';
export {
  assertCollaborationArtifactIdentifier,
  collaborationArtifactPath,
  createCollaborationArtifactRef,
  parseCollaborationArtifactRef,
} from './artifact-reference';
export {
  getSupervisorWorkItemRuntimePort,
  registerSupervisorWorkItemRuntimePort,
  type AdvanceSupervisorWorkItemsInput,
  type BindSupervisorWorkItemInput,
  type BindSupervisorWorkItemResult,
  type SupervisorWorkItemBindingReceipt,
  type SupervisorWorkItemDesignGap,
  type SupervisorWorkItemRuntimePort,
} from './supervisor-workitem-runtime';

// ============================================================================
// Re-export — hitl-dispatcher 公共 API
// ============================================================================
export { sendMessageToSupervisor, respondToHumanReview } from "./hitl-dispatcher";

// ============================================================================
// createSession — 组装层：注入 eventEmitter
// ============================================================================
import type { CollaborationSession } from "../../../modules/collaboration-runtime/session/types";
import type { CreateSessionInput } from "./session-store";

export async function createSession(input: CreateSessionInput): Promise<CollaborationSession> {
  // AG.2: agentDefinitionParser 通过动态 import 从 lib/integrations 获取，
  // 避免在模块顶层 import @/lib/**（违反模块边界规约）。
  const { parseAgentDefinition, parseToolDefinition } = await import("../../../lib/integrations/pi-agent/persistent-agent");
  return _createSession(input, eventEmitter, { parseAgentDefinition, parseToolDefinition });
}

export { getSessionTaskSnapshot } from './protocol-snapshot';
export {
  readSupervisorTaskBoard,
  type StandaloneBoardItem,
  type StandaloneTaskBoardRun,
  type SupervisorTaskAcceptance,
  type SupervisorTaskArtifact,
  type SupervisorTaskBoardConversation,
  type SupervisorTaskBoardConversationEntry,
  type SupervisorTaskBoardProject,
  type SupervisorTaskBoardProjection,
  type SupervisorTaskBoardStatus,
  type SupervisorTaskBoardTask,
  type SupervisorTaskDataChange,
  type SupervisorTaskFailure,
} from './task-board-projection';

export { prepareWorkerChatImages, readCollaborationRunImages } from './chat-images';
