import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { AgentCollaborationValidationError, BoardRequestConflictError, boardRequestId, normalizeBoardRequest, prepareAgentCollaborationRun } from '@originos/core/lib/features/agent-collaboration';
import {
  executeStandaloneWorkItem, isStandaloneItemAnswer, isStandaloneItemHistoryQuery, isStandaloneItemQuestionQuery,
  isStandaloneItemResumeRequest, type StandaloneItemAnswer, type StandaloneItemResumeRequest,
} from '@originos/core/modules/collaboration-runtime/facade';

import {
  advanceBoardRun, answerBoardItemQuestion, boardItemHistory, boardItemQuestion, boardReviewStore, boardStore,
  controlBoardBatch, launchBoardRun, lookupBoardRun, resumeBoardItem,
  type BoardBatchCommand,
} from '@/services/agent-collaboration/board-host';

import { batchCommand, launchRequest, matchesRun, prepareRequest, runCommand, runQuery } from './request';
import { batchResponse, runError, runResponse } from './response';
import { localWorkerUser } from '../../collaboration/task-board/worker-access';
import { boundedBody, RequestTooLarge } from '../bounded-body';

export const dynamic = 'force-dynamic';

const privateHeaders = { 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' };
function itemError(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers: privateHeaders });
}

async function getItemView(request: Request, params: URLSearchParams): Promise<NextResponse> {
  const userId = localWorkerUser(request);
  if (!userId) { return itemError(403, '无权查看该项'); }
  const { view, ...input } = Object.fromEntries(params);
  if (view === 'itemQuestion') {
    if (!isStandaloneItemQuestionQuery(input) || !matchesRun(input)) { return itemError(400, '单项提问查询无效'); }
    const data = await boardItemQuestion(input, userId);
    return NextResponse.json({ data }, { headers: privateHeaders });
  }
  if (!isStandaloneItemHistoryQuery(input) || !matchesRun(input)) { return itemError(400, '单项查询无效'); }
  const data = await boardItemHistory(input, userId);
  return NextResponse.json({ data }, { headers: privateHeaders });
}

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  if (new Set(params.keys()).size !== params.size) { return itemError(400, '协作运行查询无效'); }
  const view = params.get('view');
  if (view === 'itemHistory' || view === 'itemQuestion') { return getItemView(request, params); }
  const query = runQuery.safeParse(Object.fromEntries(params));
  if (!query.success) {
    return NextResponse.json({ error: '协作运行查询无效' }, { status: 400 });
  }
  try {
    if ('requestId' in query.data) {
      const ledger = await lookupBoardRun(boardRequestId(query.data.requestId));
      if (ledger === 'pending') {
        return NextResponse.json({ error: '协作请求仍待核对，请稍后再查' }, { status: 503 });
      }
      return ledger ? runResponse(ledger)
        : NextResponse.json({ error: '协作请求尚无可读取的运行' }, { status: 404 });
    }
    const execution = boardStore();
    const { definitionId, runId, evidenceFor } = query.data;
    if (!runId) {return runResponse(await execution.listStandaloneRuns(definitionId));}
    if (evidenceFor) {
      return NextResponse.json({ data: await execution.readStandaloneEvidence(definitionId, runId, evidenceFor) });
    }
    return runResponse(await execution.inspectStandaloneRun(definitionId, runId));
  } catch (error) {
    // Request lookup's facade returns null for missing records. Thrown errors are faults.
    const missing = !('requestId' in query.data) && (error as NodeJS.ErrnoException)?.code === 'ENOENT';
    return NextResponse.json({ error: runError(error, '无法读取协作运行') }, { status: missing ? 404 : 500 });
  }
}

function itemAnswerPayload(raw: unknown): object | undefined {
  if (!raw || typeof raw !== 'object' || !('action' in raw) || raw.action !== 'answerItemQuestion') { return; }
  const { action: _action, ...input } = raw;
  return input;
}

