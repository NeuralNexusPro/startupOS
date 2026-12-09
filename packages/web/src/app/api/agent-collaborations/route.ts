import { NextResponse } from 'next/server';

import { listAgentCollaborations, publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration, type AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  try { return NextResponse.json({ data: await listAgentCollaborations() }); }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : '无法读取协作' }, { status: 500 }); }
}

export async function PATCH(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as { id?: string; action?: string };
    if (!body || typeof body.id !== 'string') return NextResponse.json({ error: '协作 ID 无效' }, { status: 400 });
    if (body.action === 'publish') return NextResponse.json({ data: await publishAgentCollaboration(body.id) });
    if (body.action === 'revise') return NextResponse.json({ data: await reviseAgentCollaboration(body.id) });
    return NextResponse.json({ error: '操作无效' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '协作操作失败' }, { status: 400 });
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
      status: 'draft',
    });
    return NextResponse.json({ data: saved }, { status: 201 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '无法保存协作' }, { status: 400 });
  }
}
