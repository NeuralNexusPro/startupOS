import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { suggestArtifactDisplay, type ArtifactDisplay } from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import { hasStandaloneFileDelivery } from './standalone-batch-ledger';
import { currentDeliveryFile, deliveryFileVersion, verifyDeliveryFile } from './standalone-delivery-file';
import { acceptedOutputPin, itemOutputDirectory, recheckItemFile } from './standalone-item-files';
import { locatorSchema } from './standalone-item-schema';
import type { StandaloneItemAccess } from './standalone-item-tool';
import { standaloneQueryStore, type StandaloneWorkerSessionAccess } from './standalone-worker-session';

export interface StandaloneDeliverablesQuery {
  readonly definitionId: string;
  readonly runId: string;
  readonly workItemId: string;
  /** For a row, use its own forEach parent and itemId. No observer or historical attempt. */
  readonly itemId?: string;
  /** An execution viewer can further restrict a row read to its own attempt and build. */
  readonly workerBuild?: { readonly attemptId: string; readonly buildId: string };
}

export interface StandaloneDeliverableFileQuery extends StandaloneDeliverablesQuery {
  readonly ref: string;
  readonly purpose: 'preview' | 'download';
}

export interface StandaloneDeliverable {
  readonly ref: string;
  readonly expiresAt: number;
  /** Row revision for a candidate, work item revision for a standalone file. */
  readonly revision: number;
  readonly state: 'accepted' | 'pending_hitl' | 'candidate';
  readonly displayName: string;
  readonly artifactDisplay: ArtifactDisplay;
  readonly bytes: number;
  readonly digest: string;
}

export interface StandaloneDeliverableScope extends StandaloneDeliverablesQuery {
  readonly userId: string;
  readonly definitionVersion: number;
  readonly revision: number;
  readonly state: StandaloneDeliverable['state'];
  readonly purpose: 'metadata' | StandaloneDeliverableFileQuery['purpose'];
  readonly approverName?: string;
}

/** Host only. Resolve the authenticated principal, actual review permission and live run grant independently. */
export interface StandaloneDeliverableAccess extends StandaloneWorkerSessionAccess {
  readonly approverName?: string;
  readonly standaloneItemAccess?: StandaloneItemAccess;
  readonly signal?: AbortSignal;
  authorize(scope: StandaloneDeliverableScope): Promise<boolean>;
}

const unavailable = Object.freeze({ status: 'unavailable' } as const);
export type StandaloneDeliverablesResult = typeof unavailable
  | { readonly status: 'available'; readonly files: readonly StandaloneDeliverable[] };
export type StandaloneDeliverableFileResult = typeof unavailable
  | { readonly status: 'unsupported' | 'too_large' }
  | { readonly status: 'available'; readonly file: StandaloneDeliverable; readonly bytes: Uint8Array };

const target = locatorSchema.omit({ attemptId: true }).partial({ itemId: true }).extend({
  workerBuild: z.object({
    attemptId: locatorSchema.shape.attemptId, buildId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/),
  }).strict().optional(),
}).strict();
const selection = target.extend({
  ref: z.string().regex(/^delivery-\d{13}-[a-f0-9]{64}$/), purpose: z.enum(['preview', 'download']),
});
const lifetime = 60_000;
const documentLimit = 2 * 1024 * 1024;
const fileLimit = 64 * 1024 * 1024;

export function isStandaloneDeliverablesQuery(value: unknown): value is StandaloneDeliverablesQuery {
  return target.safeParse(value).success;
}

export function isStandaloneDeliverableFileQuery(value: unknown): value is StandaloneDeliverableFileQuery {
  return selection.safeParse(value).success;
}

function requireAccess(valid: unknown): asserts valid {
  if (!valid) throw new Error('交付物不可用');
}

