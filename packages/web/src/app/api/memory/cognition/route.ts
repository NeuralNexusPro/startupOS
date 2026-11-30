/**
 * Read-only view of the user's Hindsight-inspired cognition bank.
 *
 * The browser never reads data files directly: this route is the thin app
 * boundary over Memory Core's public bank API.
 */

import { NextResponse } from 'next/server';

import { CognitionBank, readGlobalUserProfileSnapshot } from '@originos/core/modules/memory-core';
import { getDataRoot } from '@originos/core/lib/paths';

export async function GET() {
  try {
    const bank = new CognitionBank({
      scope: 'user',
      ownerId: 'default',
      dataRoot: getDataRoot(),
    });
    const records = bank
      .list()
      .filter((record) => record.status !== 'retracted')
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    return NextResponse.json({
      success: true,
      data: {
        profile: readGlobalUserProfileSnapshot(getDataRoot(), 'default'),
        records,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[GET /api/memory/cognition] error:', error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Unable to load memory',
        timestamp: new Date().toISOString(),
      },
      { status: 500 },
    );
  }
}
