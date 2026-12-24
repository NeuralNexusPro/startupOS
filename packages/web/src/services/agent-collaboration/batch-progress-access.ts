import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { SolutionExecutionContractStore } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import {
  CollaborationExecutionStore, isStandaloneBatchCandidateQuery, isStandaloneBatchProgressQuery,
  readStandaloneBatchCandidate, readStandaloneBatchProgress,
  type StandaloneBatchCandidateQuery, type StandaloneBatchCandidateResult, type StandaloneBatchProgress,
  type StandaloneBatchProgressAccess, type StandaloneBatchProgressQuery, type StandaloneBatchWorkbench,
  type StandaloneItemAccess, type StandaloneItemGrant,
} from '@originos/core/modules/collaboration-runtime/facade';
import { z } from 'zod';

const unavailable = { status: 'unavailable' } as const;
const ticketLifetimeMs = 60_000;
const maxTickets = 256;

const commandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('progress'), query: z.custom<StandaloneBatchProgressQuery>(isStandaloneBatchProgressQuery) }).strict(),
  z.object({ action: z.literal('grant'), query: z.custom<StandaloneBatchCandidateQuery>(isStandaloneBatchCandidateQuery) }).strict(),
  z.object({ action: z.literal('file'), ticket: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);

type Reply = typeof unavailable | ({ status: 'available' } & (
  (StandaloneBatchProgress & { agentId: string }) | { ticket: string; expiresAt: number } | { bytes: Uint8Array }
));

export interface WebBatchProgressRegistration extends StandaloneBatchWorkbench {
  /** Supplied by the trusted installer, never learned from the page or a request. */
  readonly viewerSha256: string;
  readonly standaloneItemAccess: StandaloneItemAccess;
}

interface Registration {
  readonly access: StandaloneBatchProgressAccess;
  readonly agentId: string;
  readonly root: string;
  readonly files: StandaloneItemAccess;
  readonly active: () => boolean;
  readonly signal: AbortSignal;
}

interface Ticket {
  readonly owner: Registration;
  readonly origin: string;
  readonly expiresAt: number;
  readonly query: StandaloneBatchCandidateQuery;
  readonly candidate: Extract<StandaloneBatchCandidateResult, { status: 'available' }>;
  readonly grant: StandaloneItemGrant;
}

// Next may load the long-lived owner and the route in different bundles in this process.
const key = Symbol.for('originos.web.batchProgress.v1');
const state = globalThis as typeof globalThis & {
  [key]?: { pages: Map<string, Registration>; tickets: Map<string, Ticket> };
};
const { pages, tickets } = state[key] ??= { pages: new Map<string, Registration>(), tickets: new Map<string, Ticket>() };

function pageKey(root: string, { definitionId, runId, workItemId, observerWorkItemId }: StandaloneBatchProgressQuery): string {
  return JSON.stringify([root, definitionId, runId, workItemId, observerWorkItemId]);
}

// The sandbox's fallback page also returns HTTP 200. Check the fixed installed entry itself.
async function installed(root: string, agentId: string, expected: string): Promise<boolean> {
  const agent = path.join(await realpath(root), 'agents', agentId);
  const file = path.join(agent, 'viewer', 'index.html');
  if (await realpath(file) !== file || !(await lstat(path.join(agent, 'Agent.md'))).isFile()
    || !(await lstat(file)).isFile()) { return false; }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) { hash.update(chunk); }
  return hash.digest('hex') === expected && await realpath(file) === file;
}

/** Server-only, one explicit grant per frozen direct edge. Closing it also fences in-flight reads. */
export function registerWebBatchProgress(options: WebBatchProgressRegistration): { close(): void } {
  const root = path.resolve(getDataRoot());
  const { pageId, capability, viewerSha256, standaloneItemAccess: files } = options;
  const scope = Object.freeze({ ...options.scope });
  const { userId, definitionId, runId, agentId } = scope;
  const toolName = files.toolName;
  const id = pageKey(root, scope);
  if (pages.has(id) || userId !== 'default' || files.userId !== userId || !toolName.trim()
    || typeof files.authorize !== 'function' || capability !== 'batch-progress'
    || !/^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,254}$/u.test(agentId) || !/^[a-f0-9]{64}$/.test(viewerSha256)) {
    throw new Error('无法登记批次工作台');
  }
  const revoke = new AbortController();
  const active = (): boolean => !revoke.signal.aborted && path.resolve(getDataRoot()) === root
    && files.userId === userId && files.toolName === toolName;
  const access: StandaloneBatchProgressAccess = {
    userId, definitionId, runId,
    async authorizeWorkbench(actual) {
      if (!active() || !isDeepStrictEqual(actual, scope) || !await installed(root, agentId, viewerSha256)) { return null; }
      return active() ? { scope, capability, pageId } : null;
    },
  };
  const owner: Registration = { root, files, agentId, access, active, signal: revoke.signal };
  pages.set(id, owner);
  return { close(): void {
    revoke.abort();
    if (pages.get(id) === owner) { pages.delete(id); }
    for (const [token, ticket] of tickets) { if (ticket.owner === owner) { tickets.delete(token); } }
  } };
}

