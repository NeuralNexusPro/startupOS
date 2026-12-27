import { z } from 'zod';

import { collaborationIdPattern } from '../../../lib/features/agent-collaboration/editor';
import { IDENTIFIER } from './contract-execution-shared';

export const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(IDENTIFIER).refine(s => !s.includes('..'));
export const label = z.string().max(255).refine(s => !!s.trim() && !/[\\/:\p{Cc}]/u.test(s) && s !== '.' && s !== '..');
const opaque = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/).refine(s => !s.includes('..'));
export const toolId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).refine(s => !/acb-[a-f0-9]{32}/i.test(s));
export const claimSchema = z.object({
  definitionId: id, runId: id, workItemId: operation, itemId: z.string().regex(/^item-[0-9a-f]{64}$/),
  attemptId: operation, claimOperationId: operation, itemRevision: z.number().int().safe().nonnegative(),
}).strict();
export const locatorSchema = claimSchema.omit({ claimOperationId: true, itemRevision: true });
// A note is untrusted task data. An attachment is a host-scoped reference, never a path or a bearer token.
export const supplementNote = z.string().trim().min(1).max(4000).refine(text =>
  /[\p{L}\p{N}]/u.test(text) && !/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\r\n\t]/g, ''))
  && !/(?:^|[\s"'=：:])(?:\/|[a-z]:[\\/])|\\|file:|acb-[a-f0-9]{32}|\b(?:bearer\s|(?:token|password|secret|api[_-]?key)\s*[:=])/i.test(text));
export const supplementRef = opaque.refine(value => !/acb-[a-f0-9]{32}/i.test(value));
export const supplementSchema = z.object({
  note: supplementNote.optional(), reference: supplementRef.optional(), digest: digest.optional(),
}).strict().refine(value => !!(value.note || value.reference) && !!value.reference === !!value.digest).readonly();
export type StandaloneItemSupplement = z.infer<typeof supplementSchema>;

export const attemptSchema = claimSchema.extend({
  userId: label, assignedAgentId: label, sessionId: z.string().regex(/^acb-[a-f0-9]{32}$/), toolName: toolId,
  executionMode: z.literal('agent-session-v1').optional(),
  batchId: opaque, manifestDigest: digest, input: z.object({
    kind: z.enum(['attachment', 'directory']), ref: opaque,
  }).strict().readonly(),
  sourceKey: digest, inputRef: opaque, digest, supplement: supplementSchema.optional(),
}).strict();
const call = z.object({ toolName: toolId, callId: toolId, detailsDigest: digest }).strict();
const sessionResult = call.omit({ callId: true }).extend({
  buildId: opaque, files: z.array(call.extend({ displayName: label }).readonly()).nonempty().readonly(),
}).readonly();
export const sourceSchema = attemptSchema.extend({
  toolCallId: toolId, sessionResult: sessionResult.optional(),
}).strict().readonly();
const fileSchema = z.object({
  bytes: z.number().int().safe().nonnegative(), digest, version: digest,
}).strict();
const outputSchema = fileSchema.extend({
  ref: z.string().regex(/^file-[a-f0-9]{64}$/),
  displayName: label.refine(s => !/acb-[a-f0-9]{32}/i.test(s)),
}).strict().readonly();
export const detailsSchema = z.object({
  source: sourceSchema, input: fileSchema.readonly(), outputs: z.array(outputSchema).nonempty().readonly(),
}).strict();
export const receiptSchema = detailsSchema.extend({ schemaVersion: z.union([z.literal(1), z.literal(2)]), evidenceHash: digest }).strict().readonly();

export const observationSchema = z.union([
  z.object({ state: z.enum(['running', 'unknown']) }).strict(),
  z.object({ state: z.enum(['not_dispatched', 'exited']), proofDigest: digest }).strict(),
  z.object({ state: z.literal('completed'), proofDigest: digest, evidenceHash: digest }).strict(),
]);
export type StandaloneItemObservation = Readonly<Required<z.infer<typeof observationSchema>>>;

export type StandaloneItemLocator = Readonly<z.infer<typeof locatorSchema>>;
/** Revision at claim time. Confirming the session or advancing siblings does not change this value. */
export type StandaloneItemClaim = Readonly<z.infer<typeof claimSchema>>;
export type StandaloneItemAttempt = Readonly<z.infer<typeof attemptSchema>>;
export type StandaloneItemScope = z.infer<typeof sourceSchema>;
export type StandaloneItemReceipt = z.infer<typeof receiptSchema>;
export type StandaloneItemOutput = z.infer<typeof outputSchema>;
export type StandaloneItemFile = StandaloneItemReceipt['input'];
