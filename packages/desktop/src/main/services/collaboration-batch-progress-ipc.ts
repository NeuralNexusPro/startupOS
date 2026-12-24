import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ipcMain, type IpcMainInvokeEvent, type WebFrameMain } from 'electron';
import { z } from 'zod';

import { SolutionExecutionContractStore } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import type {
  StandaloneBatchCandidateQuery, StandaloneBatchCandidateResult, StandaloneBatchProgressAccess,
  StandaloneBatchProgressQuery, StandaloneBatchWorkbench, StandaloneItemAccess, StandaloneItemGrant,
} from '@originos/core/modules/collaboration-runtime/facade';
import {
  IPC_CHANNELS, type StandaloneBatchProgressCommand, type StandaloneBatchProgressReply,
} from '../ipc-protocol';

const channel = IPC_CHANNELS.COLLAB_BATCH_PROGRESS_READ;
const unavailable = { status: 'unavailable' } as const;
const ticketLifetimeMs = 60_000;
const maxTickets = 256;

export interface DesktopBatchProgressRegistration extends StandaloneBatchWorkbench {
  /** Digest of the trusted viewer entry from the installer. Never trust a page's own declaration. */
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
  readonly frame: WebFrameMain;
  readonly expiresAt: number;
  readonly query: StandaloneBatchCandidateQuery;
  readonly candidate: Extract<StandaloneBatchCandidateResult, { status: 'available' }>;
  readonly grant: StandaloneItemGrant;
}

function pageKey(root: string, { definitionId, runId, workItemId, observerWorkItemId }: StandaloneBatchProgressQuery): string {
  return JSON.stringify([root, definitionId, runId, workItemId, observerWorkItemId]);
}

async function installed(root: string, agentId: string, expected: string): Promise<boolean> {
  const agent = path.join(await realpath(root), 'agents', agentId);
  const file = path.join(agent, 'viewer', 'index.html');
  if (await realpath(file) !== file || !(await lstat(path.join(agent, 'Agent.md'))).isFile()
    || !(await lstat(file)).isFile()) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === expected && await realpath(file) === file;
}

async function reader(root: string, standaloneItemAccess?: StandaloneItemAccess) {
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, { standaloneItemAccess });
}

// The renderer selects a public ref. Only Core's inspected ledger supplies its private source.
async function authorizeFile(
  owner: Registration, query: StandaloneBatchCandidateQuery, trusted: () => boolean,
): Promise<StandaloneItemGrant | null> {
  const { root, files } = owner;
  const store = await reader(root);
  const ledger = await store.inspectStandaloneRun(query.definitionId, query.runId);
  const batch = ledger.workItems.find(item => item.id === query.workItemId)?.batch;
  const row = batch?.items.find(item => item.itemId === query.itemId);
  const source = row?.workerAttempts?.at(-1)?.submission?.receipt.source;
  if (!source || row?.revision !== query.itemRevision || source.attemptId !== query.attemptId
    || source.userId !== files.userId || source.toolName !== files.toolName || !owner.active() || !trusted()) return null;
  const grant = await files.authorize(source, 'read', owner.signal);
  return grant && isDeepStrictEqual(grant.scope, source) ? structuredClone(grant) : null;
}

/** Read-only main-process grants have no dependency on the scheduler or a Worker session. */
export class StandaloneBatchProgressIpc {
  private readonly pages = new Map<string, Registration>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly shutdown = new AbortController();

