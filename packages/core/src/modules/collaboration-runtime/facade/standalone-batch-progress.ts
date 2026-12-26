import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { getDataRoot } from '../../../lib/paths';
import {
  summarizeStandaloneBatch, type StandaloneBatchProgressCounts, type StandaloneBatchStage,
} from './standalone-batch-stage';
import { digest, locatorSchema, type StandaloneItemLocator, type StandaloneItemOutput } from './standalone-item-schema';
import { standaloneQueryStore, type StandaloneWorkerSessionAccess } from './standalone-worker-session';
import type { StandaloneBatchItem, StandaloneItemIssue, StandaloneWorkItemState } from './standalone-work-item-plan';

interface BatchTarget {
  readonly definitionId: string;
  readonly runId: string;
  /** The forEach parent, distinct from its direct downstream observer. */
  readonly workItemId: string;
  readonly observerWorkItemId: string;
}

export interface StandaloneBatchObserverScope extends BatchTarget {
  readonly userId: string;
  readonly definitionVersion: number;
  readonly agentId: string;
  readonly agentType: StandaloneWorkItemState['agentType'];
}

export interface StandaloneBatchWorkbench {
  readonly scope: StandaloneBatchObserverScope;
  readonly capability: 'batch-progress';
  /** Opaque registration key. Never a URL, path, session or tool receipt. */
  readonly pageId: string;
}

/** Host-only. Authenticate the caller and run first, then resolve an installed, trusted page on every read. */
export interface StandaloneBatchProgressAccess extends StandaloneWorkerSessionAccess {
  authorizeWorkbench(scope: StandaloneBatchObserverScope): Promise<StandaloneBatchWorkbench | null>;
}

export interface StandaloneBatchProgressCursor {
  readonly batchKey: string;
  readonly revision: number;
}

export interface StandaloneBatchProgressQuery extends BatchTarget {
  /** Omit on open and reconnect. */
  readonly cursor?: StandaloneBatchProgressCursor;
}

export interface StandaloneBatchCandidateQuery extends BatchTarget {
  readonly batchKey: string;
  readonly itemId: string;
  readonly itemRevision: number;
  readonly attemptId: string;
  readonly ref: string;
}

export interface StandaloneBatchArtifact {
  readonly ref: string;
  readonly displayName: string;
  readonly bytes: number;
  readonly digest: string;
}

export interface StandaloneBatchProgressItem {
  readonly itemId: string;
  readonly ordinal: number;
  readonly displayName: string;
  readonly revision: number;
  readonly attemptId?: string;
  readonly status: StandaloneBatchItem['status'] | 'canceled';
  readonly issue?: { readonly status: StandaloneItemIssue['status']; readonly reason: string };
  /** Candidate availability for review conveys no approval or file access. */
  readonly reviewState: 'not_ready' | 'candidate';
  readonly artifactRefs: readonly string[];
  readonly artifacts: readonly StandaloneBatchArtifact[];
}

export type { StandaloneBatchProgressCounts, StandaloneBatchStage } from './standalone-batch-stage';

export type StandaloneBatchProgress = BatchTarget & StandaloneBatchProgressCursor & {
  readonly pageId: string;
  /** Always the whole batch, even for an empty delta. */
  readonly counts: StandaloneBatchProgressCounts;
  /** Absent while any row is pending, running or unresolved. A stage never grants delivery. */
  readonly stage?: StandaloneBatchStage;
  readonly items: readonly StandaloneBatchProgressItem[];
} & ({ readonly mode: 'full' } | { readonly mode: 'delta'; readonly baseRevision: number });

const unavailable = Object.freeze({ status: 'unavailable' } as const);
export type StandaloneBatchProgressResult =
  | typeof unavailable
  | ({ readonly status: 'available' } & StandaloneBatchProgress);

export type StandaloneBatchCandidateResult =
  | typeof unavailable
  | { readonly status: 'available'; readonly locator: StandaloneItemLocator; readonly artifact: StandaloneBatchArtifact };

