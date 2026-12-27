import { createHash } from 'node:crypto';
import { z } from 'zod';

import { CollaborationMutationConflictError } from './contract-execution-shared';
import {
  claimSchema, locatorSchema, supplementNote, supplementRef, supplementSchema,
  type StandaloneItemAttempt, type StandaloneItemSupplement,
} from './standalone-item-schema';
import type { StandaloneBatchItem, StandaloneRunLedger, StandaloneRunOperation } from './standalone-work-item-plan';

const target = locatorSchema.extend({
  operationId: claimSchema.shape.claimOperationId.refine(id => !/acb-[a-f0-9]{32}|:(?:issue|submit|failure)$/i.test(id)),
  expectedItemRevision: claimSchema.shape.itemRevision,
});
const command = z.union([
  target.extend({ action: z.literal('retryItem') }),
  target.extend({
    action: z.literal('supplementItem'), note: supplementNote.optional(), reference: supplementRef.optional(),
  }).refine(value => !!(value.note || value.reference)),
]);

export type StandaloneItemResumeRequest = Readonly<Required<z.infer<typeof target>>> & (
  | { readonly action: 'retryItem' }
  | { readonly action: 'supplementItem'; readonly note?: string; readonly reference?: string }
);

export interface StandaloneItemResumeReceipt {
  readonly status: 'queued';
  readonly definitionId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly itemId: string;
  readonly revision: number;
  readonly itemRevision: number;
}

export class StandaloneItemResumeAccessError extends Error {
  readonly code = 'STANDALONE_ITEM_ACCESS_DENIED';
  constructor() { super('无权处理该项，或原图及补充资料已变更或授权失效'); }
}

export function isStandaloneItemResumeRequest(value: unknown): value is StandaloneItemResumeRequest {
  return command.safeParse(value).success;
}

export function parseResumeRequest(value: unknown): StandaloneItemResumeRequest {
  const parsed = command.safeParse(value);
  if (!parsed.success) throw new TypeError('单项命令无效，请核对定位、版本和补充资料');
  return parsed.data as StandaloneItemResumeRequest;
}

/** Do not offer a retry on top of an unresolved legacy reservation or an earlier successful submission. */
export function availableItemAction(ledger: StandaloneRunLedger, row: StandaloneBatchItem) {
  const latest = row.workerAttempts?.at(-1);
  if (ledger.stopRequestedAt || ledger.status !== 'running' || !latest?.issue?.stopped
    || !row.workerAttempts?.every(entry => entry === latest || ledger.operations.some(op =>
      op.itemId === row.itemId && op.workerAttemptId === entry.attemptId
      && (op.kind === 'item-resume' || op.reconciliation?.observation.state === 'not_dispatched')))) return;
  if (row.status === 'failed') return 'retryItem' as const;
  if (row.status === 'needs_input') return 'supplementItem' as const;
  return undefined;
}

/** Reconstruct the exact canonical record for admission, replay and lost replies. */
export function resumeOperation(
  attempt: StandaloneItemAttempt, operationId: string, expectedItemRevision: number,
  action: StandaloneItemResumeRequest['action'], supplement: StandaloneItemSupplement | undefined, recordedAt: string,
): StandaloneRunOperation {
  const { definitionId, runId, workItemId, itemId, attemptId } = attempt;
  const data = supplement && supplementSchema.parse(supplement);
  const request = parseResumeRequest({
    definitionId, runId, workItemId, itemId, attemptId, operationId, expectedItemRevision, action,
    ...(data?.note ? { note: data.note } : {}), ...(data?.reference ? { reference: data.reference } : {}),
  });
  const resumption = { expectedItemRevision, action, ...(data ? { supplement: data } : {}) };
  return {
    kind: 'item-resume', operationId, workItemId, itemId, workerAttemptId: attemptId, recordedAt, resumption,
    payloadHash: createHash('sha256').update(JSON.stringify([attempt, request, data?.digest, recordedAt])).digest('hex'),
  };
}

/** A grant can expire while waiting for capacity. Withdraw only this enqueue, preserving the original issue. */
export function revokedResumeOperation(queued: StandaloneRunOperation, recordedAt: string): StandaloneRunOperation {
  const { workItemId, itemId, workerAttemptId } = queued;
  const payloadHash = createHash('sha256').update(JSON.stringify([queued.payloadHash, recordedAt])).digest('hex');
  return {
    kind: 'item-resume-revoked', operationId: `revoked-${payloadHash}`, workItemId, itemId, workerAttemptId,
    payloadHash, recordedAt,
  };
}

/** Return the original queue receipt, even when the attempt has since run or the batch has closed. */
export function queueReceipt(ledger: StandaloneRunLedger, request: StandaloneItemResumeRequest) {
  const index = ledger.operations.findIndex(op => op.operationId === request.operationId);
  if (index < 0) return;
  const previous = ledger.operations[index]!;
  const { definitionId, runId, workItemId, itemId, expectedItemRevision, action } = request;
  const data = previous.resumption;
  if (previous.kind !== 'item-resume' || previous.workItemId !== workItemId || previous.itemId !== itemId
    || previous.workerAttemptId !== request.attemptId || data?.expectedItemRevision !== expectedItemRevision
    || data.action !== action || action === 'supplementItem'
      && (data.supplement?.note !== request.note || data.supplement?.reference !== request.reference)) {
    throw new CollaborationMutationConflictError('单项操作号与已受理的请求冲突');
  }
  return {
    status: 'queued' as const, definitionId, runId, workItemId, itemId,
    revision: index + 1, itemRevision: expectedItemRevision + 1,
  } satisfies StandaloneItemResumeReceipt;
}

/** Optimistic read and under-lock CAS use exactly the same row and generation checks. */
export function resumeTarget(ledger: StandaloneRunLedger, request: StandaloneItemResumeRequest, toolName: string) {
  const parent = ledger.workItems.find(item => item.id === request.workItemId);
  const row = parent?.batch?.items.find(item => item.itemId === request.itemId);
  const entry = row?.workerAttempts?.at(-1);
  if (parent?.status !== 'running' || !row || !entry || entry.toolName !== toolName
    || entry.attemptId !== request.attemptId || row.revision !== request.expectedItemRevision
    || availableItemAction(ledger, row) !== request.action) {
    throw new CollaborationMutationConflictError('任务状态已变化，请刷新后核对当前项');
  }
  return { parent, row, entry };
}
