import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { z } from 'zod';

import type { BoardLaunchRequest } from '@originos/core/lib/features/agent-collaboration';

export type BoardCommand = ({ action: 'launch' } & BoardLaunchRequest)
  | { action: 'advance'; definitionId: string; runId: string };

const identifier = z.string().regex(collaborationIdPattern);
const acceptance = z.object({
  status: z.literal('accepted'), definitionId: identifier, runId: identifier,
  definitionVersion: z.number().int().positive().safe(),
}).strict();
export type BatchAcceptance = z.infer<typeof acceptance>;
const result = z.discriminatedUnion('status', [
  acceptance,
  z.object({ status: z.literal('ordinary') }).strict(),
  z.object({
    status: z.literal('rejected'), code: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(503)]),
  }).strict(),
  z.object({ status: z.literal('uncertain') }).strict(),
]);
type Result = z.infer<typeof result>;
interface BatchBridge {
  dispatchStandaloneBatch?(command: BoardCommand): Promise<Result>;
}

/** Only an absent bridge or an explicit ordinary reply authorizes the HTTP command. */
export async function dispatchBatch(command: BoardCommand): Promise<Result> {
  try {
    const bridge = typeof window === 'undefined' ? undefined
      : (window as Window & { electron?: { collaboration?: BatchBridge } }).electron?.collaboration;
    if (bridge?.dispatchStandaloneBatch === undefined) { return { status: 'ordinary' }; }
    const reply = result.safeParse(await bridge.dispatchStandaloneBatch(command));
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
