import { z } from 'zod';

import type {
  StandaloneBatchArtifact, StandaloneBatchCandidateQuery, StandaloneBatchProgress,
  StandaloneBatchProgressQuery, StandaloneBatchProgressResult,
} from '@originos/core/modules/collaboration-runtime/facade';

type Target = Omit<StandaloneBatchProgressQuery, 'cursor'>;
export interface BatchSelection {
  readonly query: Target;
  readonly agentId: string;
}
type Page = Extract<StandaloneBatchProgressResult, { status: 'available' }> & { agentId: string };
export type BatchSnapshot = Extract<Page, { mode: 'full' }>;
export type BatchState =
  | { status: 'loading' | 'unavailable'; snapshot?: never }
  | { status: 'disconnected'; snapshot?: BatchSnapshot; updatedAt?: number }
  | { status: 'available'; snapshot: BatchSnapshot; change: StandaloneBatchProgress; updatedAt: number };

type Command =
  | { action: 'progress'; query: StandaloneBatchProgressQuery }
  | { action: 'grant'; query: StandaloneBatchCandidateQuery }
  | { action: 'file'; ticket: string };
interface BatchBridge {
  readStandaloneBatchProgress(command: Command): Promise<unknown>;
}

const POLL_MS = 3000;
const TIMEOUT_MS = 15000;
const number = z.number().int().nonnegative().safe();
const key = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const ref = z.string().regex(/^file-[a-f0-9]{64}$/);
const itemId = z.string().regex(/^item-[a-f0-9]{64}$/);
const attemptId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._@:-]{0,255}$/);
export const batchFile = z.object({ itemId, itemRevision: number, attemptId, ref }).strict();
export type BatchFile = z.infer<typeof batchFile>;
const artifact = z.object({
  ref, bytes: number, digest,
  displayName: key.max(255).refine(name => name !== '.' && name !== '..' && !/[\\/:\p{Cc}\p{Cf}]/u.test(name)),
});
const row = z.object({
  itemId, attemptId: attemptId.optional(), revision: number, ordinal: number.positive(), displayName: key,
  status: z.enum(['pending', 'running', 'submitted', 'needs_input', 'failed', 'unknown', 'canceled']),
  issue: z.object({ status: z.enum(['needs_input', 'failed', 'unknown']), reason: key }).optional(),
  reviewState: z.enum(['not_ready', 'candidate']), artifactRefs: z.array(ref), artifacts: z.array(artifact),
}).refine(item => item.status !== 'canceled'
  || (item.reviewState === 'not_ready' && item.artifactRefs.length === 0 && item.artifacts.length === 0));
const stage = z.object({
  roundId: digest, stopped: z.boolean(),
  issues: z.array(z.object({
    itemId, ordinal: number.positive(), status: z.enum(['needs_input', 'failed', 'canceled']),
  }).strict()),
}).strict();
// Strip unrecognized fields at the host boundary, including nested metadata.
const header = z.object({
  status: z.literal('available'), definitionId: key, runId: key, workItemId: key, observerWorkItemId: key,
  agentId: key, pageId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/).refine(id => !/acb-[a-f0-9]{32}/i.test(id)),
  batchKey: digest,
  revision: number, items: z.array(row), stage: stage.optional(),
  counts: z.object({
    total: number, pending: number, running: number, submitted: number,
    needs_input: number, failed: number, unknown: number, canceled: number,
  }),
});
const progress = z.discriminatedUnion('mode', [
  header.extend({ mode: z.literal('full') }), header.extend({ mode: z.literal('delta'), baseRevision: number }),
]);
const grant = z.object({ status: z.literal('available'), ticket: key, expiresAt: number });

async function send(command: Command, signal: AbortSignal): Promise<unknown> {
  const desktop = window as Window & { electron?: { collaboration?: BatchBridge } };
  if (desktop.electron !== undefined || /\bElectron\//i.test(navigator.userAgent)) {
    const bridge = desktop.electron?.collaboration;
    if (!bridge?.readStandaloneBatchProgress) { return; }
    return bridge.readStandaloneBatchProgress(command);
  }
  const response = await fetch('/api/collaboration/task-board/batch-progress', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command), signal,
  });
  if (command.action === 'file') {
    if (!response.ok || response.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/octet-stream') { return; }
    return { status: 'available', bytes: new Uint8Array(await response.arrayBuffer()) };
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.status >= 500 && (body as { status?: unknown } | null)?.status !== 'unavailable') {
    throw new Error('工作台暂时断线');
  }
  return response.ok ? body : undefined;
}

