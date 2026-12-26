import { createHash } from 'node:crypto';

import { NextResponse } from 'next/server';

import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { resolveContractArtifactProjectPath } from '@originos/core/lib/features/project';
import { getDataRoot } from '@originos/core/lib/paths';
import {
  readSupervisorTaskBoard,
  synchronizeFormalRunSnapshot,
  type SupervisorTaskBoardProjection,
  type SupervisorTaskBoardTask,
} from '@originos/core/modules/collaboration-runtime/facade';
import { z } from 'zod';

import { publicWorkerError } from '@/services/agent-collaboration/worker-error';
import { getProjectContractRuntimeComposition } from '@/services/ontologyCrossPackageService';

import { localWorkerUser } from './worker-access';

export const dynamic = 'force-dynamic';

const identifier = z.string().regex(collaborationIdPattern);
const projectId = z.string().trim().min(1).refine((id) => !/[\/\\\0]/.test(id) && id !== '.' && id !== '..');
const cursor = z.string().refine((value) => {
  const [timestamp = '', definition, run, ...extra] = value.split('/');
  const time = Date.parse(timestamp);
  return Boolean(definition && run && !extra.length && collaborationIdPattern.test(definition)
    && collaborationIdPattern.test(run) && Number.isFinite(time) && new Date(time).toISOString() === timestamp);
});
const boardQuery = z.union([
  z.object({ projectId: projectId.optional() }).strict(),
  z.object({ definitionId: identifier, runId: identifier }).strict(),
  z.object({ cursor }).strict(),
  z.object({ collaborationId: identifier, cursor: cursor.optional() }).strict(),
]);

// Both direct run details and legacy project links can carry the optional summary.
// Keep the original board response available to existing clients without a local grant.
function boardResponse(board: SupervisorTaskBoardProjection, canReadSession: boolean): SupervisorTaskBoardProjection {
  function visibleTask<T extends Omit<SupervisorTaskBoardTask, 'projectId'>>(task: T): T {
    const failure = task.standalone?.failureReason;
    if (!failure && (canReadSession || !task.executionSession)) { return task; }
    const visible = { ...task, executionSession: canReadSession ? task.executionSession : undefined };
    if (task.standalone && failure) {
      const failureReason = publicWorkerError(failure);
      visible.standalone = { ...task.standalone, failureReason };
      if (task.output === failure) { visible.output = failureReason; }
    }
    return visible;
  }
  return {
    ...board,
    projects: board.projects.map(project => ({
      ...project, tasks: project.tasks.map(visibleTask),
    })),
    standaloneRuns: board.standaloneRuns?.map(run => ({
      ...run, tasks: run.tasks.map(visibleTask),
    })),
  };
}

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const query = boardQuery.safeParse(Object.fromEntries(params));
  if (!query.success || [...params.keys()].some((key) => params.getAll(key).length !== 1)) {
    return NextResponse.json({ error: '看板查询参数无效' }, { status: 400 });
  }
  const scope = query.data;
  try {
    const projection = 'definitionId' in scope || 'cursor' in scope || 'collaborationId' in scope
      ? await readSupervisorTaskBoard(undefined, undefined, scope)
      : await readSupervisorTaskBoard(undefined, scope.projectId);
    return NextResponse.json(boardResponse(projection, !!localWorkerUser(request)), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    const missing = 'definitionId' in scope && ((error as NodeJS.ErrnoException)?.code === 'ENOENT'
      || (error instanceof Error && error.message === '协作运行绑定不存在'));
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '无法读取 Supervisor 任务看板' },
      { status: missing ? 404 : 500 },
    );
  }
}

const text = z.string().trim().min(1);
const boardCommand = z.union([
  z.object({ action: z.literal('resolve-artifact'), projectId, artifactRef: text }).strict(),
  z.object({ action: z.literal('retry-run'), projectId, runId: text }).strict(),
  z.object({
    action: z.literal('resolve-hitl').optional(), projectId, runId: text, requestId: text, attemptId: text,
    leaseEpoch: z.number().int().safe().nonnegative(), answer: text,
    eventId: z.string().optional(), options: z.array(z.string()).optional(),
  }).strict(),
]);

function hitlDecision(answer: string): 'approve' | 'reject' | 'edit' | null {
  const normalized = answer.trim().toLowerCase();
  if (!normalized) {return null;}
  if (['approve', '批准', '同意', '确认', '继续', '可以', 'yes', 'y'].includes(normalized)) {return 'approve';}
  if (['reject', '拒绝', '不同意', '驳回', '停止', 'no', 'n'].includes(normalized)) {return 'reject';}
  return 'edit';
}

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = boardCommand.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {return NextResponse.json({ error: '看板操作或参数无效' }, { status: 400 });}
  const body = parsed.data;
  const { projectId } = body;
  try {
    if (body.action === 'resolve-artifact') {
      const { artifactRef } = body;
      return NextResponse.json({
        success: true,
        path: resolveContractArtifactProjectPath(getDataRoot(), projectId, artifactRef),
      });
    }
    if (body.action === 'retry-run') {
      const { runId } = body;
      const { executionPort, supervisorWorkItems } = getProjectContractRuntimeComposition();
      const current = await executionPort.inspect(runId);
      if (current.projectId !== projectId) {
        return NextResponse.json({ error: 'Run 不属于当前项目。' }, { status: 409 });
      }
      const snapshot = await supervisorWorkItems.retryRun(
        runId,
        `retry-${Date.now()}`,
      );
      await synchronizeFormalRunSnapshot(snapshot);
      return NextResponse.json({ success: true, data: snapshot });
    }
    const { runId, requestId, attemptId, answer } = body;
    const decision = hitlDecision(answer);
    if (!decision) {
      return NextResponse.json({ error: '请选择“同意”“拒绝”，或填写具体修改意见。' }, { status: 400 });
    }
    const { executionPort, supervisorWorkItems } = getProjectContractRuntimeComposition();
    const current = await executionPort.inspect(runId);
    if (current.projectId !== projectId) {
      return NextResponse.json({ error: 'HITL 请求不属于当前项目。' }, { status: 409 });
    }
    const editedPayloadHash = decision === 'edit'
      ? `sha256:${createHash('sha256').update(answer).digest('hex')}`
      : undefined;
    let snapshot = await executionPort.resolveHitl({
      runId,
      requestId,
      attemptId,
      leaseEpoch: body.leaseEpoch,
      decision,
      decisionRef: `task-board:${requestId}:${decision}${editedPayloadHash ? `:${editedPayloadHash}` : ''}`,
      ...(editedPayloadHash ? { editedPayloadHash } : {}),
    });
    if (decision === 'approve') {
      snapshot = await supervisorWorkItems.advanceRun(
        runId,
        `hitl-${requestId}`,
      );
    }
    await synchronizeFormalRunSnapshot(snapshot);
    return NextResponse.json({ success: true, data: snapshot });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '无法提交人工确认' },
      { status: 500 },
    );
  }
}
