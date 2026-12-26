import { getMimeType } from '@originos/core/lib/features/sandbox/mime';
import { z } from 'zod';

import { desktopHost } from './batch-bridge';

import type { WorkerSessionPreview, WorkerSessionScope } from './worker-session';
import type {
  StandaloneDeliverable, StandaloneDeliverableFileQuery, StandaloneDeliverablesQuery,
} from '@originos/core/modules/collaboration-runtime/facade';

export interface DeliverySelection {
  query: StandaloneDeliverablesQuery;
  revision: number;
  state: StandaloneDeliverable['state'];
  display: StandaloneDeliverable['artifactDisplay'];
}

type Command = { action: 'list'; query: StandaloneDeliverablesQuery }
  | { action: 'file'; query: StandaloneDeliverableFileQuery };
interface DeliveryBridge {
  readStandaloneDeliverables(command: Command): Promise<unknown>;
}

const fileSchema = z.object({
  ref: z.string().regex(/^delivery-\d{13}-[a-f0-9]{64}$/),
  expiresAt: z.number().int().safe(),
  revision: z.number().int().nonnegative().safe(),
  state: z.enum(['accepted', 'pending_hitl', 'candidate']),
  displayName: z.string().min(1).max(255).refine(name => name !== '.' && name !== '..' && !/[\\/:\p{Cc}\p{Cf}]/u.test(name)),
  artifactDisplay: z.enum(['default', 'html', 'markdown']),
  bytes: z.number().int().nonnegative().safe(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().refine(file => file.ref.startsWith(`delivery-${file.expiresAt}-`) && file.expiresAt > Date.now());
const list = z.object({ status: z.literal('available'), files: z.array(fileSchema).nonempty() }).strict();
const binary = z.object({ status: z.literal('available'), file: fileSchema, bytes: z.instanceof(Uint8Array) }).strict();
const failure = z.object({ status: z.enum(['unsupported', 'too_large']) }).strict();

async function send(command: Command, signal: AbortSignal): Promise<unknown> {
  if (desktopHost()) {
    const host = window as Window & { electron?: { collaboration?: DeliveryBridge } };
    return host.electron?.collaboration?.readStandaloneDeliverables?.(command);
  }
  const response = await fetch('/api/collaboration/task-board/deliverables', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command), signal,
  });
  if (response.status !== 200) { return; }
  const type = response.headers.get('content-type')?.split(';')[0]?.trim();
  if (type === 'application/json') { return response.json(); }
  if (command.action === 'file' && type === 'application/octet-stream') {
    return new Uint8Array(await response.arrayBuffer());
  }
  return;
}

async function request(command: Command, owner: AbortSignal): Promise<unknown> {
  if (owner.aborted) { return; }
  const pending = new AbortController();
  const abort = (): void => pending.abort();
  owner.addEventListener('abort', abort);
  const timer = window.setTimeout(abort, 30_000);
  try {
    return await Promise.race([
      send(command, pending.signal),
      new Promise<undefined>(resolve => pending.signal.addEventListener('abort', () => resolve(undefined))),
    ]);
  } catch { return; }
  finally {
    window.clearTimeout(timer);
    owner.removeEventListener('abort', abort);
  }
}

async function inventory(query: StandaloneDeliverablesQuery, signal: AbortSignal): Promise<readonly StandaloneDeliverable[] | undefined> {
  const result = list.safeParse(await request({ action: 'list', query }, signal));
  if (signal.aborted || !result.success) { return; }
  const { files } = result.data;
  if ((!query.itemId && files.length !== 1) || new Set(files.map(file => file.ref)).size !== files.length) { return; }
  return files;
}

export async function listDeliverables(
  { query, revision, state, display }: DeliverySelection, signal: AbortSignal,
): Promise<readonly StandaloneDeliverable[] | undefined> {
  const files = await inventory(query, signal);
  if (files?.some(file => file.revision !== revision || file.state !== state
    || (file.artifactDisplay !== display && !(query.itemId && file.artifactDisplay === 'default')))) { return; }
  return files;
}

/** Only an unambiguous file from this submitted attempt and build may supply viewer bytes. */
export async function readWorkerArtifact(
  scope: WorkerSessionScope, preview: WorkerSessionPreview, signal: AbortSignal,
): Promise<{ blob: Blob; current: () => Promise<boolean> } | undefined> {
  const { itemId, attemptId, definitionId, runId, workItemId } = scope;
  if (!itemId || preview.view.kind !== 'artifact') { return; }
  const { buildId, mediaType } = preview.view.artifact;
  if (!buildId || mediaType === 'application/octet-stream') { return; }
  const query = { definitionId, runId, workItemId, itemId, workerBuild: { attemptId, buildId } };
  const lookup = async (): Promise<StandaloneDeliverable | undefined> => {
    const files = await inventory(query, signal);
    if (!files || files.some(file => file.state !== 'candidate')) { return; }
    const matches = files.filter(file => file.artifactDisplay === 'default'
      && getMimeType(file.displayName.toLowerCase()).split(';')[0] === mediaType);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const file = await lookup();
  if (!file) { return; }
  const bytes = await readDeliverable(query, file, 'preview', signal);
  if (signal.aborted || typeof bytes === 'string') { return; }
  return {
    blob: new Blob([bytes], { type: 'application/octet-stream' }),
    async current(): Promise<boolean> {
      const latest = await lookup();
      return !!latest && sameDelivery(latest, file);
    },
  };
}

// A metadata recheck issues a fresh expiring ref. Keep the original pin and compare the submission itself.
export function sameDelivery(a: StandaloneDeliverable, b: StandaloneDeliverable): boolean {
  return a.revision === b.revision && a.state === b.state && a.displayName === b.displayName
    && a.artifactDisplay === b.artifactDisplay && a.bytes === b.bytes && a.digest === b.digest;
}

export async function readDeliverable(
  query: StandaloneDeliverablesQuery, file: StandaloneDeliverable, purpose: StandaloneDeliverableFileQuery['purpose'],
  signal: AbortSignal,
): Promise<Uint8Array | 'unavailable' | 'unsupported' | 'too_large'> {
  if (file.expiresAt <= Date.now()) { return 'unavailable'; }
  const reply = await request({ action: 'file', query: { ...query, ref: file.ref, purpose } }, signal);
  if (signal.aborted || file.expiresAt <= Date.now()) { return 'unavailable'; }
  const error = failure.safeParse(reply);
  if (error.success) { return error.data.status; }
  if (reply instanceof Uint8Array && !desktopHost()) {
    return reply.byteLength === file.bytes ? reply : 'unavailable';
  }
  const result = binary.safeParse(reply);
  if (!result.success || !desktopHost() || result.data.file.ref !== file.ref || !sameDelivery(result.data.file, file)
    || result.data.bytes.byteLength !== file.bytes) { return 'unavailable'; }
  return result.data.bytes;
}
