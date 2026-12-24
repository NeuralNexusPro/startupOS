import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { isElectron } from '@originos/core/lib/integrations/electron/env';
import { z } from 'zod';

import { acceptance, batchFailure, boardRunsUrl } from './batch-bridge';

import type {
  StandaloneBoardCancellationRequest, StandaloneBoardReconciliationRequest, StandaloneItemHistoryQuery,
  StandaloneItemHistoryResult, StandaloneItemResumeReceipt, StandaloneItemResumeRequest,
} from '@originos/core/modules/collaboration-runtime/facade';

export type ItemQuery = StandaloneItemHistoryQuery;
export type ItemHistory = Extract<StandaloneItemHistoryResult, { status: 'available' }>;
export type ItemCommand = StandaloneItemResumeRequest
  | ({ action: 'cancel' } & StandaloneBoardCancellationRequest)
  | ({ action: 'reconcile' } & StandaloneBoardReconciliationRequest);
type Command = ItemCommand | ({ action: 'itemHistory' } & ItemQuery);
type Failure = z.infer<typeof batchFailure>;
type ControlReceipt = { status: 'accepted' };
type ItemReply = Failure | StandaloneItemResumeReceipt | ControlReceipt;
const uncertain = { status: 'uncertain' } as const;
const invalid = { status: 'rejected', code: 400 } as const;

const id = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(/^[a-zA-Z0-9][a-zA-Z0-9._@:-]*$/)
  .refine(value => !value.includes('..') && !/acb-[a-f0-9]{32}/i.test(value));
const revision = z.number().int().safe().nonnegative();
const run = { definitionId: id, runId: id };
const item = { ...run, workItemId: operation, itemId: z.string().regex(/^item-[a-f0-9]{64}$/) };
const target = { ...item, attemptId: operation, operationId: operation, expectedItemRevision: revision };
const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/)
  .refine(value => !value.includes('..') && !/acb-[a-f0-9]{32}/i.test(value));
const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('itemHistory'), ...item }).strict(),
  z.object({ action: z.literal('cancel'), ...run, operationId: operation, expectedRunRevision: revision }).strict(),
  z.object({ action: z.literal('reconcile'), ...target }).strict(),
  z.object({ action: z.literal('retryItem'), ...target }).strict(),
  z.object({
    action: z.literal('supplementItem'), ...target,
    note: z.string().trim().min(1).max(4000).optional(), reference: reference.optional(),
  }).strict(),
]).refine(value => (value.action === 'cancel' || value.workItemId.startsWith(`${value.runId}:`))
  && (value.action !== 'supplementItem' || !!(value.note || value.reference)));

const attemptStatus = z.enum(['running', 'failed', 'needs_input', 'submitted', 'unknown', 'canceled']);
const itemStatus = z.enum(['pending', ...attemptStatus.options]);
const action = z.enum(['retryItem', 'supplementItem']);
const history = z.object({
  ...item, status: z.literal('available'), ordinal: z.number().int().safe().positive(),
  itemRevision: revision, itemStatus, stopped: z.boolean(), attemptId: operation.optional(), resumeAction: action.optional(),
  attempts: z.array(z.object({
    attemptId: operation, status: z.enum(['not_dispatched', ...attemptStatus.options]), confirmed: z.boolean(),
    reason: z.string().regex(/^[\p{Script=Han}，。！？、（） ]{1,128}$/u).optional(),
    evidenceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    resumedBy: action.optional(),
  }).strict()),
}).strict().refine(value => {
  const last = value.attempts.at(-1);
  if (new Set(value.attempts.map(entry => entry.attemptId)).size !== value.attempts.length) { return false; }
  if (value.itemStatus === 'pending') { return !value.attemptId && !value.resumeAction; }
  if (!last || value.attemptId !== last.attemptId || last.status !== value.itemStatus) { return false; }
  return !value.resumeAction || (!value.stopped && !last.resumedBy
    && value.itemStatus === (value.resumeAction === 'retryItem' ? 'failed' : 'needs_input'));
});
const queued = z.object({
  ...item, status: z.literal('queued'), revision: revision.positive(), itemRevision: revision.positive(),
}).strict();
const stop = { stopRequestedAt: z.string().datetime().optional(), unconfirmedItems: revision.optional() };
const cancelReceipt = z.object({
  ...run, revision, stopRequestedAt: z.string().datetime(), unconfirmedItems: revision,
}).strict();
const reconcileReceipt = z.object({ ...run, revision, ...stop, itemStatus, itemRevision: revision })
  .strict().refine(value => !!value.stopRequestedAt === (value.unconfirmedItems !== undefined));
const sameItem = (a: ItemQuery, b: ItemQuery): boolean => a.definitionId === b.definitionId && a.runId === b.runId
  && a.workItemId === b.workItemId && a.itemId === b.itemId;

interface ItemBridge {
  dispatchStandaloneBatch?(input: Command): Promise<unknown>;
}

