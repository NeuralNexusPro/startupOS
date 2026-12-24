import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  attemptSchema, claimSchema, detailsSchema, digest, locatorSchema, receiptSchema, sourceSchema,
  type StandaloneItemAttempt, type StandaloneItemClaim, type StandaloneItemFile, type StandaloneItemLocator,
  type StandaloneItemOutput, type StandaloneItemReceipt, type StandaloneItemScope,
} from './standalone-item-schema';
import type { StandaloneRunLedger, StandaloneRunOperation } from './standalone-work-item-plan';

export type {
  StandaloneItemAttempt, StandaloneItemClaim, StandaloneItemFile, StandaloneItemLocator,
  StandaloneItemOutput, StandaloneItemReceipt, StandaloneItemScope,
} from './standalone-item-schema';

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项工具回执与原始输入、执行尝试或证据不一致');
}

export function parseStandaloneItemLocator(value: unknown): StandaloneItemLocator {
  const parsed = locatorSchema.safeParse(value);
  check(parsed.success);
  return parsed.data;
}

/** Reservation only. The launcher and claim owner must both confirm the real session before use. */
export function standaloneItemSessionId(claim: StandaloneItemClaim): string {
  const parsed = claimSchema.safeParse(claim);
  check(parsed.success);
  return `acb-${hash(parsed.data).slice(0, 32)}`;
}

/** Derive from an inspected ledger and an independently verified claim, never from the submitted JSON. */
export function standaloneItemAttempt(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, sessionId: string, toolName: string, ordinal?: number,
  operations: readonly StandaloneRunOperation[] = ledger.operations,
): StandaloneItemAttempt {
  const parent = ledger.workItems.find(item => item.id === claim.workItemId);
  const batch = parent?.batch;
  // Replay already knows the frozen ordinal. Keep it linear while still checking the canonical item ID.
  const row = ordinal === undefined ? batch?.items.find(item => item.itemId === claim.itemId) : batch?.items[ordinal - 1];
  check(ledger.scope.definitionId === claim.definitionId && ledger.runId === claim.runId
    && parent?.execution?.mode === 'forEach' && parent.id === `${ledger.runId}:${parent.deliveryId}`
    && batch && row && row.itemId === claim.itemId && row.runId === ledger.runId && row.workItemId === parent.id
    && parent.dependsOn.length === 1 && batch.source.workItemId === parent.dependsOn[0]
    && batch.source.runId === ledger.runId && sessionId === standaloneItemSessionId(claim));
  const { input, userId } = batch.source;
  check(row.sourceKey === hash([input.kind, input.ref, row.inputRef])
    && row.itemId === `item-${hash([ledger.runId, parent.id, batch.manifestDigest, row.sourceKey])}`);
  // A retry or a proven unstarted dispatch retains the last authorized supplement. Never attach
  // a later answer to an earlier claim when reconstructing its receipt, lease or issue.
  const supplement = claim.itemRevision > 1 && operations.findLast(op => op.itemId === row.itemId
    && op.resumption?.supplement && op.resumption.expectedItemRevision < claim.itemRevision)?.resumption?.supplement;
  const result = attemptSchema.readonly().safeParse({
    ...claim, userId, assignedAgentId: parent.assignedAgentId, sessionId, toolName,
    batchId: batch.batchId, manifestDigest: batch.manifestDigest, input,
    sourceKey: row.sourceKey, inputRef: row.inputRef, digest: row.digest, ...(supplement ? { supplement } : {}),
  });
  check(result.success);
  return result.data;
}

export function standaloneItemScope(attempt: StandaloneItemAttempt, toolCallId: string): StandaloneItemScope {
  const parsed = sourceSchema.safeParse({ ...attempt, toolCallId });
  check(parsed.success);
  return parsed.data;
}

export function standaloneItemFileRef(source: StandaloneItemScope, displayName: string): string {
  return `file-${hash([source, displayName])}`;
}

type Details = Pick<StandaloneItemReceipt, 'source' | 'input' | 'outputs'>;

export function standaloneItemEvidence({ source, input, outputs }: Details): string {
  return `本项已提交 ${outputs.length} 份文件。\n回执摘要 ${hash([source, input, outputs])}`;
}

export function standaloneItemEvidenceRef(receipt: StandaloneItemReceipt): string {
  check(digest.safeParse(receipt.evidenceHash).success);
  return `evidence/item-${receipt.evidenceHash}.md`;
}

function evidenceHash(details: Details): string {
  return createHash('sha256').update(standaloneItemEvidence(details)).digest('hex');
}

/** Compare the complete private tool return with what actually passed through the scoped writer. */
export function acceptStandaloneItemDetails(
  value: unknown, source: StandaloneItemScope, input: StandaloneItemFile, outputs: readonly StandaloneItemOutput[],
): StandaloneItemReceipt {
  const parsed = detailsSchema.safeParse(value);
  check(parsed.success && isDeepStrictEqual(parsed.data, { source, input, outputs }));
  return Object.freeze({ schemaVersion: 1, ...parsed.data, evidenceHash: evidenceHash(parsed.data) });
}

/** For ledger replay. First admission additionally requires isCapturedStandaloneItemReceipt. */
export function verifyStandaloneItemReceipt(
  value: unknown, attempt: StandaloneItemAttempt, expectedEvidenceHash: string,
): StandaloneItemReceipt {
  const parsed = receiptSchema.safeParse(value);
  check(parsed.success);
  const receipt = parsed.data;
  const { toolCallId: _call, ...owner } = receipt.source;
  check(isDeepStrictEqual(owner, attempt) && receipt.input.digest === attempt.digest
    && receipt.evidenceHash === expectedEvidenceHash && evidenceHash(receipt) === expectedEvidenceHash);
  const refs = new Set<string>();
  for (const file of receipt.outputs) {
    check(!refs.has(file.ref) && file.ref === standaloneItemFileRef(receipt.source, file.displayName));
    refs.add(file.ref);
  }
  return receipt;
}
