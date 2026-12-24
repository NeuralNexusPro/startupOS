import type { NextRequest } from 'next/server';

import { legacyFailure } from '../legacy';
import { destroyLegacy } from '../legacy-destroy';

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const { sessionId, projectId } = await request.json();
    return await destroyLegacy(sessionId, projectId);
  } catch {
    return legacyFailure();
  }
}