// This bounds waiting for an acknowledgement only. Losing it never cancels or repeats the operation.
const responseTimeout = 30_000;
async function exchange(input: Command, desktop: boolean): Promise<unknown> {
  if (desktop) {
    const bridge = (window as Window & { electron?: { collaboration?: ItemBridge } }).electron?.collaboration;
    if (!bridge?.dispatchStandaloneBatch) { return { status: 'rejected', code: 503 }; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        bridge.dispatchStandaloneBatch(input),
        new Promise(resolve => { timer = setTimeout(() => resolve(uncertain), responseTimeout); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  const options = { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(responseTimeout) } as const;
  const response = input.action === 'itemHistory'
    ? await fetch(`${boardRunsUrl}?${new URLSearchParams({
      view: input.action, definitionId: input.definitionId, runId: input.runId,
      workItemId: input.workItemId, itemId: input.itemId,
    })}`, { ...options, method: 'GET' })
    : await fetch(boardRunsUrl, {
      ...options, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
  if (!response.ok) { return { status: 'rejected', code: response.status }; }
  if (response.status !== 200) { return uncertain; }
  return z.object({ data: z.unknown() }).strict().parse(await response.json()).data;
}

const desktopHost = (): boolean => isElectron() || (typeof navigator !== 'undefined' && /\bElectron\//i.test(navigator.userAgent));

export async function itemHistory(query: ItemQuery): Promise<StandaloneItemHistoryResult | Failure> {
  const input = { ...query, action: 'itemHistory' as const };
  if (!request.safeParse(input).success) { return invalid; }
  try {
    const value = await exchange(input, desktopHost());
    const result = z.union([batchFailure, z.object({ status: z.literal('unavailable') }).strict(), history]).safeParse(value);
    if (result.success && (result.data.status !== 'available' || sameItem(query, result.data))) { return result.data; }
  } catch { /* Do not expose diagnostics from either transport. */ }
  return uncertain;
}

export async function submitItem(input: ItemCommand, definitionVersion: number): Promise<ItemReply> {
  if (!request.safeParse(input).success) { return invalid; }
  try {
    const desktop = desktopHost();
    const value = await exchange(input, desktop);
    const failure = batchFailure.safeParse(value);
    if (failure.success) { return failure.data; }
    if (input.action === 'retryItem' || input.action === 'supplementItem') {
      const result = queued.parse(value);
      return sameItem(input, result) && result.itemRevision === input.expectedItemRevision + 1 ? result : uncertain;
    }
    if (!controlMatches(value, input, desktop, definitionVersion)) { return uncertain; }
    return { status: 'accepted' };
  } catch { return uncertain; }
}

function controlMatches(
  value: unknown, input: Exclude<ItemCommand, StandaloneItemResumeRequest>, desktop: boolean, version: number,
): boolean {
  const sameRun = (result: Pick<ItemQuery, 'definitionId' | 'runId'>): boolean =>
    result.definitionId === input.definitionId && result.runId === input.runId;
  if (desktop) {
    const result = acceptance.parse(value);
    return sameRun(result) && result.definitionVersion === version;
  }
  if (input.action === 'cancel') {
    const result = cancelReceipt.parse(value);
    return sameRun(result) && result.revision > input.expectedRunRevision;
  }
  const result = reconcileReceipt.parse(value);
  return sameRun(result) && result.itemRevision >= input.expectedItemRevision;
}

// The board projection omits the frozen Agent type and the run-wide stop count.
// Read them from the existing public run view, independently of any command acknowledgement.
const parent = z.object({
  id: operation, assignedAgentId: z.string(), agentType: z.enum(['assistant', 'role-agent']),
  execution: z.object({ mode: z.literal('forEach') }),
});
const snapshot = z.object({
  scope: z.object({ kind: z.literal('agent-collaboration'), definitionId: id }), runId: id,
  revision, definitionVersion: revision.positive(), workItems: z.array(z.unknown()), ...stop,
});
export type BatchParent = {
  agentType: z.infer<typeof parent>['agentType']; revision: number; unconfirmedItems?: number;
};
export async function batchParent(
  input: Omit<ItemQuery, 'itemId'>, definitionVersion: number, agentId: string, signal: AbortSignal,
): Promise<BatchParent | undefined> {
  const { definitionId, runId, workItemId } = input;
  const response = await fetch(`${boardRunsUrl}?${new URLSearchParams({ definitionId, runId })}`, {
    cache: 'no-store', redirect: 'error', signal,
  });
  if (!response.ok) { return; }
  const { data } = z.object({ data: snapshot }).strict().parse(await response.json());
  if (data.scope.definitionId !== definitionId || data.runId !== runId || data.definitionVersion !== definitionVersion
    || !!data.stopRequestedAt !== (data.unconfirmedItems !== undefined)) { return; }
  const found = data.workItems.map(row => parent.safeParse(row)).find(row => row.success && row.data.id === workItemId);
  if (found?.success && found.data.assignedAgentId === agentId) {
    return { agentType: found.data.agentType, revision: data.revision, unconfirmedItems: data.unconfirmedItems };
  }
  return undefined;
}
