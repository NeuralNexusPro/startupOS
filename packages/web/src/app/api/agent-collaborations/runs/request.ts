import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { z } from 'zod';


const identifier = z.string().regex(collaborationIdPattern);
const workItem = z.string().refine((id) => {
  const parts = id.split(':');
  return parts.length <= 2 && parts.every((part) => collaborationIdPattern.test(part));
});
const version = z.number().int().safe().positive();
const target = { definitionId: identifier, runId: identifier };

export const prepareRequest = z.object({ definitionId: identifier, version }).strict();
export const launchRequest = z.object({
  action: z.literal('launch'), requestId: z.string().uuid(),
  definitionId: identifier, version, message: z.string(),
}).strict();
export const runCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('advance'), ...target }).strict(),
  z.object({ action: z.literal('execute'), ...target, workItemId: workItem, operationId: identifier }).strict(),
  z.object({
    action: z.literal('decide'), ...target, workItemId: workItem, operationId: identifier,
    decision: z.enum(['approve', 'reject', 'revise']), note: z.string().optional(),
    expectedRunRevision: z.number().int().safe().nonnegative(),
    expectedWorkItemRevision: z.number().int().safe().nonnegative(),
  }).strict(),
]);

export const runQuery = z.union([
  z.object({ requestId: z.string().uuid() }).strict(),
  z.object({ definitionId: identifier, runId: identifier.optional(), evidenceFor: workItem.optional() }).strict()
    .refine((query) => !query.evidenceFor || Boolean(query.runId)),
]);
