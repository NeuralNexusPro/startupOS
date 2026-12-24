import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { AgentCollaborationValidationError, BoardRequestConflictError, boardRequestId, normalizeBoardRequest, prepareAgentCollaborationRun } from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '@originos/core/lib/features/solution';
import { CollaborationExecutionStore, advanceStandaloneBoardRun, executeStandaloneWorkItem, findStandaloneBoardRun, launchStandaloneBoardRun } from '@originos/core/modules/collaboration-runtime/facade';

import { publicWorkerError } from '@/services/agent-collaboration/worker-error';

import { launchRequest, prepareRequest, runCommand, runQuery } from './request';
import { runResponse } from './response';

export const dynamic = 'force-dynamic';

function store(): CollaborationExecutionStore {
  const contracts = new SolutionExecutionContractStore();
  return new CollaborationExecutionStore({
    load: (input) => contracts.load(input),
    verifyIntegrity: async (contract) => contracts.verifyIntegrity(contract),
  });
}

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const query = runQuery.safeParse(Object.fromEntries(params));
  if (!query.success || [...params.keys()].some((key) => params.getAll(key).length !== 1)) {
    return NextResponse.json({ error: '协作运行查询无效' }, { status: 400 });
  }
  try {
    const execution = store();
    if ('requestId' in query.data) {
      const ledger = await findStandaloneBoardRun(execution, boardRequestId(query.data.requestId));
      return ledger ? runResponse(ledger)
        : NextResponse.json({ error: '协作请求尚无可读取的运行' }, { status: 404 });
    }
    const { definitionId, runId, evidenceFor } = query.data;
    if (!runId) {return runResponse(await execution.listStandaloneRuns(definitionId));}
    if (evidenceFor) {
      return NextResponse.json({ data: await execution.readStandaloneEvidence(definitionId, runId, evidenceFor) });
    }
    return runResponse(await execution.inspectStandaloneRun(definitionId, runId));
  } catch (error) {
    // Request lookup's facade returns null for missing records. Thrown errors are faults.
    const missing = !('requestId' in query.data) && (error as NodeJS.ErrnoException)?.code === 'ENOENT';
    return NextResponse.json({ error: error instanceof Error ? error.message : '无法读取协作运行' }, { status: missing ? 404 : 500 });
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

export async function POST(request: Request): Promise<NextResponse> {
  let raw: unknown;
  try { raw = await request.json(); }
  catch { return NextResponse.json({ error: '协作运行请求格式无效' }, { status: 400 }); }
  const launch = launchRequest.safeParse(raw);
  if (launch.success) {
    const { requestId, definitionId, version, message } = launch.data;
    let input;
    try { input = normalizeBoardRequest({ requestId, definitionId, version, message }); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : '任务要求无效' }, { status: 400 }); }
    try {
      const { ledger, replayed } = await launchStandaloneBoardRun(store(), input);
      return runResponse(ledger, replayed ? 200 : 201);
    } catch (error) {
      if (error instanceof AgentCollaborationValidationError) {return validationErrorResponse(error);}
      return NextResponse.json({ error: error instanceof Error ? error.message : '无法发起协作任务' }, {
        status: launchFailureStatus(error),
      });
    }
  }
  const prepared = prepareRequest.safeParse(raw);
  if (!prepared.success) {return NextResponse.json({ error: '协作运行请求格式或操作无效' }, { status: 400 });}
  try {
    const { definitionId, version } = prepared.data;
    const binding = await prepareAgentCollaborationRun(definitionId, version);
    return runResponse(await store().createStandaloneRunLedger(definitionId, binding.runId), 201);
  } catch (error) {
    if (error instanceof AgentCollaborationValidationError) {return validationErrorResponse(error);}
    return NextResponse.json({ error: error instanceof Error ? error.message : '无法准备协作运行' }, { status: 400 });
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
      return runResponse(await advanceStandaloneBoardRun(store(), {
        definitionId: body.definitionId, runId: body.runId,
      }));
    }
    if (body.action === 'execute') {
      return runResponse(await executeStandaloneWorkItem(store(), {
        definitionId: body.definitionId, runId: body.runId,
        workItemId: body.workItemId, operationId: body.operationId,
      }));
    }
    if (body.action === 'decide') {
      const execution = store();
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
    return NextResponse.json({ error: error instanceof Error ? publicWorkerError(error.message) : '协作运行操作失败' }, {
      status: body.action === 'advance' ? 500 : 409,
    });
  }
}