/** Only host authorization grants access. The expiring reference pins a selection across requests. */
async function resolve(
  access: StandaloneDeliverableAccess | undefined, query: StandaloneDeliverablesQuery,
  purpose: StandaloneDeliverableScope['purpose'], expiresAt: number, root: string,
) {
  const { definitionId, runId, workItemId, itemId } = query;
  requireAccess(access && access.definitionId === definitionId && access.runId === runId
    && access.userId?.trim() && typeof access.authorize === 'function');
  const { userId, standaloneItemAccess: host } = access;
  const signal = access.signal ?? new AbortController().signal;
  const live = () => {
    const now = Date.now();
    requireAccess(!signal.aborted && expiresAt > now && expiresAt <= now + lifetime
      && userId === access.userId && definitionId === access.definitionId && runId === access.runId);
  };
  live();
  const store = standaloneQueryStore(root);
  // Legacy path compatibility lets the board replay text, never authorizes a new file read.
  const inspect = () => itemId === undefined
    ? store.inspectStandaloneRunWithBinding(definitionId, runId, 'current')
    : store.inspectStandaloneItemWithBinding({ definitionId, runId, workItemId, itemId }, 'current');
  const { ledger } = await inspect();
  const item = ledger.workItems.find(entry => entry.id === workItemId);
  requireAccess(item && !ledger.stopRequestedAt);
  const row = item.batch?.items.find(entry => entry.itemId === itemId);
  const receipt = row?.workerAttempts?.at(-1)?.submission?.receipt;
  const source = receipt?.source;
  if (query.workerBuild) {
    requireAccess(source?.executionMode === 'agent-session-v1' && source.attemptId === query.workerBuild.attemptId
      && source.sessionResult?.buildId === query.workerBuild.buildId);
  }
  if (itemId !== undefined) {
    requireAccess(item.batch?.source.userId === userId && row?.status === 'submitted' && source
      && source.userId === userId && host?.userId === userId && host.toolName === source.toolName);
  } else {
    requireAccess(!item.batch && hasStandaloneFileDelivery(ledger, item)
      && (item.status === 'completed' || item.status === 'waiting_hitl'));
  }
  const state = item.status === 'waiting_hitl' ? 'pending_hitl' : row ? 'candidate' : 'accepted';
  const revision = row?.revision ?? item.revision;
  const review = state === 'pending_hitl' ? item.workerReceipt?.evidenceHash : undefined;
  const scope: StandaloneDeliverableScope = Object.freeze({
    ...query, userId, definitionVersion: ledger.definitionVersion, revision, state, purpose,
    ...(state === 'pending_hitl' ? { approverName: item.approverName } : {}),
  });
  const authorize = async () => {
    live();
    requireAccess(state !== 'pending_hitl' || item.approverName && access.approverName === item.approverName);
    requireAccess(await access.authorize(scope) === true);
    if (!source) return;
    requireAccess(host && host === access.standaloneItemAccess && host.userId === userId && host.toolName === source.toolName);
    const grant = await host.authorize(source, 'read', signal);
    requireAccess(grant && isDeepStrictEqual(grant.scope, source));
    return structuredClone(grant);
  };
  const grant = await authorize();
  live();
  const describe = (
    file: { bytes: number; digest: string; version: string }, displayName: string, artifactDisplay: ArtifactDisplay,
    submission: string,
  ): StandaloneDeliverable => {
    requireAccess(!/acb-[a-f0-9]{32}/i.test(displayName));
    const hash = createHash('sha256').update(JSON.stringify([
      userId, definitionId, ledger.definitionVersion, runId, workItemId, itemId, revision, state,
      submission, review, file.version, file.digest, file.bytes, displayName, artifactDisplay, expiresAt,
    ])).digest('hex');
    return { ref: 'delivery-' + expiresAt + '-' + hash, expiresAt, revision, state,
      displayName, artifactDisplay, bytes: file.bytes, digest: file.digest };
  };
  const files: StandaloneDeliverable[] = [];
  if (receipt) {
    const display = item.artifactDisplay;
    for (const { bytes, digest, version, displayName, ref } of receipt.outputs) {
      const matches = display && display !== 'default' && displayName === displayName.trim()
        && display === suggestArtifactDisplay(displayName);
      files.push(describe({ bytes, digest, version }, displayName, matches ? display : 'default', ref));
    }
  } else {
    const artifact = await deliveryFileVersion(root, ledger, item);
    requireAccess(artifact && item.artifactPath && item.machineReceipt);
    files.push(describe(artifact, path.basename(item.artifactPath), item.artifactDisplay ?? 'default',
      item.machineReceipt.operationId));
  }
  const recheck = async () => {
    requireAccess(isDeepStrictEqual(grant, await authorize()));
    const { ledger: latest } = await inspect();
    const current = latest.workItems.find(entry => entry.id === workItemId);
    requireAccess(current && !latest.stopRequestedAt && latest.definitionVersion === ledger.definitionVersion);
    if (row) {
      requireAccess(current.artifactDisplay === item.artifactDisplay && current.batch?.submissionId === item.batch?.submissionId
        && current.batch?.source.userId === userId
        && (current.status === 'waiting_hitl') === (state === 'pending_hitl')
        && (state !== 'pending_hitl' || current.workerReceipt?.evidenceHash === review)
        && isDeepStrictEqual(current.batch.items[row.ordinal - 1], row));
    } else {
      requireAccess(isDeepStrictEqual(current, item) && isDeepStrictEqual(
        await deliveryFileVersion(root, latest, current), currentDeliveryFile(ledger, item)));
    }
    live();
  };
  // A grant may be replaced even if the input has the same bytes. Pin the original throughout the read.
  const readRow = async (index: number) => {
    requireAccess(receipt && host && source && grant);
    const reader = standaloneQueryStore(root, {
      userId, toolName: host.toolName,
      async authorize(actual, action, abort) {
        live();
        requireAccess(action === 'read' && isDeepStrictEqual(actual, source));
        const current = await host.authorize(actual, action, abort);
        return isDeepStrictEqual(current, grant) ? current : null;
      },
    });
    const { itemId, attemptId } = source;
    const output = receipt.outputs[index]!;
    const target = path.join(await itemOutputDirectory(root, source), output.ref);
    const pin = await acceptedOutputPin(root, target, output);
    const bytes = await reader.readStandaloneItemFile({ definitionId, runId, workItemId, itemId, attemptId }, output.ref, async stream => {
      const data = new Uint8Array(output.bytes);
      let offset = 0;
      for await (const chunk of stream) {
        live();
        data.set(chunk, offset);
        offset += chunk.length;
      }
      requireAccess(offset === data.length);
      return data;
    }, signal);
    await recheck();
    await recheckItemFile(target, pin);
    return bytes;
  };
  return { files, item, ledger, readRow, recheck, live, signal };
}

