import { builtinModelWindow } from './builtin-model-windows';

import type { Api, Model } from '@originos/pi-agent-adapter/ai';

export const DEFAULT_CONTEXT_WINDOW = 512_000;

// Factory metadata survives object spreads, but is never serialized into a provider request.
// A caller-supplied Pi Model has no marker and keeps its explicit window without discovery.
export const windowSource = Symbol('pi.contextWindowSource');
export interface BudgetModel {
  contextWindow?: number;
  maxTokens?: number;
  [windowSource]?: 'registry' | 'builtin' | 'service' | 'fallback';
}

export function positiveTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function serviceUrl(baseUrl?: string): URL | undefined {
  if (!baseUrl) { return undefined; }
  try {
    const url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) { return; }
    return url;
  } catch {
    return undefined;
  }
}

function matchesService(registered: Model<Api>, baseUrl?: string): boolean {
  if (!baseUrl) { return true; }
  const url = serviceUrl(baseUrl);
  if (!url) { return false; }
  if (registered.provider === 'azure-openai-responses') {
    // Pi's Azure catalog has no host. An explicit deployment path must name this exact model.
    const path = url.pathname.replace(/\/+$/, '');
    return url.protocol === 'https:' && !url.port
      && /\.(?:openai|cognitiveservices|ai)\.azure\.com$/.test(url.hostname)
      && (['', '/openai', '/openai/v1', '/openai/v1/responses'].includes(path)
        || path === `/openai/deployments/${registered.id}`);
  }
  const registeredUrl = serviceUrl(registered.baseUrl);
  return url.href.replace(/\/+$/, '') === registeredUrl?.href.replace(/\/+$/, '');
}

export function factoryWindow(
  provider: string, id: string, baseUrl: string | undefined, registered?: Model<Api>,
): Required<Pick<BudgetModel, 'contextWindow' | typeof windowSource>> {
  const registry = registered?.provider === provider && registered.id === id
    && positiveTokenCount(registered.contextWindow) && matchesService(registered, baseUrl)
    ? registered.contextWindow : undefined;
  // A verified model spec can supersede Pi's catalog. A known deployment limit is service-specific.
  const builtin = builtinModelWindow(id);
  if (positiveTokenCount(builtin) && !(provider === 'azure-openai-responses' && registry)) {
    return { contextWindow: builtin, [windowSource]: 'builtin' };
  }
  return registry
    ? { contextWindow: registry, [windowSource]: 'registry' }
    : { contextWindow: DEFAULT_CONTEXT_WINDOW, [windowSource]: 'fallback' };
}
