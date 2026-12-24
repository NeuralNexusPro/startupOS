import { NextResponse } from 'next/server';

import {
  AgentCollaborationValidationError, getPublishedAgentCollaboration, getPublishedAgentCollaborationExecutionPlan,
  listAgentCollaborations, listLaunchableAgentCollaborations, publishAgentCollaboration, reviseAgentCollaboration,
  saveAgentCollaboration, type AgentCollaborationDefinition, type CollaborationExecutionCapabilities,
} from '@originos/core/lib/features/agent-collaboration';

export const dynamic = 'force-dynamic';

// ACB.11 接通运行端后，在此使用与发起和恢复相同的宿主能力。请求和草稿均无权提供能力。
const hostCapabilities: CollaborationExecutionCapabilities = Object.freeze({ supportsForEach: false });

async function readHostView(view: 'capabilities' | 'launchable', params: URLSearchParams): Promise<NextResponse> {
  if (params.size !== 1) {
    const error = view === 'capabilities' ? '协作执行能力查询参数无效' : '可发起协作查询参数无效';
    return NextResponse.json({ error }, { status: 400 });
  }
  if (view === 'capabilities') {
    return NextResponse.json({ data: hostCapabilities }, { headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json({ data: await listLaunchableAgentCollaborations(undefined, undefined, hostCapabilities) });
}

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const { searchParams } = new URL(request.url);
    const view = searchParams.get('view');
    if (searchParams.getAll('view').length > 1) {
      return NextResponse.json({ error: '协作查询方式无效' }, { status: 400 });
    }
    if (view === 'capabilities' || view === 'launchable') {
      return await readHostView(view, searchParams);
    }
    if (view === 'published' || view === 'plan') {
      const id = searchParams.get('id') ?? '';
      const version = Number(searchParams.get('version'));
      if (!id.trim() || !Number.isSafeInteger(version) || version < 1) {
        return NextResponse.json({ error: '协作版本无效' }, { status: 400 });
      }
      if (view === 'plan') {
        return NextResponse.json({ data: await getPublishedAgentCollaborationExecutionPlan(id, version) });
      }
      const definition = await getPublishedAgentCollaboration(id, version);
      return definition ? NextResponse.json({ data: definition })
        : NextResponse.json({ error: '已发布协作版本不存在' }, { status: 404 });
    }
    if (view !== null) {return NextResponse.json({ error: '协作查询方式无效' }, { status: 400 });}
    return NextResponse.json({ data: await listAgentCollaborations() });
  }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : '无法读取协作' }, { status: 500 }); }
}

function writeErrorResponse(error: unknown, fallback: string): NextResponse {
  if (error instanceof AgentCollaborationValidationError) {
    return NextResponse.json({ error: '交付契约校验未通过', issues: error.issues }, { status: 400 });
  }
  return NextResponse.json({ error: error instanceof Error ? error.message : fallback }, { status: 400 });
}

export async function PATCH(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as { id?: string; action?: string };
    if (!body || typeof body.id !== 'string') {return NextResponse.json({ error: '协作 ID 无效' }, { status: 400 });}
    if (body.action === 'publish') {
      return NextResponse.json({ data: await publishAgentCollaboration(body.id, undefined, undefined, hostCapabilities) });
    }
    if (body.action === 'revise') {return NextResponse.json({ data: await reviseAgentCollaboration(body.id) });}
    return NextResponse.json({ error: '操作无效' }, { status: 400 });
  } catch (error) {
    return writeErrorResponse(error, '协作操作失败');
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as Partial<AgentCollaborationDefinition>;
    if (!body || typeof body.name !== 'string' || typeof body.goal !== 'string'
      || typeof body.finalDeliverable !== 'string' || !Array.isArray(body.deliveries)) {
      return NextResponse.json({ error: '协作定义格式无效' }, { status: 400 });
    }
    const saved = await saveAgentCollaboration({
      id: body.id, name: body.name, goal: body.goal,
      finalDeliverable: body.finalDeliverable, deliveries: body.deliveries,
      editorLayout: body.editorLayout, status: 'draft',
    });
    return NextResponse.json({ data: saved }, { status: 201 });
  } catch (error) {
    return writeErrorResponse(error, '无法保存协作');
  }
}
