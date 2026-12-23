/**
 * Electron Integration Facade
 *
 * Public API for the Electron integration surface. Aggregates the most
 * consumed symbols from env / ipc-protocol / window / local-fs /
 * local-agent. Explicit re-exports only (no `export *`
 * of whole directories); implementation files stay the source of truth.
 *
 * workspace-paths 不进入本门面：其顶层 `node:path` / `node:fs` 导入一旦被
 * 门面连带打包进浏览器 bundle，会在客户端以 `require is not defined` 崩溃
 * （dev electron 混合渲染场景）。消费方一律走深路径
 * `@originos/core/lib/integrations/electron/workspace-paths`。
 *
 * Consumers may still use deep-path entries (e.g.
 * `@originos/core/lib/integrations/electron/ipc-protocol`) — those remain
 * explicit exports entries as a transitional state (AG.11 will continue
 * consolidating deep paths into facades).
 */

export { isElectron, getElectronBridge, getIpcRenderer } from './env';
export type { AssistantWindowBridge, ElectronBridge } from './env';

export {
  ASSISTANT_WINDOW_VERSION,
  assistantTurnRef,
  assistantWindowFailure,
  assistantWindowSuccess,
  parseAssistantWindowDetach,
  parseAssistantWindowRequest,
  isAssistantWindowErrorCode,
} from '../pi-agent/assistant-window';
export type {
  AssistantWindowScopeV1,
  AssistantWindowIdentityV1,
  AssistantWindowDetachV1,
  AssistantTurnV1,
  AssistantWindowOperation,
  AssistantWindowRequestV1,
  AssistantWindowErrorCode,
  AssistantWindowErrorV1,
  AssistantExecutionV1,
  AssistantClosePreviewV1,
  AssistantCloseResultV1,
  AssistantWindowSessionV1,
  AssistantWindowDataV1,
  AssistantWindowFailureV1,
  AssistantWindowResponseV1,
  AssistantStreamItemV1,
  AssistantStreamEventV1,
  AssistantStreamFrameV1,
  AssistantTaskEventV1,
} from '../pi-agent/assistant-window';

export {
  IPC_CHANNELS,
} from './ipc-protocol';
export type {
  IpcChannel,
  IpcResponse,
  WorkspaceUploadFileInput,
  WorkspaceUploadRequest,
  WorkspaceUploadedFile,
  WorkspaceUploadResponse,
  ExportableEntryType,
  EntryExportRequest,
  EntryExportResponse,
  AgentProjectStartRequest,
  AgentProjectStartResponse,
  AgentProjectMessageRequest,
  AgentProjectMessageResponse,
  AgentProjectStopRequest,
  AgentProjectStopResponse,
  AgentProjectAbortRequest,
  AgentProjectAbortResponse,
  AgentProjectStreamEvent,
} from './ipc-protocol';
export type {
  SkillEvolutionRequest,
  SkillEvolutionResult,
  SkillContentRequest,
  SkillContentResponse,
  SkillExecutionCompleteRequest,
  SkillExecutionCompleteResponse,
  SkillExecutionMessageRequest,
  SkillExecutionMessageResponse,
  SkillExecutionStartRequest,
  SkillExecutionStartResponse,
  SkillExecutionStreamEvent,
  SkillExecutionStreamRequest,
  SkillExecutionTimelineRequest,
  SkillExecutionTimelineResponse,
  SkillListRequest,
  SkillListResponse,
  SkillSessionsRequest,
  SkillSessionsResponse,
} from './ipc-protocol';
export type {
  Project,
  ProjectListItem,
  CreateProjectRequest,
  UpdateProjectRequest,
  ProjectQuery,
} from './ipc-protocol';
export type {
  OntologyEntity,
  OntologyRelation,
} from './ipc-protocol';
export type {
  UserAgent,
  UserSkill,
} from './ipc-protocol';

export {
  createNativeWindow,
  closeNativeWindow,
  focusNativeWindow,
  minimizeNativeWindow,
  maximizeNativeWindow,
  subscribeToNativeWindowClosed,
  sendDockAction,
  syncDockApps,
  onDockAppsSync,
} from './window';
export type { NativeWindowConfig } from './window';

export {
  readLocalFile,
  writeLocalFile,
  listLocalFiles,
  deleteLocalFile,
  openLocalFile,
  watchLocalPath,
  unwatchLocalPath,
  subscribeToLocalFsChanges,
} from './local-fs';
export type { ElectronFileEntry, ElectronReadFileResult } from './local-fs';

export {
  startLocalAgent,
  stopLocalAgent,
  sendLocalAgentMessage,
  abortLocalAgent,
  subscribeToLocalAgentEvents,
} from './local-agent';
export type { LocalAgentConfig, LocalAgentEventEnvelope } from './local-agent';

export {
  ASSISTANT_WINDOW_ENDPOINT,
  detachAssistantWindowDocument,
  requestAssistantWindow,
  sendAssistantWindowStream,
  watchAssistantWindowTask,
} from './services/assistant-window';
export type { AssistantStreamHandlers } from './services/assistant-window';
export type { AssistantWindowCallV1 } from './services/agent-session';
