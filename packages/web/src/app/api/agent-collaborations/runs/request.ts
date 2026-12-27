import { boardAttachmentsSchema } from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { z } from 'zod';


const identifier = z.string().regex(collaborationIdPattern);
const workItem = z.string().refine((id) => {
  const parts = id.split(':');
  return parts.length <= 2 && parts.every((part) => collaborationIdPattern.test(part));
});
const version = z.number().int().safe().positive();
const revision = z.number().int().safe().nonnegative();
const target = { definitionId: identifier, runId: identifier };

export function matchesRun({ workItemId, runId }: { workItemId: string; runId: string }): boolean {
  return workItemId.startsWith(`${runId}:`) && workItem.safeParse(workItemId).success;
}

export const prepareRequest = z.object({ definitionId: identifier, version }).strict();
export const launchRequest = z.object({
  action: z.literal('launch'), requestId: z.string().uuid(),
  definitionId: identifier, version, message: z.string(),
  attachments: z.lazy(() => boardAttachmentsSchema).optional(),
}).strict();

// Recovery is a service startup operation. HTTP can select an attempt, never attest its outcome.
export const batchCommand = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('cancel'), ...target, operationId: identifier, expectedRunRevision: revision,
  }).strict(),
  z.object({
    action: z.literal('reconcile'), ...target, workItemId: workItem, itemId: z.string().regex(/^item-[0-9a-f]{64}$/),
    attemptId: identifier, operationId: identifier, expectedItemRevision: revision,
  }).strict(),
  z.object({
    action: z.literal('retryTask'), ...target, workItemId: workItem, operationId: identifier,
    expectedRunRevision: revision, expectedWorkItemRevision: revision,
  }).strict(),
]).refine(command => command.action === 'cancel' || matchesRun(command));

export const runCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('advance'), ...target }).strict(),
  z.object({ action: z.literal('execute'), ...target, workItemId: workItem, operationId: identifier }).strict(),
  z.object({
    action: z.literal('decide'), ...target, workItemId: workItem, operationId: identifier,
    decision: z.enum(['approve', 'reject', 'revise']), note: z.string().optional(),
    expectedRunRevision: revision, expectedWorkItemRevision: revision,
  }).strict(),
]);

export const runQuery = z.union([
  z.object({ requestId: z.string().uuid() }).strict(),
  z.object({ definitionId: identifier, runId: identifier.optional(), evidenceFor: workItem.optional() }).strict()
    .refine((query) => !query.evidenceFor || Boolean(query.runId)),
]);
