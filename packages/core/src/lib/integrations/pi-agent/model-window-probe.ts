import { createHash } from 'node:crypto';

import { positiveTokenCount, serviceUrl, windowSource, type BudgetModel } from './model-window';

import type { Api, Model } from '@originos/pi-agent-adapter/ai';

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const MAX_BYTES = 1_048_576;
const TIMEOUT_MS = 1_500;
const HIT_TTL_MS = 300_000;
const MISS_TTL_MS = 15_000;
const MAX_ENTRIES = 128;

function declaredWindow(body: unknown, id: string): number | undefined {
  if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) { return; }
  let smallest: number | undefined;
  for (const row of body.data as unknown[]) {
    if (!row || typeof row !== 'object' || !('id' in row) || row.id !== id) { continue; }
    const fields = row as Record<string, unknown>;
    for (const value of [fields['context_window'], fields['context_length']]) {
      if (positiveTokenCount(value)) {
        smallest = Math.min(smallest ?? value, value);
      }
    }
  }
  return smallest;
}

async function fetchWindow(url: URL, id: string, apiKey: string, signal: AbortSignal): Promise<number | undefined> {
  const response = await fetch(url.href, {
    method: 'GET', headers: { Authorization: `Bearer ${apiKey}` },
    redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
  });
  if (!response.ok || response.redirected || signal.aborted || (response.url && response.url !== url.href)
    || Number(response.headers.get('content-length')) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) { return; }
  const cancel = (): void => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) { return declaredWindow(JSON.parse(text + decoder.decode()), id); }
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        cancel();
        return;
      }
      text += decoder.decode(value, { stream: true });
    }
    return undefined;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

// Bound the wait even for transports which ignore abort. The agent checks user cancellation
// separately so a timeout or a model change cannot be mistaken for an interrupted turn.
async function waitFor(result: Promise<number | undefined>, signal: AbortSignal): Promise<number | undefined> {
  if (signal.aborted) { return; }
  let stop: (() => void) | undefined;
  const interrupted = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([result, interrupted]);
  } finally {
    if (stop) { signal.removeEventListener('abort', stop); }
  }
}

interface PendingLookup {
  result: Promise<number | undefined>;
  controller: AbortController;
  waiters: number;
}

const cache = new Map<string, PendingLookup | { value?: number; expires: number }>();

async function lookupWindow(
  key: string, url: URL, id: string, apiKey: string, signal: AbortSignal,
): Promise<number | undefined> {
  const cached = cache.get(key);
  if (cached && 'expires' in cached && cached.expires > Date.now()) { return cached.value; }
  let entry = cached && 'result' in cached ? cached : undefined;
  if (!entry) {
    cache.delete(key);
    if (cache.size >= MAX_ENTRIES) {
      const oldest = [...cache].find(([, value]) => 'expires' in value);
      if (!oldest) { return; }
      cache.delete(oldest[0]);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    // Keep failures private. Both transport errors and malformed JSON can contain secrets.
    const request = fetchWindow(url, id, apiKey, controller.signal).catch(() => undefined);
    const pending: PendingLookup = {
      controller, waiters: 0,
      result: waitFor(request, controller.signal).then(value => {
        clearTimeout(timer);
        if (cache.get(key) === pending) {
          const ttl = value === undefined ? MISS_TTL_MS : HIT_TTL_MS;
          cache.set(key, { value, expires: Date.now() + ttl });
        }
        return value;
      }),
    };
    cache.set(key, pending);
    entry = pending;
  }
  entry.waiters++;
  try {
    return await waitFor(entry.result, signal);
  } finally {
    // No remaining caller needs this query. Never cache a cancelled lookup as a miss.
    if (--entry.waiters === 0 && cache.get(key) === entry) {
      cache.delete(key);
      entry.controller.abort();
    }
  }
}

export async function resolveModelWindow(
  model: Model<Api> & BudgetModel & { apiKey?: string | null }, signal: AbortSignal,
): Promise<BudgetModel> {
  // Only the compatible factory's Bearer credential has an unambiguous discovery protocol.
  // Do not forward arbitrary model headers, session metadata, or credentials from other providers.
  if (signal.aborted || !model[windowSource] || model.api !== 'openai-completions'
    || model.provider !== 'openai' || !model.apiKey?.trim() || model.headers) { return model; }
  const url = serviceUrl(model.baseUrl);
  if (!url || url.href.replace(/\/+$/, '') === OPENAI_BASE_URL) { return model; }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  const key = createHash('sha256')
    .update(JSON.stringify([model.provider, model.baseUrl, model.id, model.apiKey])).digest('hex');
  const value = await lookupWindow(key, url, model.id, model.apiKey, signal);
  return value === undefined ? model : { contextWindow: value, maxTokens: model.maxTokens, [windowSource]: 'service' };
}
