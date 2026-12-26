import {
  isStandaloneDeliverableFileQuery, isStandaloneDeliverablesQuery,
  type StandaloneDeliverableFileQuery, type StandaloneDeliverablesQuery,
} from '@originos/core/modules/collaboration-runtime/facade';
import { z } from 'zod';

import { readWebDeliverables } from '@/services/agent-collaboration/deliverable-access';

import { localWorkerUser } from '../worker-access';

export const dynamic = 'force-dynamic';

const command = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), query: z.custom<StandaloneDeliverablesQuery>(isStandaloneDeliverablesQuery) }).strict(),
  z.object({ action: z.literal('file'), query: z.custom<StandaloneDeliverableFileQuery>(isStandaloneDeliverableFileQuery) }).strict(),
]);

const headers = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function unavailable(status: number): Response {
  return Response.json({ status: 'unavailable' }, { status, headers });
}

export async function POST(request: Request): Promise<Response> {
  const userId = localWorkerUser(request);
  if (!userId) { return unavailable(403); }
  const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (request.method !== 'POST' || new URL(request.url).search || mediaType !== 'application/json') {
    return unavailable(400);
  }
  const input = command.safeParse(await request.json().catch(() => null));
  if (!input.success) { return unavailable(400); }
  const result = await readWebDeliverables(userId, input.data, request.signal);
  if ('bytes' in result) {
    return new Response(result.bytes, {
      headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' },
    });
  }
  return Response.json(result, { status: result.status === 'unavailable' ? 404 : 200, headers });
}
