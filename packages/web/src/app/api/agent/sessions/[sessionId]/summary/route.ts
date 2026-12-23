/**
 * API Route: Get Session Summary
 * GET /api/agent/sessions/{sessionId}/summary
 *
 * Get summary statistics for a session
 */

import { NextResponse } from 'next/server';

import { agentSessionService } from '@originos/core/lib/features/agent';

import { legacyRoute, legacyFailure } from '../../legacy';

import type { ApiResponse } from '@originos/core/types';

export const GET = legacyRoute(async (_request, sessionId) => {
  try {
    const summary = await agentSessionService.getSessionSummary(sessionId);

    if (!summary) {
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

    return NextResponse.json<ApiResponse>(
      {
        success: true,
        data: summary,
        timestamp: new Date().toISOString(),
      },
    );
  } catch {
    return legacyFailure();
  }
});
