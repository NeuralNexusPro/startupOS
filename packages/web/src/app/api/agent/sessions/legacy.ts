import { NextRequest, NextResponse } from 'next/server';

import { agentSessionService } from '@originos/core/lib/features/agent';
import { assistantWindowService } from '@originos/core/lib/features/agent/server';

import type { ApiResponse } from '@originos/core/types';

export function legacyConflict(): NextResponse {
  return NextResponse.json<ApiResponse>({
    success: false,
    error: { code: 'WINDOW_CONFLICT', message: '无法通过旧接口访问该会话' },
    timestamp: new Date().toISOString(),
  }, { status: 409 });
}

export function legacyFailure(): NextResponse {
  return NextResponse.json<ApiResponse>({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: '会话操作失败' },
    timestamp: new Date().toISOString(),
  }, { status: 500 });
}

export async function visibleSessions(projectId?: string): ReturnType<typeof agentSessionService.listSessions> {
  const rows = await agentSessionService.listSessions(projectId);
  return rows.filter(row => !assistantWindowService.isManaged(row.sessionId));
}

type Params = { sessionId: string };
type Handler = (request: NextRequest, sessionId: string) => Promise<Response>;

// Next 14 provides synchronous params. For thenable params acquire as soon as the
// ID is known, before reading a body, hydrating a runtime or starting other I/O.
export function legacyRoute(handler: Handler): (request: NextRequest, context: { params: Params | Promise<Params> }) => Promise<Response> {
  return async (request, { params }): Promise<Response> => {
    const { sessionId } = 'sessionId' in params ? params : await params;
    const release = assistantWindowService.acquireLegacy(sessionId);
    if (!release) { return legacyConflict(); }
    try {
      const response = await handler(request, sessionId);
      response.headers.set('Cache-Control', 'no-store');
      return response;
    } finally {
      release();
    }
  };
}
