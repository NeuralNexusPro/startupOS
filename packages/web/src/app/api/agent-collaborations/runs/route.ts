import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { prepareAgentCollaborationRun } from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '@originos/core/lib/features/solution';
import { CollaborationExecutionStore, executeStandaloneWorkItem } from '@originos/core/modules/collaboration-runtime/facade';

export const dynamic = 'force-dynamic';

function store(): CollaborationExecutionStore {
  const contracts = new SolutionExecutionContractStore();
  return new CollaborationExecutionStore({
    load: (input) => contracts.load(input),
    verifyIntegrity: async (contract) => contracts.verifyIntegrity(contract),
  });
}

export async function GET(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const definitionId = url.searchParams.get('definitionId') ?? '';
  const runId = url.searchParams.get('runId') ?? '';
  if (!definitionId) {return NextResponse.json({ error: '协作运行标识无效' }, { status: 400 });}
  try {
    const execution = store();
    if (!runId) {return NextResponse.json({ data: await execution.listStandaloneRuns(definitionId) });}
    const workItemId = url.searchParams.get('evidenceFor');
    return NextResponse.json({ data: workItemId
      ? await execution.readStandaloneEvidence(definitionId, runId, workItemId)
      : await execution.inspectStandaloneRun(definitionId, runId) });
  }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : '无法读取协作运行' }, { status: 404 }); }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as { definitionId?: string; version?: number };
    if (!body.definitionId || !Number.isSafeInteger(body.version) || (body.version ?? 0) < 1) {
      return NextResponse.json({ error: '已发布协作版本无效' }, { status: 400 });
    }
    const binding = await prepareAgentCollaborationRun(body.definitionId, body.version!);
    return NextResponse.json({ data: await store().createStandaloneRunLedger(body.definitionId, binding.runId) }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '无法准备协作运行' }, { status: 400 });
  }
}

export async function PATCH(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as {
      action?: 'execute' | 'decide'; definitionId?: string; runId?: string; workItemId?: string;
      operationId?: string;
      decision?: 'approve' | 'reject' | 'revise'; note?: string;
      expectedRunRevision?: number; expectedWorkItemRevision?: number;
    };
    if (!body.definitionId || !body.runId || !body.workItemId || !body.operationId) {
      return NextResponse.json({ error: '协作运行请求无效' }, { status: 400 });
    }
    if (body.action === 'execute') {
      return NextResponse.json({ data: await executeStandaloneWorkItem(store(), {
        definitionId: body.definitionId, runId: body.runId,
        workItemId: body.workItemId, operationId: body.operationId,
      }) });
    }
    if (body.action === 'decide' && body.decision && ['approve', 'reject', 'revise'].includes(body.decision)
      && Number.isSafeInteger(body.expectedRunRevision) && Number.isSafeInteger(body.expectedWorkItemRevision)) {
      const execution = store();
      const ledger = await execution.inspectStandaloneRun(body.definitionId, body.runId);
      const item = ledger.workItems.find((entry) => entry.id === body.workItemId);
      const reviewer = item?.approverName;
      if (!reviewer) {return NextResponse.json({ error: '交付任务缺少指定审批人' }, { status: 400 });}
      const payloadHash = createHash('sha256').update(JSON.stringify({
        decision: body.decision, note: body.note, evidenceHash: item.workerReceipt?.evidenceHash,
      })).digest('hex');
      return NextResponse.json({ data: await execution.decideStandaloneDelivery({
        definitionId: body.definitionId, runId: body.runId, workItemId: body.workItemId,
        operationId: body.operationId, payloadHash,
        approverName: reviewer, decision: body.decision, note: body.note,
        expectedRunRevision: body.expectedRunRevision!, expectedWorkItemRevision: body.expectedWorkItemRevision!,
      }) });
    }
    return NextResponse.json({ error: '协作运行操作无效' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '协作运行操作失败' }, { status: 409 });
  }
}
