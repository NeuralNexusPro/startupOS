import type { WorkerSessionSelection } from './worker-session';
import type { BoardLaunchRequest, listLaunchableAgentCollaborations } from '@originos/core/lib/features/agent-collaboration';
import type { StandaloneRunLedger, StandaloneTaskBoardRun, SupervisorTaskBoardProjection } from '@originos/core/modules/collaboration-runtime/facade';

export {
  createWorkerSessionReader, type WorkerSessionReader, type WorkerSessionSelection, type WorkerSessionScope,
  type WorkerSessionState, type WorkerSessionError, type WorkerSessionEvent, type WorkerSessionPreview,
} from './worker-session';

export type LaunchRequest = BoardLaunchRequest;
export type LaunchTarget = Awaited<ReturnType<typeof listLaunchableAgentCollaborations>>[number];
export type BoardProjection = SupervisorTaskBoardProjection;
export type BoardRun = StandaloneTaskBoardRun;
export type RunRef = Pick<BoardRun, 'definitionId' | 'runId'>;
export type BoardTask = BoardRun['tasks'][number] & { projectId?: string };

/** Only the current attempt has a verified session ID in the board detail. */
export function workerSessionSelection(
  task: BoardTask, attemptId = task.executionSession?.attemptId,
): WorkerSessionSelection | undefined {
  const { standalone, runId, executionSession: session } = task;
  if (task.source !== 'standalone' || !standalone || !runId || !session || !attemptId
    || (task.assignedTo && task.assignedTo !== session.agentId)) { return; }
  const selection = {
    definitionId: standalone.definitionId, runId, workItemId: task.id, attemptId,
    ...(session.itemId === undefined ? {} : { itemId: session.itemId }),
    agentId: session.agentId, agentType: session.agentType,
  };
  if (attemptId !== session.attemptId) {
    return session.previousAttemptIds?.includes(attemptId) ? selection : undefined;
  }
  if (session.status !== 'available' || !session.sessionId || session.sessionId === runId) { return; }
  return { ...selection, expectedSessionId: session.sessionId };
}

export function expiredTask(task: BoardTask): boolean {
  return task.status === 'running' && Boolean(task.standalone?.leaseExpiresAt
    && Date.parse(task.standalone.leaseExpiresAt) <= Date.now());
}

const runs = '/api/agent-collaborations/runs';
export class BoardRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function read<T>(url: string, init: RequestInit = { cache: 'no-store' }): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new BoardRequestError(body.error || `请求失败（${response.status}）`, response.status);
  }
  return response.json() as Promise<T>;
}

async function command(method: 'POST' | 'PATCH', body: object): Promise<StandaloneRunLedger> {
  const result = await read<{ data: StandaloneRunLedger }>(runs, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(method === 'POST' ? 30000 : 300000),
  });
  return result.data;
}

export const boardApi = {
  projection(query: Record<string, string> = {}): Promise<BoardProjection> {
    const search = new URLSearchParams(query).toString();
    return read(`/api/collaboration/task-board${search ? `?${search}` : ''}`);
  },
  async targets(): Promise<LaunchTarget[]> {
    return (await read<{ data: LaunchTarget[] }>('/api/agent-collaborations?view=launchable')).data;
  },
  launch: (request: LaunchRequest) => command('POST', { action: 'launch', ...request }),
  async lookup(requestId: string): Promise<StandaloneRunLedger> {
    return (await read<{ data: StandaloneRunLedger }>(`${runs}?${new URLSearchParams({ requestId })}`)).data;
  },
  advance: ({ definitionId, runId }: RunRef) => command('PATCH', { action: 'advance', definitionId, runId }),
  deliver(task: BoardTask, decision?: 'approve' | 'reject' | 'revise', note?: string): Promise<StandaloneRunLedger> {
    const item = task.standalone;
    if (!item || !task.runId) { throw new Error('无法定位交付任务'); }
    return command('PATCH', {
      definitionId: item.definitionId, runId: task.runId, workItemId: task.id, operationId: crypto.randomUUID(),
      ...(decision ? { action: 'decide', decision, note, expectedRunRevision: item.runRevision,
        expectedWorkItemRevision: item.workItemRevision } : { action: 'execute' }),
    });
  },
};
