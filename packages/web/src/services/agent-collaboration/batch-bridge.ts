import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { z } from 'zod';

import type { BoardLaunchRequest } from '@originos/core/lib/features/agent-collaboration';
import type { StandaloneSummaryRetryRequest } from '@originos/core/modules/collaboration-runtime/facade';

export const boardRunsUrl = '/api/agent-collaborations/runs';
export type BoardCommand = ({ action: 'launch' } & BoardLaunchRequest)
  | ({ action: 'retrySummary' } & StandaloneSummaryRetryRequest)
  | { action: 'advance'; definitionId: string; runId: string };

const identifier = z.string().regex(collaborationIdPattern);
export const acceptance = z.object({
  status: z.literal('accepted'), definitionId: identifier, runId: identifier,
  definitionVersion: z.number().int().positive().safe(),
}).strict();
export type BatchAcceptance = z.infer<typeof acceptance>;
const rejected = z.object({
  status: z.literal('rejected'), code: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(503)]),
}).strict();
export const batchFailure = z.discriminatedUnion('status', [
  rejected,
  z.object({ status: z.literal('uncertain') }).strict(),
]);
const result = z.discriminatedUnion('status', [
  acceptance,
  z.object({ status: z.literal('ordinary') }).strict(),
  ...batchFailure.options,
]);
type Result = z.infer<typeof result>;
interface BatchBridge {
  dispatchStandaloneBatch?(command: BoardCommand): Promise<Result>;
}

/** Both hosts must explicitly identify an ordinary run before retry can fall back to execute. */
export async function dispatchBatch(command: BoardCommand): Promise<Result> {
  try {
    const desktop = typeof window === 'undefined' ? undefined
      : (window as Window & { electron?: { collaboration?: BatchBridge } }).electron;
    const bridge = desktop?.collaboration;
    let value: unknown;
    if (bridge?.dispatchStandaloneBatch !== undefined) {
      value = await bridge.dispatchStandaloneBatch(command);
    } else if (command.action === 'retrySummary') {
      if (desktop) { return { status: 'rejected', code: 503 }; }
      const response = await fetch(boardRunsUrl, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
        redirect: 'error', signal: AbortSignal.timeout(300000),
      });
      value = response.ok ? await response.json() : { status: 'rejected', code: response.status };
    } else { return { status: 'ordinary' }; }
    const reply = result.safeParse(value);
    if (reply.success) { return reply.data; }
  } catch { /* A lost acknowledgement may already have a durable request. */ }
  return { status: 'uncertain' };
}

// TaskConversation keeps unresolved submissions in this window's sessionStorage.
// Only the acknowledgement locator survives a reload alongside that intent. It
// can constrain a GET by request ID, never authorize a command or select a host.
const pending = new Map<string, BatchAcceptance>();
const storageKey = (requestId: string): string => `originos:board:accepted:${requestId}`;

export function rememberAcceptance(requestId: string, reply?: BatchAcceptance): void {
  if (reply) { pending.set(requestId, reply); }
  else { pending.delete(requestId); }
  try {
    if (reply) { sessionStorage.setItem(storageKey(requestId), JSON.stringify(reply)); }
    else { sessionStorage.removeItem(storageKey(requestId)); }
  } catch { /* Keep the in-memory acknowledgement if storage is unavailable. */ }
}

export function pendingAcceptance(requestId: string): BatchAcceptance | undefined {
  const current = pending.get(requestId);
  if (current) { return current; }
  try {
    const raw = sessionStorage.getItem(storageKey(requestId));
    if (raw) { return acceptance.parse(JSON.parse(raw)); }
  } catch { /* Never use an invalid locator. */ }
  return undefined;
}