async function postItemCommand(request: Request, command: StandaloneItemResumeRequest | StandaloneItemAnswer): Promise<NextResponse> {
  if (new URL(request.url).search || !matchesRun(command)) { return itemError(400, '单项操作参数无效'); }
  const userId = localWorkerUser(request);
  if (!userId || !request.headers.has('origin')) { return itemError(403, '无权操作该项'); }
  if ('questionId' in command) {
    const data = await answerBoardItemQuestion(command, userId);
    return NextResponse.json({ data }, { headers: privateHeaders });
  }
  try {
    const data = await resumeBoardItem(command, userId);
    return data ? NextResponse.json({ data }, { headers: privateHeaders }) : itemError(503, '批量协作宿主暂不可用');
  } catch (error) {
    // Registrations can live in another server bundle. Never return the grant provider's diagnostics.
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'STANDALONE_ITEM_ACCESS_DENIED') { return itemError(403, '请核对该项及资料授权'); }
    if (code === 'COLLABORATION_MUTATION_CONFLICT') { return itemError(409, '任务状态已变化，请刷新后核对当前项'); }
    return itemError(500, '单项操作未确认，请查询当前状态');
  }
}

function validationErrorResponse(error: AgentCollaborationValidationError): NextResponse {
  return NextResponse.json({ error: error.message, issues: error.issues }, { status: 400 });
}

// Only explicit pre-reservation failures are safe to report as not accepted.
function launchFailureStatus(error: unknown): number {
  if (error instanceof BoardRequestConflictError) {return 409;}
  if (error instanceof Error && (
    error.message === '已发布的协作版本不存在' || error.message === '只能从已发布的交付契约启动协作'
    || error.message.endsWith(' 的 Agent 类型不可运行') || error.message.includes('.agentId: 所选 Agent 不存在')
  )) {return 400;}
  return 500;
}