// Abort locally too. A hung IPC invocation cannot be cancelled in the main process.
async function request(command: Command, owner: AbortSignal): Promise<unknown> {
  owner.throwIfAborted();
  const pending = new AbortController();
  const abort = (): void => pending.abort();
  const timeout = window.setTimeout(abort, TIMEOUT_MS);
  owner.addEventListener('abort', abort);
  try {
    return await Promise.race([
      send(command, pending.signal),
      new Promise<never>((_, reject) => pending.signal.addEventListener('abort', () => reject(pending.signal.reason))),
    ]);
  } finally {
    window.clearTimeout(timeout);
    owner.removeEventListener('abort', abort);
  }
}

function matches({ query, agentId }: BatchSelection, page: Page): boolean {
  return agentId === page.agentId && query.definitionId === page.definitionId && query.runId === page.runId
    && query.workItemId === page.workItemId && query.observerWorkItemId === page.observerWorkItemId;
}

function consistent({ items, counts }: BatchSnapshot): boolean {
  if (new Set(items.map(item => item.itemId)).size !== items.length) { return false; }
  const { total, ...remaining } = counts;
  for (const [index, item] of items.entries()) {
    if (item.ordinal !== index + 1 || --remaining[item.status] < 0) { return false; }
  }
  return total === items.length && Object.values(remaining).every(value => value === 0);
}

/** Check against the full, ordered snapshot even when the response contains no rows. */
function consistentStage({ items, counts, stage }: BatchSnapshot): boolean {
  if (!stage) { return true; }
  if (!counts.total || counts.pending || counts.running || counts.unknown || (counts.canceled && !stage.stopped)) {
    return false;
  }
  if (stage.issues.length !== counts.total - counts.submitted) { return false; }
  let lastOrdinal = 0;
  for (const { itemId, ordinal, status } of stage.issues) {
    const item = items[ordinal - 1];
    if (ordinal <= lastOrdinal || item?.itemId !== itemId || item.status !== status) { return false; }
    lastOrdinal = ordinal;
  }
  return true;
}

function replaceRows(previous: BatchSnapshot | undefined, page: BatchSnapshot): BatchSnapshot | undefined {
  const items = [...page.items].sort((a, b) => a.ordinal - b.ordinal);
  if (previous) {
    if (previous.items.length !== items.length) { return; }
    for (const [index, item] of items.entries()) {
      const old = previous.items[index];
      if (!old || old.itemId !== item.itemId || old.ordinal !== item.ordinal || old.revision > item.revision) { return; }
      if (old.revision === item.revision) {
        if (old.status !== item.status || old.attemptId !== item.attemptId) { return; }
        items[index] = old;
      } else if (page.revision === previous.revision) { return; }
    }
  }
  return { ...page, items };
}

function applyDelta(previous: BatchSnapshot, page: Extract<Page, { mode: 'delta' }>): BatchSnapshot | undefined {
  const { baseRevision, ...latest } = page;
  if (page.revision === previous.revision && baseRevision < previous.revision) { return previous; }
  const heartbeat = page.revision === baseRevision && page.items.length === 0;
  if (baseRevision !== previous.revision || (!heartbeat && page.revision !== baseRevision + 1)) { return; }
  const items = [...previous.items];
  for (const item of page.items) {
    const index = item.ordinal - 1;
    const old = previous.items[index];
    if (!old || old.itemId !== item.itemId || items[index] !== old) { return; }
    if (item.revision <= old.revision) { return previous; }
    items[index] = item;
  }
  // Only rows are incremental. The latest header replaces counts and clears an omitted stage on retry.
  return { ...latest, mode: 'full', items };
}

/** The same ledger revision can gain or lose stage support on reconnect, but cannot change rounds. */
function refreshStage(previous: BatchSnapshot, next: BatchSnapshot): BatchSnapshot | undefined {
  const before = previous.stage;
  const after = next.stage;
  if (!before || !after) { return before === after ? previous : next; }
  return before.roundId === after.roundId && before.stopped === after.stopped ? previous : undefined;
}

/** One contiguous public delta, or a replacement read. Never derive totals by counting messages. */
function merge(previous: BatchSnapshot | undefined, page: Page): BatchSnapshot | undefined {
  const same = previous?.batchKey === page.batchKey ? previous : undefined;
  if (same && page.pageId !== same.pageId) { return; }
  if (same && page.revision < same.revision) { return same; }
  const next = page.mode === 'full' ? replaceRows(same, page) : same && applyDelta(same, page);
  if (!next || next === same) { return next; }
  if (!consistent(next) || !consistentStage(next)) { return; }
  return same?.revision === next.revision ? refreshStage(same, next) : next;
}

