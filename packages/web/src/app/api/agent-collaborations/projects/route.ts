import { NextResponse } from 'next/server';

import { createProjectFromCollaborationRun, listCollaborationProjects } from '@originos/core/lib/features/services/project-service-real';

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ data: await listCollaborationProjects() });
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await request.json() as { definitionId?: string; runId?: string };
    if (!body.definitionId || !body.runId) {
      return NextResponse.json({ error: '协作运行标识无效' }, { status: 400 });
    }
    return NextResponse.json({ data: await createProjectFromCollaborationRun(body.definitionId, body.runId) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '无法创建协作项目' }, { status: 400 });
  }
}
