import { boardRunsUrl as runs, dispatchBatch, pendingAcceptance, rememberAcceptance, type BatchAcceptance, type BoardCommand } from './batch-bridge';
import { validBoardFiles } from './board-attachments';
import { answerItemQuestion, itemHistory, itemQuestion, submitItem } from './board-items';
import { definitions } from './definitions';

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
export type { ItemCommand, ItemHistory, ItemQuery } from './board-items';
export type { StandaloneBoardItem as BoardItem } from '@originos/core/modules/collaboration-runtime/facade';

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
    mode: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(method === 'POST' ? 30000 : 300000),
  });
  return result.data;
}

const rejected = {
  400: '协作运行请求无效', 403: '无权执行这次协作', 409: '发起请求与已有协作任务冲突', 503: '后台执行服务暂不可用',
};
const uncertain = (): BoardRequestError => new BoardRequestError('暂时无法确认协作运行，请核对进度', 503);
const sending = new Set<string>();

// TaskConversation passes a fresh RunRef to its immediate advance callback. Consume
// the receipt once there, without suppressing a later user command or a decision.
const batchReceipts = new Set<string>();
export const isBatchRun = (ledger: StandaloneRunLedger): boolean =>
  Array.isArray(ledger?.workItems) && ledger.workItems.some(item => item?.execution?.mode === 'forEach');

function received(ledger: StandaloneRunLedger): StandaloneRunLedger {
  if (isBatchRun(ledger)) {
    // A sender can unmount before consuming its receipt. Retain no ledger or message.
    if (batchReceipts.size >= 64) { batchReceipts.delete(batchReceipts.values().next().value!); }
    batchReceipts.add(JSON.stringify([ledger.scope.definitionId, ledger.runId]));
  }
  return ledger;
}

export function takeBatchReceipt({ definitionId, runId }: RunRef): boolean {
  return batchReceipts.delete(JSON.stringify([definitionId, runId]));
}

async function inspect(query: Record<string, string>, accepted?: BatchAcceptance): Promise<StandaloneRunLedger> {
  let ledger: StandaloneRunLedger;
  try {
    ledger = (await read<{ data: StandaloneRunLedger }>(`${runs}?${new URLSearchParams(query)}`)).data;
  } catch (error) {
    // Even a 404 while reflecting an accepted IPC launch must not unlock a resend.
    if (accepted) { throw uncertain(); }
    throw error;
  }
  if (accepted && (ledger?.scope?.kind !== 'agent-collaboration' || ledger.scope.definitionId !== accepted.definitionId
      || ledger.runId !== accepted.runId || ledger.definitionVersion !== accepted.definitionVersion || !isBatchRun(ledger))) { throw uncertain(); }
  return ledger;
}

async function lookup(requestId: string): Promise<StandaloneRunLedger> {
  const accepted = pendingAcceptance(requestId);
  const ledger = await inspect({ requestId }, accepted);
  if (accepted) { rememberAcceptance(requestId, undefined); }
  return ledger;
}

function ordinaryCommand(input: BoardCommand): Promise<StandaloneRunLedger> {
  if (input.action !== 'retryTask') { return command(input.action === 'launch' ? 'POST' : 'PATCH', input); }
  const { definitionId, runId, workItemId, operationId } = input;
  return command('PATCH', { action: 'execute', definitionId, runId, workItemId, operationId });
}

function verifyChange(input: BoardCommand, ledger: StandaloneRunLedger): void {
  if (input.action !== 'retryTask' && input.action !== 'decide') { return; }
  const item = ledger.workItems.find(entry => entry?.id === input.workItemId);
  if (!item || !(ledger.revision > input.expectedRunRevision && item.revision > input.expectedWorkItemRevision)) {
    throw uncertain();
  }
  if (input.action === 'decide' && (item.approvalReceipt?.operationId !== input.operationId
    || item.approvalReceipt.decision !== input.decision)) { throw uncertain(); }
}

async function dispatch(input: BoardCommand): Promise<StandaloneRunLedger> {
  const reply = await dispatchBatch(input);
  if (reply.status === 'ordinary') { return ordinaryCommand(input); }
  if (reply.status === 'rejected') {
    const message = input.action === 'retryTask' && reply.code === 409
      ? '当前任务状态或版本不允许重试，请关闭详情后重新查看。' : rejected[reply.code];
    throw new BoardRequestError(message, reply.code);
  }
  if (reply.status !== 'accepted' || reply.definitionId !== input.definitionId) { throw uncertain(); }
  if (input.action === 'launch') {
    if (reply.definitionVersion !== input.version) { throw uncertain(); }
    rememberAcceptance(input.requestId, reply);
    return lookup(input.requestId);
  }
  if (reply.runId !== input.runId) { throw uncertain(); }
  const ledger = await inspect({ definitionId: input.definitionId, runId: input.runId }, reply);
  verifyChange(input, ledger);
  return ledger;
}

export const boardApi = {
  itemHistory, itemQuestion, answerItemQuestion, submitItem,
  projection(query: Record<string, string> = {}): Promise<BoardProjection> {
    const search = new URLSearchParams(query).toString();
    return read(`/api/collaboration/task-board${search ? `?${search}` : ''}`);
  },
  targets: definitions.launchable,
  async launch({ definitionId, version, requestId, message, attachments }: LaunchRequest): Promise<StandaloneRunLedger> {
    if (attachments !== undefined && !validBoardFiles(attachments)) { throw new BoardRequestError('请核对任务附件', 400); }
    if (sending.has(requestId) || pendingAcceptance(requestId)) { throw uncertain(); }
    sending.add(requestId);
    try {
      return received(await dispatch({
        action: 'launch', definitionId, version, requestId, message, ...(attachments && { attachments }),
      }));
    } finally { sending.delete(requestId); }
  },
  async lookup(requestId: string): Promise<StandaloneRunLedger> {
    if (sending.has(requestId)) { throw uncertain(); }
    return received(await lookup(requestId));
  },
  advance: ({ definitionId, runId }: RunRef): Promise<StandaloneRunLedger> => dispatch({ action: 'advance', definitionId, runId }),
  deliver(task: BoardTask, decision?: 'approve' | 'reject' | 'revise', note?: string): Promise<StandaloneRunLedger> {
    const item = task.standalone;
    if (!item || !task.runId) { throw new Error('无法定位交付任务'); }
    const target = { definitionId: item.definitionId, runId: task.runId, workItemId: task.id, operationId: crypto.randomUUID() };
    const snapshot = { expectedRunRevision: item.runRevision, expectedWorkItemRevision: item.workItemRevision };
    if (decision) {
      const input = { ...target, action: 'decide', decision, note, ...snapshot } as const;
      return item.requestId ? dispatch(input) : command('PATCH', input);
    }
    if (!item.requestId) { return command('PATCH', { ...target, action: 'execute' }); }
    return dispatch({ ...target, action: 'retryTask', ...snapshot });
  },
};
