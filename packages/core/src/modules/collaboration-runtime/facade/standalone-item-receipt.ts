import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { collaborationIdPattern } from '../../../lib/features/agent-collaboration/editor';
import { IDENTIFIER } from './contract-execution-shared';
import type { StandaloneRunLedger } from './standalone-work-item-plan';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(IDENTIFIER).refine(s => !s.includes('..'));
const label = z.string().max(255).refine(s => !!s.trim() && !/[\\/:\p{Cc}]/u.test(s) && s !== '.' && s !== '..');
const opaque = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/).refine(s => !s.includes('..'));
const toolId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).refine(s => !/acb-[a-f0-9]{32}/i.test(s));
const claimSchema = z.object({
  definitionId: id, runId: id, workItemId: operation, itemId: z.string().regex(/^item-[0-9a-f]{64}$/),
  attemptId: operation, claimOperationId: operation, itemRevision: z.number().int().safe().nonnegative(),
}).strict();
const attemptSchema = claimSchema.extend({
  userId: label, assignedAgentId: label, sessionId: z.string().regex(/^acb-[a-f0-9]{32}$/), toolName: toolId,
  batchId: opaque, manifestDigest: digest, input: z.object({
    kind: z.enum(['attachment', 'directory']), ref: opaque,
  }).strict().readonly(),
  sourceKey: digest, inputRef: opaque, digest,
}).strict();
const sourceSchema = attemptSchema.extend({ toolCallId: toolId }).strict().readonly();
const fileSchema = z.object({
  bytes: z.number().int().safe().nonnegative(), digest, version: digest,
}).strict();
const outputSchema = fileSchema.extend({
  ref: z.string().regex(/^file-[a-f0-9]{64}$/),
  displayName: label.refine(s => !/acb-[a-f0-9]{32}/i.test(s)),
}).strict().readonly();
const detailsSchema = z.object({
  source: sourceSchema, input: fileSchema.readonly(), outputs: z.array(outputSchema).nonempty().readonly(),
}).strict();
const receiptSchema = detailsSchema.extend({ schemaVersion: z.literal(1), evidenceHash: digest }).strict().readonly();

/** Revision at claim time. Confirming the session or advancing siblings does not change this value. */
export type StandaloneItemClaim = Readonly<z.infer<typeof claimSchema>>;
export type StandaloneItemAttempt = Readonly<z.infer<typeof attemptSchema>>;
export type StandaloneItemScope = z.infer<typeof sourceSchema>;
export type StandaloneItemReceipt = z.infer<typeof receiptSchema>;
export type StandaloneItemOutput = z.infer<typeof outputSchema>;
export type StandaloneItemFile = StandaloneItemReceipt['input'];

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项工具回执与原始输入、执行尝试或证据不一致');
}

/** Reservation only. The launcher and claim owner must both confirm the real session before use. */
export function standaloneItemSessionId(claim: StandaloneItemClaim): string {
  const parsed = claimSchema.safeParse(claim);
  check(parsed.success);
  return `acb-${hash(parsed.data).slice(0, 32)}`;
}

/** Derive from an inspected ledger and an independently verified claim, never from the submitted JSON. */
export function standaloneItemAttempt(
  ledger: StandaloneRunLedger, claim: StandaloneItemClaim, sessionId: string, toolName: string,
): StandaloneItemAttempt {
  const parent = ledger.workItems.find(item => item.id === claim.workItemId);
  const batch = parent?.batch;
  const row = batch?.items.find(item => item.itemId === claim.itemId);
  check(ledger.scope.definitionId === claim.definitionId && ledger.runId === claim.runId
    && parent?.execution?.mode === 'forEach' && parent.id === `${ledger.runId}:${parent.deliveryId}`
    && batch && row && row.runId === ledger.runId && row.workItemId === parent.id
    && parent.dependsOn.length === 1 && batch.source.workItemId === parent.dependsOn[0]
    && batch.source.runId === ledger.runId && sessionId === standaloneItemSessionId(claim));
  const { input, userId } = batch.source;
  check(row.sourceKey === hash([input.kind, input.ref, row.inputRef])
    && row.itemId === `item-${hash([ledger.runId, parent.id, batch.manifestDigest, row.sourceKey])}`);
  const result = attemptSchema.readonly().safeParse({
    ...claim, userId, assignedAgentId: parent.assignedAgentId, sessionId, toolName,
    batchId: batch.batchId, manifestDigest: batch.manifestDigest, input,
    sourceKey: row.sourceKey, inputRef: row.inputRef, digest: row.digest,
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