function reader(root: string, standaloneItemAccess?: StandaloneItemAccess): CollaborationExecutionStore {
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, { standaloneItemAccess });
}

// Only the inspected ledger can supply the private source to the host's read permission check.
async function authorizeFile(
  owner: Registration, query: StandaloneBatchCandidateQuery, signal: AbortSignal,
): Promise<StandaloneItemGrant | null> {
  const { files, root } = owner;
  const ledger = await reader(root).inspectStandaloneRun(query.definitionId, query.runId);
  const batch = ledger.workItems.find(item => item.id === query.workItemId)?.batch;
  const row = batch?.items.find(item => item.itemId === query.itemId);
  const source = row?.workerAttempts?.at(-1)?.submission?.receipt.source;
  if (!source || row?.revision !== query.itemRevision || source.attemptId !== query.attemptId
    || source.userId !== files.userId || source.toolName !== files.toolName || !owner.active() || signal.aborted) { return null; }
  const grant = await files.authorize(source, 'read', signal);
  return grant && isDeepStrictEqual(grant.scope, source) ? structuredClone(grant) : null;
}

async function issue(
  owner: Registration, origin: string, query: StandaloneBatchCandidateQuery, signal: AbortSignal,
): Promise<Reply> {
  const { access } = owner;
  const candidate = await readStandaloneBatchCandidate(access, query);
  if (candidate.status !== 'available' || !owner.active()) { return unavailable; }

  const grant = await authorizeFile(owner, query, signal);
  if (!grant || signal.aborted || !owner.active()
    || !isDeepStrictEqual(await readStandaloneBatchCandidate(access, query), candidate)
    || signal.aborted || !owner.active()) { return unavailable; }

  const now = Date.now();
  for (const [token, entry] of tickets) { if (entry.expiresAt <= now) { tickets.delete(token); } }
  if (tickets.size >= maxTickets) { return unavailable; }
  const ticket = randomBytes(32).toString('hex');
  const expiresAt = now + ticketLifetimeMs;
  tickets.set(ticket, { owner, origin, query, candidate, grant, expiresAt });
  return { status: 'available', ticket, expiresAt };
}

async function redeem(ticket: Ticket, signal: AbortSignal): Promise<Reply> {
  const { owner, query, candidate, grant, expiresAt } = ticket;
  const { access, files, root } = owner;
  const live = (): boolean => owner.active() && !signal.aborted && Date.now() < expiresAt;
  const current = async (): Promise<boolean> => live()
    && isDeepStrictEqual(await readStandaloneBatchCandidate(access, query), candidate) && live();
  if (!await current()) { return unavailable; }

  const fileAccess: StandaloneItemAccess = {
    userId: files.userId, toolName: files.toolName,
    async authorize(source, purpose, abort) {
      if (!live() || purpose !== 'read' || !isDeepStrictEqual(source, grant.scope)) { return null; }
      const actual = await files.authorize(source, purpose, abort);
      return live() && isDeepStrictEqual(actual, grant) ? actual : null;
    },
  };
  const store = reader(root, fileAccess);
  const bytes = await store.readStandaloneItemFile(candidate.locator, query.ref, async stream => {
    if (!live()) { return null; }
    const data = new Uint8Array(candidate.artifact.bytes);
    let offset = 0;
    for await (const chunk of stream) {
      if (!live()) { return null; }
      data.set(chunk, offset);
      offset += chunk.length;
    }
    // Core also supports historical reads. Withhold the whole snapshot until the selection
    // and original grant still match after the potentially long file operation.
    if (offset !== data.length || !await fileAccess.authorize(grant.scope, 'read', signal) || !await current()) { return null; }
    return data;
  }, signal);
  return bytes && live() ? { status: 'available', bytes } : unavailable;
}

export async function readWebBatchProgress(
  userId: string, origin: string, input: unknown, signal: AbortSignal,
): Promise<Reply> {
  try {
    if (userId !== 'default' || signal.aborted) { return unavailable; }
    const command = commandSchema.parse(input);
    if (command.action === 'file') {
      const ticket = tickets.get(command.ticket);
      if (!ticket || ticket.origin !== origin) { return unavailable; }
      tickets.delete(command.ticket);
      return await redeem(ticket, AbortSignal.any([signal, ticket.owner.signal]));
    }
    const owner = pages.get(pageKey(path.resolve(getDataRoot()), command.query));
    if (!owner?.active()) { return unavailable; }
    if (command.action === 'grant') {
      return await issue(owner, origin, { ...command.query }, AbortSignal.any([signal, owner.signal]));
    }
    const result = await readStandaloneBatchProgress(owner.access, command.query);
    return result.status === 'available' && owner.active() && !signal.aborted
      ? { ...result, agentId: owner.agentId } : unavailable;
  } catch {
    return unavailable;
  }
}
