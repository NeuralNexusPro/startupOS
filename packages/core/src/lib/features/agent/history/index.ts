import { agentSessionService } from '../session-service';
import type { WorkerHistory, WorkerHistoryOwner } from '../worker-history';

export type { WorkerHistory, WorkerHistoryEvent, WorkerHistoryOwner } from '../worker-history';

/** Read-only API, deliberately independent of the Agent runtime, tools and launcher. */
export function readWorkerHistory(owner: WorkerHistoryOwner, legacy: boolean): Promise<WorkerHistory | null> {
  return agentSessionService.readWorkerHistory(owner, legacy);
}
