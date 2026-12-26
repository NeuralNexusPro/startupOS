import { NextResponse } from 'next/server';

import { readAgentCollaborationRunBinding } from '@originos/core/lib/features/agent-collaboration';
import {
  isStandaloneWorkerSessionQuery, readStandaloneWorkerSession,
  type StandaloneWorkerSessionQuery, type StandaloneWorkerSessionResult,
} from '@originos/core/modules/collaboration-runtime/facade';

import { localWorkerUser } from '../worker-access';

export const dynamic = 'force-dynamic';

function parseQuery(params: URLSearchParams): StandaloneWorkerSessionQuery | null {
  const fields = Object.fromEntries(params);
  if (params.size !== Object.keys(fields).length) { return null; }
  const after = params.get('after');
  if (after !== null && !/^(0|[1-9]\d*)$/.test(after)) { return null; }
  const query = after === null ? fields : { ...fields, after: Number(after) };
  return isStandaloneWorkerSessionQuery(query) ? query : null;
}

function respond(status: number, result: StandaloneWorkerSessionResult = { status: 'unavailable' }): NextResponse {
  return NextResponse.json(result, {
    status, headers: { 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' },
  });
}

export async function GET(request: Request): Promise<NextResponse> {
  const userId = localWorkerUser(request);
  if (!userId) { return respond(403); }
  const query = parseQuery(new URL(request.url).searchParams);
  if (!query) { return respond(400); }

  try {
    // The locator selects a binding in this user's data root. Only that verified
    // binding can grant access. Core independently checks the ledger and session.
    const binding = await readAgentCollaborationRunBinding(query.definitionId, query.runId);
    if (!binding) { return respond(404); }
    const result = await readStandaloneWorkerSession({
      userId, definitionId: binding.scope.definitionId, runId: binding.runId,
    }, query);
    return respond(result.status === 'available' ? 200 : 404, result);
  } catch {
    return respond(404);
  }
}