const targetSchema = locatorSchema.pick({ definitionId: true, runId: true, workItemId: true })
  .extend({ observerWorkItemId: locatorSchema.shape.workItemId });
const revision = z.number().int().safe().nonnegative();
const querySchema = targetSchema.extend({
  cursor: z.object({ batchKey: digest, revision }).strict().optional(),
});
const candidateSchema = locatorSchema.extend({
  observerWorkItemId: locatorSchema.shape.workItemId, batchKey: digest, itemRevision: revision,
  ref: z.string().regex(/^file-[a-f0-9]{64}$/),
});

export function isStandaloneBatchProgressQuery(value: unknown): value is StandaloneBatchProgressQuery {
  return querySchema.safeParse(value).success;
}

export function isStandaloneBatchCandidateQuery(value: unknown): value is StandaloneBatchCandidateQuery {
  return candidateSchema.safeParse(value).success;
}

async function observe(
  access: StandaloneBatchProgressAccess | undefined, { definitionId, runId, workItemId, observerWorkItemId }: BatchTarget,
) {
  if (!access || access.definitionId !== definitionId || access.runId !== runId
    || typeof access.userId !== 'string' || !access.userId.trim() || typeof access.authorizeWorkbench !== 'function') return;
  const { userId } = access;
  // The store verifies the complete published plan, frozen edges, manifest, operations and current attempts.
  const store = standaloneQueryStore(getDataRoot());
  const { binding, ledger } = await store.inspectStandaloneRunWithBinding(definitionId, runId);
  const parent = ledger.workItems.find(item => item.id === workItemId);
  const observer = ledger.workItems.find(item => item.id === observerWorkItemId);
  const batch = parent?.batch;
  if (!batch || parent.execution?.mode !== 'forEach' || batch.source.userId !== userId
    || !observer?.dependsOn.includes(workItemId)) return;

  const target = { definitionId, runId, workItemId, observerWorkItemId };
  const scope = Object.freeze({
    ...target, userId, definitionVersion: ledger.definitionVersion,
    agentId: observer.assignedAgentId, agentType: observer.agentType,
  });
  const grant = await access.authorizeWorkbench(scope);
  if (grant?.capability !== 'batch-progress' || !isDeepStrictEqual(grant.scope, scope)
    || typeof grant.pageId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(grant.pageId)
    || /acb-[a-f0-9]{32}/i.test(grant.pageId)) return;

  // A cursor is a cache key, never a grant. Do not expose the source batch handle or submission ID.
  const batchKey = createHash('sha256').update(JSON.stringify([
    scope, grant.pageId, batch.manifestDigest, batch.submissionId,
  ])).digest('hex');
  // File selection is stricter than polling. A retry can supersede this candidate while the
  // host authorizes the page. A change on a sibling row must not invalidate the selection.
  const stillCurrent = async (row: StandaloneBatchItem) => {
    const latest = await store.inspectStandaloneRunWithBinding(definitionId, runId);
    const current = latest.ledger.workItems.find(item => item.id === workItemId)?.batch;
    return isDeepStrictEqual(binding, latest.binding) && current?.submissionId === batch.submissionId
      && current.manifestDigest === batch.manifestDigest && current.source.userId === userId
      && isDeepStrictEqual(current.items[row.ordinal - 1], row);
  };
  return { ledger, batch, target, pageId: grant.pageId, batchKey, stillCurrent };
}

/** Only for a row of a verified ledger. Never search backwards for a successful attempt. */
function currentOutputs(row: StandaloneBatchItem) {
  return row.status === 'submitted' ? row.workerAttempts?.at(-1)?.submission?.receipt.outputs : undefined;
}

export function currentBatchRow(row: StandaloneBatchItem) {
  const latest = row.status === 'pending' ? undefined : row.workerAttempts?.at(-1);
  return {
    itemId: row.itemId, ordinal: row.ordinal, revision: row.revision,
    displayName: row.displayName.replace(/acb-[a-f0-9]{32}/gi, '…'),
    ...(latest ? { attemptId: latest.attemptId } : {}),
    artifactRefs: currentOutputs(row)?.map(file => file.ref) ?? [],
  };
}

