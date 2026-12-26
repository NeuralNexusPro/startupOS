export class RequestTooLarge extends Error {}

// Content-Length may be absent or understated. Bound the stream before the
// platform's JSON/multipart parser buffers it.
export function boundedBody(request: Request, limit: number): Response {
  const length = request.headers.get('content-length');
  if (length !== null && !/^\d+$/.test(length)) { throw new TypeError('请求长度无效'); }
  if (Number(length) > limit) { throw new RequestTooLarge(); }
  let bytes = 0;
  const stream = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller): void {
      bytes += chunk.byteLength;
      if (bytes > limit) { throw new RequestTooLarge(); }
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream, { headers: request.headers });
}