async function postBatchCommand(request: Request, command: BoardBatchCommand): Promise<NextResponse> {
  if (new URL(request.url).search) { return NextResponse.json({ error: '批量操作参数无效' }, { status: 400 }); }
  const userId = localWorkerUser(request);
  const retry = command.action === 'retryTask';
  if (!userId || (retry && !request.headers.has('origin'))) {
    return NextResponse.json({ error: '无权操作该批次' }, { status: 403 });
  }
  try {
    const result = await controlBoardBatch(command, userId);
    if (!result) { return NextResponse.json({ error: '批量协作宿主暂不可用' }, { status: 503 }); }
    if (result === 'ordinary' || retry) {
      return NextResponse.json(result === 'ordinary' ? { status: 'ordinary' } : {
        status: 'accepted', definitionId: result.ledger.scope.definitionId, runId: result.ledger.runId,
        definitionVersion: result.ledger.definitionVersion,
      }, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    return batchResponse(result);
  } catch {
    // A journal or grant provider may throw private proof, session and file data.
    return NextResponse.json({ error: '批量操作未确认，请刷新后核对当前状态' }, { status: 409 });
  }
}

async function postLaunch(request: Request, raw: object): Promise<NextResponse> {
  const userId = localWorkerUser(request);
  if ('attachments' in raw) {
    if (!userId || !request.headers.has('origin')) { return itemError(403, '无权使用任务附件'); }
    if (new URL(request.url).search) { return itemError(400, '附件发起参数无效'); }
  }
  const launch = launchRequest.safeParse(raw);
  if (!launch.success) { return itemError(400, '协作运行请求格式或操作无效'); }
  const { action: _action, ...payload } = launch.data;
  let input;
  try { input = normalizeBoardRequest(payload); }
  catch (error) { return itemError(400, error instanceof TypeError ? error.message : '任务要求无效'); }
  try {
    const { ledger, replayed } = await launchBoardRun(input, userId);
    return runResponse(ledger, replayed ? 200 : 201);
  } catch (error) {
    if (error instanceof AgentCollaborationValidationError) { return validationErrorResponse(error); }
    // A TypeError can also occur after a reservation. Unlock editing only on a confirmed negative lookup.
    if (input.attachments && error instanceof TypeError && await lookupBoardRun(input.requestId).catch(() => 'pending') === null) {
      return itemError(400, '任务附件无效或已过期，请移除后重新上传');
    }
    return itemError(launchFailureStatus(error), runError(error, '无法发起协作任务'));
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  let raw: unknown;
  try { raw = await boundedBody(request, 512 * 1024).json(); }
  catch (error) { return error instanceof RequestTooLarge ? itemError(413, '协作运行请求过大') : itemError(400, '协作运行请求格式无效'); }
  if (raw && typeof raw === 'object' && ('attachments' in raw || ('action' in raw && raw.action === 'launch'))) {
    return postLaunch(request, raw);
  }
  const answer = itemAnswerPayload(raw);
  if (answer) { return isStandaloneItemAnswer(answer) ? postItemCommand(request, answer) : itemError(400, '单项应答参数无效'); }
  if (isStandaloneItemResumeRequest(raw)) { return postItemCommand(request, raw); }
  const batch = batchCommand.safeParse(raw);
  if (batch.success) { return postBatchCommand(request, batch.data); }
  const prepared = prepareRequest.safeParse(raw);
  if (!prepared.success) {return NextResponse.json({ error: '协作运行请求格式或操作无效' }, { status: 400 });}
  try {
    const { definitionId, version } = prepared.data;
    const binding = await prepareAgentCollaborationRun(definitionId, version);
    return runResponse(await boardStore().createStandaloneRunLedger(definitionId, binding.runId), 201);
  } catch (error) {
    if (error instanceof AgentCollaborationValidationError) {return validationErrorResponse(error);}
    return NextResponse.json({ error: runError(error, '无法准备协作运行') }, { status: 400 });
  }
}

export async function PATCH(request: Request): Promise<NextResponse> {
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ error: '协作运行请求格式无效' }, { status: 400 }); }
  const parsed = runCommand.safeParse(raw);
  if (!parsed.success) {return NextResponse.json({ error: '协作运行请求或操作无效' }, { status: 400 });}
  const body = parsed.data;
  try {
    if (body.action === 'advance') {
      return runResponse(await advanceBoardRun({
        definitionId: body.definitionId, runId: body.runId,
      }, localWorkerUser(request)));
    }
    if (body.action === 'execute') {
      return runResponse(await executeStandaloneWorkItem(boardStore(), {
        definitionId: body.definitionId, runId: body.runId,
        workItemId: body.workItemId, operationId: body.operationId,
      }));
    }
    if (body.action === 'decide') {
      const execution = boardReviewStore(localWorkerUser(request));
      const ledger = await execution.inspectStandaloneRun(body.definitionId, body.runId);
      const item = ledger.workItems.find((entry) => entry.id === body.workItemId);
      const reviewer = item?.approverName;
      if (!reviewer) {return NextResponse.json({ error: '交付任务缺少指定审批人' }, { status: 400 });}
      const payloadHash = createHash('sha256').update(JSON.stringify({
        decision: body.decision, note: body.note, evidenceHash: item.workerReceipt?.evidenceHash,
      })).digest('hex');
      return runResponse(await execution.decideStandaloneDelivery({
        definitionId: body.definitionId, runId: body.runId, workItemId: body.workItemId,
        operationId: body.operationId, payloadHash,
        approverName: reviewer, decision: body.decision, note: body.note,
        expectedRunRevision: body.expectedRunRevision, expectedWorkItemRevision: body.expectedWorkItemRevision,
      }));
    }
    return NextResponse.json({ error: '协作运行操作无效' }, { status: 400 });
  } catch (error) {
    if (body.action !== 'decide' && error instanceof AgentCollaborationValidationError) {
      return validationErrorResponse(error);
    }
    return NextResponse.json({ error: runError(error, '协作运行操作失败') }, {
      status: body.action === 'advance' ? 500 : 409,
    });
  }
}