  constructor(private readonly isTaskBoardSender: (event: IpcMainInvokeEvent) => boolean) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => this.read(event, args));
  }

  install(options: DesktopBatchProgressRegistration): { close(): void } {
    const root = path.resolve(getDataRoot());
    const { pageId, capability, viewerSha256, standaloneItemAccess: files } = options;
    const scope = Object.freeze({ ...options.scope });
    const { userId, definitionId, runId, agentId } = scope;
    const toolName = files.toolName;
    const id = pageKey(root, scope);
    if (this.shutdown.signal.aborted || this.pages.has(id) || userId !== 'default' || files.userId !== userId
      || !toolName.trim() || typeof files.authorize !== 'function' || capability !== 'batch-progress'
      || !/^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,254}$/u.test(agentId) || !/^[a-f0-9]{64}$/.test(viewerSha256)) {
      throw new Error('无法登记批次工作台');
    }
    const revoke = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, revoke.signal]);
    const active = () => !signal.aborted && path.resolve(getDataRoot()) === root
      && files.userId === userId && files.toolName === toolName;
    const access: StandaloneBatchProgressAccess = {
      userId, definitionId, runId,
      async authorizeWorkbench(actual) {
        if (!active() || !isDeepStrictEqual(actual, scope) || !await installed(root, agentId, viewerSha256)) return null;
        return active() ? { scope, capability, pageId } : null;
      },
    };
    const owner = { root, files, agentId, access, active, signal };
    this.pages.set(id, owner);
    return { close: () => {
      revoke.abort();
      if (this.pages.get(id) === owner) this.pages.delete(id);
      for (const [token, ticket] of this.tickets) if (ticket.owner === owner) this.tickets.delete(token);
    } };
  }

  dispose(): void {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort();
    this.pages.clear();
    this.tickets.clear();
    ipcMain.removeHandler(channel);
  }

  private async read(event: IpcMainInvokeEvent, args: unknown[]): Promise<StandaloneBatchProgressReply> {
    try {
      const frame = event.senderFrame;
      const trusted = () => !this.shutdown.signal.aborted && frame === event.senderFrame && this.isTaskBoardSender(event);
      if (!frame || !trusted() || args.length !== 1 || !this.pages.size) return unavailable;
      const { isStandaloneBatchProgressQuery, isStandaloneBatchCandidateQuery, readStandaloneBatchProgress } =
        await import('@originos/core/modules/collaboration-runtime/facade');
      const command: StandaloneBatchProgressCommand = z.discriminatedUnion('action', [
        z.object({ action: z.literal('progress'), query: z.custom<StandaloneBatchProgressQuery>(isStandaloneBatchProgressQuery) }).strict(),
        z.object({ action: z.literal('grant'), query: z.custom<StandaloneBatchCandidateQuery>(isStandaloneBatchCandidateQuery) }).strict(),
        z.object({ action: z.literal('file'), ticket: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
      ]).parse(args[0]);
      if (!trusted()) return unavailable;
      if (command.action === 'file') {
        const ticket = this.tickets.get(command.ticket);
        if (!ticket || ticket.frame !== frame) return unavailable;
        this.tickets.delete(command.ticket);
        return await this.redeem(ticket, trusted);
      }
      const owner = this.pages.get(pageKey(path.resolve(getDataRoot()), command.query));
      if (!owner?.active()) return unavailable;
      if (command.action === 'grant') return await this.issue(owner, frame, { ...command.query }, trusted);
      const result = await readStandaloneBatchProgress(owner.access, command.query);
      return result.status === 'available' && owner.active() && trusted()
        ? { ...result, agentId: owner.agentId } : unavailable;
    } catch {
      return unavailable;
    }
  }

  private async issue(
    owner: Registration, frame: WebFrameMain, query: StandaloneBatchCandidateQuery, trusted: () => boolean,
  ): Promise<StandaloneBatchProgressReply> {
    const { readStandaloneBatchCandidate } = await import('@originos/core/modules/collaboration-runtime/facade');
    const { access } = owner;
    const candidate = await readStandaloneBatchCandidate(access, query);
    if (candidate.status !== 'available' || !owner.active() || !trusted()) return unavailable;

    const grant = await authorizeFile(owner, query, trusted);
    if (!grant || !owner.active() || !trusted()
      || !isDeepStrictEqual(await readStandaloneBatchCandidate(access, query), candidate)
      || !owner.active() || !trusted()) return unavailable;

    const now = Date.now();
    for (const [token, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(token);
    if (this.tickets.size >= maxTickets) return unavailable;
    const ticket = randomBytes(32).toString('hex');
    const expiresAt = now + ticketLifetimeMs;
    this.tickets.set(ticket, { owner, frame, query, candidate, grant, expiresAt });
    return { status: 'available', ticket, expiresAt };
  }

  private async redeem(ticket: Ticket, trusted: () => boolean): Promise<StandaloneBatchProgressReply> {
    const { readStandaloneBatchCandidate } = await import('@originos/core/modules/collaboration-runtime/facade');
    const { owner, query, candidate, grant, expiresAt } = ticket;
    const { access, files, root, signal } = owner;
    const live = () => owner.active() && trusted() && Date.now() < expiresAt;
    const current = async () => live() && isDeepStrictEqual(await readStandaloneBatchCandidate(access, query), candidate) && live();
    if (!await current()) return unavailable;

    const fileAccess: StandaloneItemAccess = {
      userId: files.userId, toolName: files.toolName,
      async authorize(source, purpose, abort) {
        if (!live() || purpose !== 'read' || !isDeepStrictEqual(source, grant.scope)) return null;
        const actual = await files.authorize(source, purpose, abort);
        return live() && isDeepStrictEqual(actual, grant) ? actual : null;
      },
    };
    const store = await reader(root, fileAccess);
    const bytes = await store.readStandaloneItemFile(candidate.locator, query.ref, async stream => {
      if (!live()) return null;
      const data = new Uint8Array(candidate.artifact.bytes);
      let offset = 0;
      for await (const chunk of stream) {
        if (!live()) return null;
        data.set(chunk, offset);
        offset += chunk.length;
      }
      // A verified historical snapshot is not sufficient when a retry or revocation raced the read.
      if (offset !== data.length || !await fileAccess.authorize(grant.scope, 'read', signal) || !await current()) return null;
      return data;
    }, signal);
    return bytes && live() ? { status: 'available', bytes } : unavailable;
  }
}
