/**
 * API Route: Get Project Statistics
 * GET /api/agent/sessions/{sessionId}/statistics
 *
 * Get statistics for a project
 */

import { NextResponse } from 'next/server';

import { AgentSessionService, agentSessionService } from '@originos/core/lib/features/agent';

import { legacyRoute, visibleSessions, legacyFailure } from '../../legacy';

import type { ApiResponse } from '@originos/core/types';

// Reuse Core's aggregation with exactly the same authorized rows as the list API.
class LegacyStatistics extends AgentSessionService {
  override listSessions = visibleSessions;
}
const legacyStatistics = new LegacyStatistics();

export const GET = legacyRoute(async (_request, sessionId) => {
  try {
    const session = await agentSessionService.getSession(sessionId);

    if (!session) {
      return NextResponse.json<ApiResponse<unknown>>(
        {
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: 'Session not found',
          },
          timestamp: new Date().toISOString(),
        },
        { status: 404 },
      );
    }

    const projectId = session.projectContext.projectId;
    const statistics = await legacyStatistics.getProjectStatistics(projectId);

    return NextResponse.json<ApiResponse>(
      {
        success: true,
        data: statistics,
        timestamp: new Date().toISOString(),
      },
    );
  } catch {
    return legacyFailure();
  }
});
