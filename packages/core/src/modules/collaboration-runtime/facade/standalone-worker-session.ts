import { z } from 'zod';

import { readWorkerHistory, type WorkerHistory, type WorkerHistoryEvent } from '../../../lib/features/agent/history';
import { collaborationIdPattern } from '../../../lib/features/agent-collaboration/editor';
import { SolutionExecutionContractStore } from '../../../lib/features/solution';
import { getDataRoot } from '../../../lib/paths';
import { CollaborationExecutionStore } from './contract-execution';
import type { StandaloneItemAccess } from './standalone-item-tool';
import { IDENTIFIER } from './contract-execution-shared';
import { legacyStandaloneWorkerSessionId } from './standalone-worker-attempt';

import type { StandaloneRunLedger, StandaloneWorkItemState } from './standalone-work-item-plan';

const id = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(IDENTIFIER).refine(value => !value.includes('..'));
const querySchema = z.object({
  definitionId: id, runId: id, workItemId: operation, itemId: operation.optional(), attemptId: operation,
  after: z.number().int().safe().nonnegative().optional(),
}).strict();

export interface StandaloneWorkerSessionQuery {
  readonly definitionId: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly attemptId: string;
  readonly itemId?: string;
  readonly after?: number;
}

export type StandaloneWorkerSessionEvent = WorkerHistoryEvent;

/** Trusted host grant for one run. Never deserialize this from a URL, body or IPC payload. */
export interface StandaloneWorkerSessionAccess {
  readonly userId: string;
  readonly definitionId: string;
  readonly runId: string;
}

export interface StandaloneExecutionSession {
  readonly agentId: string;
  readonly agentType: StandaloneWorkItemState['agentType'];
  readonly attemptId: string;
  readonly itemId?: string;
  /** Only present on the current board detail. Old attempts must each be verified by the host query. */
  readonly previousAttemptIds?: readonly string[];
  readonly status: 'starting' | 'unavailable' | 'available';
  readonly sessionId?: string;
}

export type StandaloneWorkerSessionResult =
  | { readonly status: 'unavailable' }
  | {
      readonly status: 'available';
      readonly scope: Omit<StandaloneWorkerSessionQuery, 'after'>;
      readonly executionSession: StandaloneExecutionSession & { status: 'available'; sessionId: string };
      readonly events: readonly StandaloneWorkerSessionEvent[];
      readonly truncated: boolean;
      readonly nextCursor: number;
    };

export function isStandaloneWorkerSessionQuery(value: unknown): value is StandaloneWorkerSessionQuery {
  return querySchema.safeParse(value).success;
}

export function standaloneQueryStore(root: string, standaloneItemAccess?: StandaloneItemAccess): CollaborationExecutionStore {
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: input => contracts.load(input),
    verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, { standaloneItemAccess });
}

/** Accept only items from inspectStandaloneRunWithBinding, which replays the operations and frozen plan. */
async function selectedHistory(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState, attemptId: string, itemId: string | undefined, userId: string,
): Promise<WorkerHistory | null> {
  if (itemId !== undefined && item.batch?.source.userId !== userId) return null;
  const attempts = itemId === undefined ? item.workerAttempts
    : item.batch?.items.find(row => row.itemId === itemId)?.workerAttempts;
  const legacy = itemId === undefined && attempts === undefined;
  const attempt = attempts?.find(entry => entry.attemptId === attemptId && entry.itemId === itemId);
  const sessionId = legacy
    ? attemptId === item.claimOperationId && legacyStandaloneWorkerSessionId(ledger, item)
    : attempt?.confirmedAt && attempt.assignedAgentId === item.assignedAgentId && attempt.expectedSessionId;
  if (!sessionId || sessionId === ledger.runId) return null;
  return readWorkerHistory({
    sessionId, runId: ledger.runId, agentId: item.assignedAgentId, agentType: item.agentType, userId,
  }, legacy);
}

/** Only the run detail needs the current attempt summary. Never resolve an older attempt as the current one. */
export async function currentExecutionSession(
  ledger: StandaloneRunLedger, item: StandaloneWorkItemState, root: string,
): Promise<StandaloneExecutionSession | undefined> {
  if (!item.claimOperationId) return;
  const current = item.workerAttempts?.at(-1);
  const previousAttemptIds = item.workerAttempts?.filter(attempt => attempt.confirmedAt
    && attempt.itemId === current?.itemId && attempt !== current).map(attempt => attempt.attemptId);
  const summary = {
    ...(previousAttemptIds?.length ? { previousAttemptIds } : {}),
    agentId: item.assignedAgentId, agentType: item.agentType, attemptId: item.claimOperationId,
    ...(current?.itemId === undefined ? {} : { itemId: current.itemId }),
  };
  if (current && !current.confirmedAt && item.status === 'running') return { ...summary, status: 'starting' };
  // Board projections can also be built against an offline copy. Never fall back to a different live data root.
  const history = root === getDataRoot()
    ? await selectedHistory(ledger, item, summary.attemptId, summary.itemId, 'default').catch(() => null) : null;
  return history ? { ...summary, status: 'available', sessionId: history.sessionId } : { ...summary, status: 'unavailable' };
}

/**
 * Web verifies the local origin and user, IPC the trusted sender and user, then authorizes that
 * user's run in the host data root. The local launchers use "default" for the single-user owner.
 * Reject duplicate URL parameters before parsing. A client selects only a ledger attempt, never
 * a user, Agent, session, file, tool result or presentation. Poll with after=nextCursor per scope.
 */
export async function readStandaloneWorkerSession(
  access: StandaloneWorkerSessionAccess, query: StandaloneWorkerSessionQuery,
): Promise<StandaloneWorkerSessionResult> {
  const unavailable = { status: 'unavailable' } as const;
  const parsed = querySchema.safeParse(query);
  if (!parsed.success || !access || typeof access.userId !== 'string' || !access.userId.trim()
    || access.definitionId !== parsed.data.definitionId || access.runId !== parsed.data.runId) return unavailable;
  const { after = 0, ...scope } = parsed.data as StandaloneWorkerSessionQuery;
  const { definitionId, runId, workItemId, attemptId, itemId } = scope;
  const { userId } = access;
  try {
    const { ledger } = await standaloneQueryStore(getDataRoot()).inspectStandaloneRunWithBinding(definitionId, runId);
    const item = ledger.workItems.find(entry => entry.id === workItemId);
    if (!item) return unavailable;
    const history = await selectedHistory(ledger, item, attemptId, itemId, userId);
    if (!history) return unavailable;
    const events = history.events.filter(event => event.sequence > after);
    return {
      status: 'available', scope,
      executionSession: {
        status: 'available', sessionId: history.sessionId, agentId: item.assignedAgentId, agentType: item.agentType,
        attemptId, ...(itemId === undefined ? {} : { itemId }),
      },
      events, truncated: history.truncated, nextCursor: events.at(-1)?.sequence ?? after,
    };
  } catch {
    // Missing, invalid and out-of-scope records are indistinguishable at the host boundary.
    return unavailable;
  }
}
