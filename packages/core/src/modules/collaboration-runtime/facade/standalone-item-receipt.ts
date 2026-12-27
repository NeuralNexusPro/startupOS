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

export function hashJson(value: unknown): string {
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
  return `acb-${hashJson(parsed.data).slice(0, 32)}`;
}

/** Derive from an inspected ledger and an independently verified claim, never from the submitted JSON. */
export function standaloneItemAttempt(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, sessionId: string, toolName: string, ordinal?: number,
  operations: readonly StandaloneRunOperation[] = ledger.operations,
  newMode?: StandaloneItemAttempt['executionMode'],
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
  check(row.sourceKey === hashJson([input.kind, input.ref, row.inputRef])
    && row.itemId === `item-${hashJson([ledger.runId, parent.id, batch.manifestDigest, row.sourceKey])}`);
  // A retry or a proven unstarted dispatch retains the last authorized supplement. Never attach
  // a later answer to an earlier claim when reconstructing its receipt, lease or issue.
  const supplement = claim.itemRevision > 1 && operations.findLast(op => op.itemId === row.itemId
    && op.resumption?.supplement && op.resumption.expectedItemRevision < claim.itemRevision)?.resumption?.supplement;
  const executionMode = newMode ?? row.workerAttempts?.find(entry => entry.attemptId === claim.attemptId)?.executionMode;
  const result = attemptSchema.readonly().safeParse({
    ...(executionMode !== undefined ? { executionMode } : {}),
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
  return `file-${hashJson([source, displayName])}`;
}

type Details = Pick<StandaloneItemReceipt, 'source' | 'input' | 'outputs'>;

export function standaloneItemEvidence({ source, input, outputs }: Details): string {
  return `本项已提交 ${outputs.length} 份文件。\n回执摘要 ${hashJson([source, input, outputs])}`;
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
  check(parsed.success && !source.executionMode && !source.sessionResult
    && isDeepStrictEqual(parsed.data, { source, input, outputs }));
  return Object.freeze({ schemaVersion: 1, ...parsed.data, evidenceHash: evidenceHash(parsed.data) });
}

/** The reader supplies native provenance, never a preassembled receipt or a legacy tool return. */
export function sessionItemReceipt(
  source: StandaloneItemScope, input: StandaloneItemFile, outputs: readonly StandaloneItemOutput[],
): StandaloneItemReceipt {
  check(source.executionMode === 'agent-session-v1' && source.sessionResult);
  const details = detailsSchema.parse({ source, input, outputs });
  return Object.freeze({ schemaVersion: 2, ...details, evidenceHash: evidenceHash(details) });
}

/** For ledger replay. First admission additionally requires isCapturedStandaloneItemReceipt. */
export function verifyStandaloneItemReceipt(
  value: unknown, attempt: StandaloneItemAttempt, expectedEvidenceHash: string,
): StandaloneItemReceipt {
  const parsed = receiptSchema.safeParse(value);
  check(parsed.success);
  const receipt = parsed.data;
  const { toolCallId, sessionResult, ...owner } = receipt.source;
  if (attempt.executionMode === 'agent-session-v1') {
    check(receipt.schemaVersion === 2 && sessionResult && sessionResult.files.length === receipt.outputs.length);
    const calls = new Map<string, { toolName?: string; detailsDigest?: string }>([[toolCallId, sessionResult]]);
    for (const [index, file] of sessionResult.files.entries()) {
      const prior = calls.get(file.callId);
      check(file.displayName === receipt.outputs[index]?.displayName && receipt.outputs[index]!.bytes > 0
        && (!prior || prior.toolName === file.toolName && prior.detailsDigest === file.detailsDigest));
      if (!prior) calls.set(file.callId, file);
    }
  } else check(receipt.schemaVersion === 1 && !sessionResult);
  check(isDeepStrictEqual(owner, attempt) && receipt.input.digest === attempt.digest
    && receipt.evidenceHash === expectedEvidenceHash && evidenceHash(receipt) === expectedEvidenceHash);
  const refs = new Set<string>();
  for (const file of receipt.outputs) {
    check(!refs.has(file.ref) && file.ref === standaloneItemFileRef(receipt.source, file.displayName));
    refs.add(file.ref);
  }
  return receipt;
}
