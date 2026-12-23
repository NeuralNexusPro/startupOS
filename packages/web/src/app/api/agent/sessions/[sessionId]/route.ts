/**
 * API Route: Get Agent Session
 * GET /api/agent/sessions/{sessionId}
 *
 * Load a specific agent session
 */

import { NextResponse } from 'next/server';

import { agentSessionService } from '@originos/core/lib/features/agent';
import { agentManager } from '@originos/core/lib/features/agent/server';
import {
  restoreSessionAtBoundary,
  RestoreAgentSessionError,
  toRestoreAgentSessionError,
  type RestoreAgentEntryType,
} from '@originos/core/lib/integrations/pi-agent/session-restore';

import { legacyRoute, legacyFailure } from '../legacy';

import type { ApiResponse } from '@originos/core/types';

const RESTORE_ENTRY_TYPES = new Set<RestoreAgentEntryType>([
  'skill',
  'agent',
  'role-agent',
]);

export const GET = legacyRoute(async (_request, sessionId) => {
  try {
    // Get projectId from query params if provided
    const { searchParams } = new URL(_request.url);
    const projectId = searchParams.get('projectId') || undefined;
    const entryTypeValue = searchParams.get('entryType') || undefined;
    const entryId = searchParams.get('entryId') || undefined;
    const entryType = entryTypeValue && RESTORE_ENTRY_TYPES.has(entryTypeValue as RestoreAgentEntryType)
      ? entryTypeValue as RestoreAgentEntryType
      : undefined;

    if (!projectId || !entryType || !entryId) {
      return NextResponse.json<ApiResponse<unknown>>(
        {
          success: false,
          error: {
            code: 'RESTORE_FAILED',
            message: 'A valid projectId, entryType, and entryId are required',
          },
          timestamp: new Date().toISOString(),
        },
        { status: 400 },
      );
    }

    const restoreRequest = {
      sessionId,
      projectId,
      entryType,
      entryId,
    };
    const session = await restoreSessionAtBoundary(restoreRequest, {
      getSession: (requestedSessionId, requestedProjectId) =>
        agentSessionService.getSession(requestedSessionId, requestedProjectId),
      hydrateRuntime: async (storedSession) => {
        await agentManager.restoreAgentRuntime(storedSession);
      },
    });

    return NextResponse.json<ApiResponse>(
      {
        success: true,
        data: { ...session, modelCapability: agentManager.getAgent(sessionId)?.getChatModelCapability() },
        timestamp: new Date().toISOString(),
      },
    );
  } catch (error) {
    const restoreError = error instanceof RestoreAgentSessionError
      ? error
      : toRestoreAgentSessionError(error);
    const status = restoreError.code === 'NOT_FOUND'
      ? 404
      : restoreError.code === 'OWNERSHIP_MISMATCH'
        ? 403
        : restoreError.code === 'CORRUPT_SESSION'
          ? 422
          : 500;

    return NextResponse.json<ApiResponse<unknown>>(
      {
        success: false,
        error: {
          code: restoreError.code,
          message: restoreError.message,
        },
        timestamp: new Date().toISOString(),
      },
      { status },
    );
  }
});

/**
 * API Route: Update Session
 * PUT /api/agent/sessions/{sessionId}
 */
export const PUT = legacyRoute(async (_request, sessionId) => {
  try {
    const body = await _request.json();

    // Get projectId from query params if provided
    const { searchParams } = new URL(_request.url);
    const projectId = searchParams.get('projectId') || undefined;

    const session = await agentSessionService.updateSession(sessionId, body, projectId);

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

    return NextResponse.json<ApiResponse>(
      {
        success: true,
        data: session,
        timestamp: new Date().toISOString(),
      },
    );
  } catch {
    return legacyFailure();
  }
});

/**
 * API Route: Delete Session
 * DELETE /api/agent/sessions/{sessionId}
 */
export const DELETE = legacyRoute(async (request, sessionId) => {
  try {
    const projectId = request.nextUrl.searchParams.get('projectId') ?? undefined;

    const deleted = await agentSessionService.deleteSession(sessionId, projectId);

    if (!deleted) {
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

    return NextResponse.json<ApiResponse<{ deleted: true }>>(
      {
        success: true,
        data: { deleted: true },
        timestamp: new Date().toISOString(),
      },
    );
  } catch {
    return legacyFailure();
  }
});
