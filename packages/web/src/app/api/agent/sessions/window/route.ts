import { NextRequest, NextResponse } from 'next/server';

import { assistantWindowService, type AssistantWindowHost } from '@originos/core/lib/features/agent/server';
import { launch } from '@originos/core/lib/features/services/launcher';
import {
  ASSISTANT_WINDOW_VERSION, assistantWindowFailure, parseAssistantWindowDetach, parseAssistantWindowRequest,
  type AssistantWindowResponseV1, type AssistantWindowFailureV1,
} from '@originos/core/lib/integrations/electron';

import { streamWindow } from './stream';
import { authorizedScope, sameOrigin, setVisitor, visitorFor, type WindowInput } from './visitor';

export const runtime = 'nodejs';

function json(result: AssistantWindowResponseV1, status = 200): NextResponse {
  return NextResponse.json(result, { status, headers: { 'Cache-Control': 'no-store' } });
}

function failure(result: AssistantWindowFailureV1): NextResponse {
  switch (result.error.code) {
    case 'OWNERSHIP_MISMATCH':
    case 'WINDOW_EXPIRED': return json(result, 403);
    case 'INVALID_REQUEST':
    case 'VERSION_MISMATCH': return json(result, 400);
    case 'NOT_FOUND': return json(result, 404);
    case 'INTERNAL_ERROR': return json(result, 500);
    default: return json(result, 409);
  }
}

function invalidRequest(raw: unknown): NextResponse {
  const mismatch = raw && typeof raw === 'object' && 'version' in raw && raw.version !== ASSISTANT_WINDOW_VERSION;
  return failure(assistantWindowFailure(mismatch ? 'VERSION_MISMATCH' : 'INVALID_REQUEST'));
}

export function POST(request: NextRequest): Promise<Response> {
  return handle(request, parseAssistantWindowRequest);
}

export function DELETE(request: NextRequest): Promise<Response> {
  return handle(request, parseAssistantWindowDetach);
}

async function handle(request: NextRequest, parse: (raw: unknown) => WindowInput | null): Promise<Response> {
  try {
    if (!sameOrigin(request)) { return failure(assistantWindowFailure('OWNERSHIP_MISMATCH')); }
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return json(assistantWindowFailure('INVALID_REQUEST'), 415);
    }
    const raw: unknown = await request.json().catch(() => null);
    const input = parse(raw);
    if (!input) { return invalidRequest(raw); }
    const scope = await authorizedScope(input);
    if (!scope) { return failure(assistantWindowFailure('OWNERSHIP_MISMATCH')); }
    const visitorId = visitorFor(request, input, scope);
    if (!visitorId) { return failure(assistantWindowFailure('WINDOW_EXPIRED')); }
    const host: AssistantWindowHost = { kind: 'web', visitorId, scope };
    if (input.op === undefined) {
      // Loss of the document is independent of the request signal and of normal close confirmation.
      await assistantWindowService.destroy(host, input.window.windowId);
      const response = new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
      setVisitor(request, response, input.window.windowId);
      return response;
    }
    if (input.op === 'send' || input.op === 'task-watch') { return streamWindow(host, input, request); }

    const result = await assistantWindowService.handle(host, input, { launch, signal: request.signal });
    if (!result.success) { return failure(result); }
    const response = json(result);
    if (result.op === 'issue') {
      setVisitor(request, response, result.windowId, {
        scope, visitorId, requestId: result.requestId, windowToken: result.data.windowToken,
      });
    } else if ((result.op === 'confirm' || result.op === 'retry') && result.data.outcome === 'closed') {
      setVisitor(request, response, result.windowId);
    }
    return response;
  } catch {
    return failure(assistantWindowFailure('INTERNAL_ERROR', true));
  }
}
