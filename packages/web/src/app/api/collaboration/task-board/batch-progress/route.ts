import { readWebBatchProgress } from '@/services/agent-collaboration/batch-progress-access';

import { localWorkerUser } from '../worker-access';

export const dynamic = 'force-dynamic';

const headers = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

function unavailable(status: number): Response {
  return Response.json({ status: 'unavailable' }, { status, headers });
}

export async function POST(request: Request): Promise<Response> {
  try {
    const userId = localWorkerUser(request);
    if (!userId) { return unavailable(403); }
    const url = new URL(request.url);
    const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (request.method !== 'POST' || url.search || mediaType !== 'application/json') {
      return unavailable(400);
    }
    const origin = `${url.protocol}//${request.headers.get('host') ?? url.host}`;
    const result = await readWebBatchProgress(userId, origin, await request.json(), request.signal);
    if (result.status === 'unavailable') { return unavailable(404); }
    if ('bytes' in result) {
      return new Response(result.bytes, { headers: { ...headers, 'Content-Type': 'application/octet-stream' } });
    }
    return Response.json(result, { headers });
  } catch {
    return unavailable(400);
  }
}
