const localNames = ['localhost', '127.0.0.1', '[::1]'];
const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Next sets forwarding headers even without a proxy. Reject conflicting or multi-hop values.
function localTransport(headers: Headers, url: URL, host: string): boolean {
  const protocol = url.protocol.slice(0, -1);
  const port = url.port || (protocol === 'https' ? '443' : '80');
  if (headers.has('forwarded') || (headers.get('x-forwarded-host') ?? host) !== host
    || (headers.get('x-forwarded-proto') ?? protocol) !== protocol
    || (headers.get('x-forwarded-port') ?? port) !== port) { return false; }
  for (const field of ['x-forwarded-for', 'x-real-ip']) {
    const address = headers.get(field);
    if (address !== null && !localAddresses.has(address)) { return false; }
  }
  return true;
}

function sameOrigin(headers: Headers, expected: string): boolean {
  const origin = headers.get('origin');
  const site = headers.get('sec-fetch-site');
  if ((origin === null && site === null) || (origin !== null && origin !== expected)
    || (site !== null && site !== 'same-origin')) { return false; }
  const referer = headers.get('referer');
  return referer === null || URL.parse(referer)?.origin === expected;
}

/** The local single-user host has no client-selectable principal or trusted reverse proxy. */
export function localWorkerUser(request: Request): 'default' | null {
  const { headers } = request;
  if ('ip' in request && request.ip !== undefined
    && (typeof request.ip !== 'string' || !localAddresses.has(request.ip))) { return null; }
  const url = new URL(request.url);
  if (!['http:', 'https:'].includes(url.protocol) || !localNames.includes(url.hostname)) { return null; }
  // Next normalizes loopback URLs to localhost. Compare the browser origin with the actual Host.
  const host = headers.get('host') ?? url.host;
  const suffix = url.port ? `:${url.port}` : '';
  if (!localNames.some(name => host === name + suffix) || !localTransport(headers, url, host)
    || !sameOrigin(headers, `${url.protocol}//${host}`)) { return null; }
  if (['authorization', 'x-user-id', 'x-originos-user-id', 'x-originos-actor-id'].some(key => headers.has(key))) {
    return null;
  }
  return 'default';
}