async function readProgress(
  selection: BatchSelection, previous: BatchSnapshot | undefined, signal: AbortSignal,
): Promise<Page | 'disconnected' | undefined> {
  const { definitionId, runId, workItemId, observerWorkItemId } = selection.query;
  const target = { definitionId, runId, workItemId, observerWorkItemId };
  const query = previous ? { ...target, cursor: { batchKey: previous.batchKey, revision: previous.revision } } : target;
  try {
    const parsed = progress.safeParse(await request({ action: 'progress', query }, signal));
    if (!parsed.success || !matches(selection, parsed.data) || (!previous && parsed.data.mode !== 'full')) { return; }
    return parsed.data;
  } catch { return 'disconnected'; }
}

export function observeBatch(selection: BatchSelection, publish: (state: BatchState) => void): () => void {
  let timer: number;
  let pending: AbortController | undefined;
  let snapshot: BatchSnapshot | undefined;
  let updatedAt: number | undefined;

  function cancel(): void {
    pending?.abort();
    window.clearTimeout(timer);
  }
  function stop(): void {
    cancel();
    window.removeEventListener('online', reconnect);
    window.removeEventListener('offline', disconnected);
    snapshot = undefined;
  }
  function reconnect(): void {
    cancel();
    void poll(true);
  }
  function disconnected(): void {
    cancel();
    publish({ status: 'disconnected', snapshot, updatedAt });
    timer = window.setTimeout(reconnect, POLL_MS);
  }
  function unavailable(): void {
    stop();
    publish({ status: 'unavailable' });
  }

  async function poll(full: boolean): Promise<void> {
    const controller = new AbortController();
    pending = controller;
    const page = await readProgress(selection, full ? undefined : snapshot, controller.signal);
    if (controller.signal.aborted) { return; }
    pending = undefined;
    if (page === 'disconnected') { disconnected(); return; }
    if (!page) { unavailable(); return; }
    const next = merge(snapshot, page);
    if (!next) {
      if (full) { unavailable(); return; }
      publish({ status: 'disconnected', snapshot, updatedAt });
      reconnect();
      return;
    }
    if (full && page.revision < next.revision) {
      timer = window.setTimeout(reconnect, POLL_MS);
      return;
    }
    updatedAt = Date.now();
    timer = window.setTimeout(() => { void poll(false); }, POLL_MS);
    if (next !== snapshot || full) {
      snapshot = next;
      publish({ status: 'available', snapshot, change: page.mode === 'full' ? next : page, updatedAt });
    }
  }
  window.addEventListener('online', reconnect);
  window.addEventListener('offline', disconnected);
  void poll(true);
  return stop;
}

export function currentArtifact(snapshot: BatchSnapshot | undefined, file: BatchFile): StandaloneBatchArtifact | undefined {
  const item = snapshot?.items.find(candidate => candidate.itemId === file.itemId);
  if (item?.status !== 'submitted' || item.reviewState !== 'candidate' || item.revision !== file.itemRevision
    || item.attemptId !== file.attemptId || !item.artifactRefs.includes(file.ref)) { return; }
  return item.artifacts.find(candidate => candidate.ref === file.ref);
}

/** Neither a ticket nor a file URL crosses the frame boundary. Re-check after each asynchronous step. */
export async function readBatchFile(
  current: () => BatchSnapshot | undefined, file: BatchFile, signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  const snapshot = current();
  const expected = currentArtifact(snapshot, file);
  if (!snapshot || !expected || signal.aborted) { return; }
  const { definitionId, runId, workItemId, observerWorkItemId, batchKey } = snapshot;
  const { itemId, itemRevision, attemptId, ref } = file;
  const query = { definitionId, runId, workItemId, observerWorkItemId, batchKey, itemId, itemRevision, attemptId, ref };
  const valid = (): boolean => {
    const latest = current();
    const match = currentArtifact(latest, file);
    return !signal.aborted && latest?.batchKey === batchKey && match?.digest === expected.digest && match.bytes === expected.bytes;
  };
  try {
    const reply = grant.safeParse(await request({ action: 'grant', query }, signal));
    if (!reply.success || reply.data.expiresAt <= Date.now() || !valid()) { return; }
    const received = await request({ action: 'file', ticket: reply.data.ticket }, signal) as { status?: unknown; bytes?: unknown } | undefined;
    if (received?.status === 'available' && received.bytes instanceof Uint8Array
      && received.bytes.byteLength === expected.bytes && valid()) {
      // An IPC view may share a larger backing buffer. Do not clone adjacent bytes into a frame.
      return received.bytes.buffer.byteLength === expected.bytes ? received.bytes : new Uint8Array(received.bytes);
    }
  } catch { /* A single unavailable candidate cannot invalidate its siblings. */ }
  return;
}
