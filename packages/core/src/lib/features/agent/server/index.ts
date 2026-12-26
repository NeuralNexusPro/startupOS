
import { agentManager } from '../runtime';
import { agentSessionService as sessions } from '../session-service';

export { agentManager };
export { validWorkerOwner, type WorkerHistoryOwner } from '../worker-history';
export { bindToolsToSession } from '../../../integrations/pi-agent/tools/bind-session';
export { captureAgentToolReceipt } from './tool-receipt';
export { PersistentAgentManager, persistentAgentManager } from '../persistent-agent-manager';
export * from '../skill-evolution';
export * from '../tools';
export { createOwnedCognitiveProviders } from '../cognitive/provider-factory';
export type { OwnedCognitiveProviderBundle } from '../cognitive/provider-factory';
export type { AgentMemoryOwnership, AgentTaskRuntimeBindingOptions } from '../../../integrations/pi-agent/agent-manager';

// Launcher creates a named session before registering its runtime. Cover that write
// with the same reservation, while retaining the shared store and its file queues.
const createSession: typeof sessions.createSession = request => request.sessionId
  ? agentManager.withRuntimeInitialization(request.sessionId, () => sessions.createSession(
    request, agentManager.initializingItemWorkspace?.(request.sessionId) ? 'item-worker' : undefined,
  ))
  : sessions.createSession(request);
export const agentSessionService = new Proxy(sessions, {
  get: (target, property, receiver) => property === 'createSession' ? createSession : Reflect.get(target, property, receiver),
});
export {
  ContractBoundAgentSkillWorker,
  ContractBoundWorkerError,
  type ContractBoundAgentSkillRuntimePort,
  type ContractBoundRuntimeRequest,
  type ContractBoundRuntimeResult,
  type ContractBoundWorkerInputRefs,
  type ContractBoundWorkerTarget,
} from './contract-bound-worker';
export { assistantWindowService, type AssistantWindowHost, type AssistantNativeHost, type AssistantWindowOptions } from './assistant-window';