/** Metadata only. No report body, file grant, session or path crosses the boundary. */
export async function readStandaloneDeliverables(
  access: StandaloneDeliverableAccess | undefined, query: StandaloneDeliverablesQuery, root = getDataRoot(),
): Promise<StandaloneDeliverablesResult> {
  try {
    const parsed = target.parse(query) as StandaloneDeliverablesQuery;
    const view = await resolve(access, parsed, 'metadata', Date.now() + lifetime, root);
    await view.recheck();
    return { status: 'available', files: view.files };
  } catch { return unavailable; }
}

/** Format check only. Generated documents are untrusted bytes and require an isolated static renderer. */
function supportedDocument(display: ArtifactDisplay, bytes: Uint8Array) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    if (!text || text.includes('\0')) return false;
    const html = /^(?:<!doctype\s+html\b|<html\b)/i.test(text);
    return display === 'html' ? html : display === 'markdown' && !html;
  } catch { return false; }
}

/** Reauthorize the requested purpose and withhold all bytes until the final ledger and grant checks. */
export async function readStandaloneDeliverableFile(
  access: StandaloneDeliverableAccess | undefined, query: StandaloneDeliverableFileQuery, root = getDataRoot(),
): Promise<StandaloneDeliverableFileResult> {
  try {
    const { purpose, ref, ...locator } = selection.parse(query) as StandaloneDeliverableFileQuery;
    const view = await resolve(access, locator, purpose, Number(ref.split('-')[1]), root);
    const index = view.files.findIndex(file => file.ref === ref);
    const file = view.files[index];
    requireAccess(file);
    const document = purpose === 'preview' && file.artifactDisplay !== 'default';
    if (purpose === 'preview' && !document && !locator.itemId) return { status: 'unsupported' };
    if (file.bytes > (document ? documentLimit : fileLimit)) return { status: 'too_large' };
    let bytes: Uint8Array;
    if (locator.itemId) {
      bytes = await view.readRow(index);
    } else {
      const checked = await verifyDeliveryFile(root, view.ledger, view.item, true, view.signal);
      await view.recheck();
      await checked.recheck();
      bytes = checked.data!;
    }
    if (document && !supportedDocument(file.artifactDisplay, bytes)) return { status: 'unsupported' };
    view.live();
    return { status: 'available', file, bytes };
  } catch { return unavailable; }
}
