import { isSessionAttachmentRequest, readSessionAttachment } from '@originos/core/lib/features/agent';

type Context = { params: Promise<{ sessionId: string }> };

async function respond(request: Request, context: Context, head: boolean): Promise<Response> {
  const { sessionId } = await context.params;
  const query = new URL(request.url).searchParams;
  const index = query.get('index');
  const input = { ...Object.fromEntries(query), sessionId, index: Number(index) };
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (query.size !== 5 || !index || !/^(0|[1-9]\d*)$/.test(index) || !isSessionAttachmentRequest(input)) {
    return new Response(null, { status: 400, headers });
  }

  try {
    if (head) {
      const { size } = await readSessionAttachment(input, 'stat');
      headers.set('Content-Length', String(size));
      return new Response(null, { headers });
    }
    const { name, size, contentType, body } = await readSessionAttachment(input, 'stream');
    const disposition = contentType === 'application/octet-stream' ? 'attachment' : 'inline';
    const filename = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`);
    headers.set('Content-Length', String(size));
    headers.set('Content-Type', contentType);
    headers.set('Content-Disposition', `${disposition}; filename*=UTF-8''${filename}`);
    return new Response(body, { headers });
  } catch {
    // Avoid disclosing whether another session or its files exist.
    return new Response(null, { status: 404, headers });
  }
}

export function GET(request: Request, context: Context): Promise<Response> {
  return respond(request, context, false);
}

export function HEAD(request: Request, context: Context): Promise<Response> {
  return respond(request, context, true);
}
