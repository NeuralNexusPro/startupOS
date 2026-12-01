/**
 * API Route: List Sandbox Apps
 * GET /api/sandbox/apps
 *
 * Discovery belongs to the Core sandbox feature. The desktop IPC handler and
 * this browser fallback intentionally share the same scanner so they expose
 * the same project-, skill-, and agent-generated frontend outputs.
 */

import { NextRequest, NextResponse } from 'next/server';
import { listSandboxApps, type SandboxAppInfo } from '@originos/core/lib/features/sandbox';
import type { ApiResponse } from '@originos/core/types';

export const dynamic = 'force-dynamic';

export async function GET(_request: NextRequest) {
  try {
    return NextResponse.json<ApiResponse<{ apps: SandboxAppInfo[] }>>({
      success: true,
      data: { apps: listSandboxApps() },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Sandbox API] Error listing apps:', error);
    return NextResponse.json<ApiResponse<unknown>>(
      {
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : 'Unknown error',
        },
        timestamp: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