function artifact({ ref, displayName, bytes, digest }: StandaloneItemOutput): StandaloneBatchArtifact {
  return { ref, displayName, bytes, digest };
}

// Free-form diagnostics may include private tool data. Only publish the verified issue category.
const issueReasons = {
  failed: '本项执行失败', needs_input: '请补充本项资料', unknown: '本项执行状态待核对',
};

function progressItem(row: StandaloneBatchItem): StandaloneBatchProgressItem {
  const issue = row.status === 'pending' ? undefined : row.workerAttempts?.at(-1)?.issue;
  const outputs = currentOutputs(row);
  return {
    ...currentBatchRow(row), status: row.status,
    ...(issue ? { issue: { status: issue.status, reason: issueReasons[issue.status] } } : {}),
    reviewState: outputs ? 'candidate' : 'not_ready',
    artifacts: outputs?.map(artifact) ?? [],
  };
}

/**
 * Server-only. A run revision indexes the verified operation log. Multi-operation writes can
 * skip revisions, so only a contiguous poll may return a delta. Replace on full, merge by
 * itemId on the exact baseRevision, ignore duplicate/older responses within the same batch.
 */
export async function readStandaloneBatchProgress(
  access: StandaloneBatchProgressAccess | undefined, query: StandaloneBatchProgressQuery,
): Promise<StandaloneBatchProgressResult> {
  try {
    const parsed = querySchema.parse(query) as StandaloneBatchProgressQuery;
    const view = await observe(access, parsed);
    if (!view) return unavailable;
    const { ledger, batch, target, pageId, batchKey } = view;
    const { cursor } = parsed;
    const { revision } = ledger;
    const summary = summarizeStandaloneBatch(ledger, target.workItemId);
    if (!summary) return unavailable;
    const header = { status: 'available' as const, ...target, batchKey, pageId, revision, ...summary };
    if (cursor?.batchKey === batchKey) {
      const delta = { ...header, mode: 'delta' as const, baseRevision: cursor.revision };
      if (cursor.revision === revision) return { ...delta, items: [] };
      const last = ledger.operations.at(-1);
      if (cursor.revision === revision - 1 && last) {
        // Session confirmation and activity on other nodes do not advance a public row version.
        if (last.workItemId !== target.workItemId || last.kind === 'item-confirm') return { ...delta, items: [] };
        const row = batch.items.find(item => item.itemId === last.itemId);
        if (row) return { ...delta, items: [progressItem(row)] };
      }
    }
    return { ...header, mode: 'full', items: batch.items.map(progressItem) };
  } catch {
    return unavailable;
  }
}

/**
 * Resolve metadata only. The host must still authorize and verify bytes with readStandaloneItemFile,
 * rechecking this selection inside its consume callback before releasing the private snapshot.
 */
export async function readStandaloneBatchCandidate(
  access: StandaloneBatchProgressAccess | undefined, query: StandaloneBatchCandidateQuery,
): Promise<StandaloneBatchCandidateResult> {
  try {
    const parsed = candidateSchema.parse(query) as StandaloneBatchCandidateQuery;
    const view = await observe(access, parsed);
    if (!view || view.batchKey !== parsed.batchKey) return unavailable;
    const { definitionId, runId, workItemId, itemId, attemptId, itemRevision, ref } = parsed;
    const row = view.batch.items.find(item => item.itemId === itemId);
    const latest = row?.workerAttempts?.at(-1);
    if (row?.status !== 'submitted' || row.revision !== itemRevision || latest?.attemptId !== attemptId) return unavailable;
    const output = currentOutputs(row)?.find(file => file.ref === ref);
    if (!output || !await view.stillCurrent(row)) return unavailable;
    return { status: 'available', locator: { definitionId, runId, workItemId, itemId, attemptId }, artifact: artifact(output) };
  } catch {
    return unavailable;
  }
}
