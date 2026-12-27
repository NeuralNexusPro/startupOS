/**
 * contract-execution-ledger — Run 账本的持久化边界——CAS 读写、互斥 mutate、租约意图认领与运行状态迁移。
 */

import { randomUUID } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { SolutionExecutionContractPort } from '../../../lib/features/solution';
import type {
  CollaborationExecutionDependencies,
  CollaborationMutationLockPort,
  CollaborationRunSnapshot,
  CollaborationRunStatus,
  CollaborationWorkItem,
  WorkItemAttempt,
  WorkItemExecutionRequest,
} from './contract-execution-types';
import * as ops from './contract-execution-ops';
import {
  CollaborationMutationConflictError,
  assertIntegrity,
  clone,
  identifier,
  updateItem,
} from './contract-execution-shared';

/**
 * Run 账本边界上下文：ledger/stages/advance 模块函数经 ctx 消费
 * 存储字段（contractPort/dataRoot/mutationLock/observers）与主类回调（now/readRun），
 * 以及依赖注入配置（dependencies/hostId/claimTtlMs/clock）。
 */
export interface ContractExecutionCtx {
  readonly contractPort: SolutionExecutionContractPort;
  readonly dataRoot: string;
  readonly dependencies: CollaborationExecutionDependencies;
  readonly mutationLock: CollaborationMutationLockPort;
  readonly hostId: string;
  readonly claimTtlMs: number;
  readonly clock: () => Date;
  now(): string;
  readRun(runId: string): Promise<CollaborationRunSnapshot>;
  readonly observers: Map<
    string,
    { observer: { checkpoint(): void }; users: number }
  >;
}

export async function runMutate(
  ctx: ContractExecutionCtx,
  runId: string,
  operation: (
    snapshot: CollaborationRunSnapshot,
  ) => CollaborationRunSnapshot | Promise<CollaborationRunSnapshot>,
): Promise<CollaborationRunSnapshot> {
  return ctx.mutationLock.withLock(runId, async () => {
    const snapshot = await ctx.readRun(runId);
    const next = await operation(clone(snapshot));
    if (next === snapshot || JSON.stringify(next) === JSON.stringify(snapshot)) {
      return snapshot;
    }
    if (next.revision !== snapshot.revision + 1) {
      throw new CollaborationMutationConflictError(
        `Expected revision ${snapshot.revision + 1}, received ${next.revision}`,
      );
    }
    await runWriteRunCas(ctx, next, snapshot.revision);
    return next;
  });
}

export async function runReadRun(
  ctx: ContractExecutionCtx,
  runId: string,
): Promise<CollaborationRunSnapshot> {
  let directories: Dirent[];
  try {
    directories = await fs.readdir(path.join(ctx.dataRoot, 'projects'), {
      withFileTypes: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Collaboration run not found: ${runId}`);
    }
    throw error;
  }
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    const filePath = runPath(ctx, directory.name, runId);
    try {
      const snapshot = JSON.parse(
        await fs.readFile(filePath, 'utf8'),
      ) as CollaborationRunSnapshot;
      if (snapshot.runId !== runId) {
        throw new Error('Run ID does not match its ledger');
      }
      assertIntegrity(await ctx.contractPort.verifyIntegrity(snapshot.contract));
      return ops.normalizeSnapshot(snapshot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`Collaboration run not found: ${runId}`);
}

// A concurrent Windows reader can briefly prevent replacement of ledger.json.
// Keep the mutation lock and the same staged bytes. Never unlink the live ledger.
const renameDelaysMs = [10, 20, 40, 80, 160];

export async function replaceRunLedgerFile(
  temporary: string, filePath: string, beforeRename?: () => void,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    // The lease or shutdown state can change during backoff. Only retry the rename.
    beforeRename?.();
    try {
      await fs.rename(temporary, filePath);
      return;
    } catch (error) {
      const wait = renameDelaysMs[attempt];
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform !== 'win32' || wait === undefined
        || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await delay(wait);
    }
  }
}

export async function runWriteRunCas(
  ctx: ContractExecutionCtx,
  snapshot: CollaborationRunSnapshot,
  expectedRevision: number,
): Promise<void> {
  const filePath = runPath(ctx, snapshot.projectId, snapshot.runId);
  const current = JSON.parse(
    await fs.readFile(filePath, 'utf8'),
  ) as CollaborationRunSnapshot;
  if (current.revision !== expectedRevision) {
    throw new CollaborationMutationConflictError(
      `Run revision changed from ${expectedRevision} to ${current.revision}`,
    );
  }
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8');
  try {
    await replaceRunLedgerFile(temporary, filePath);
    ctx.observers.get(snapshot.runId)?.observer.checkpoint();
  } finally {
    await fs.unlink(temporary).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}

export function runPath(
  ctx: ContractExecutionCtx,
  projectId: string,
  runId: string,
): string {
  return resolveCollaborationRunLedgerPath(ctx.dataRoot, { kind: 'project', projectId }, runId);
}

export type CollaborationRunScope =
  | { readonly kind: 'project'; readonly projectId: string }
  | { readonly kind: 'agent-collaboration'; readonly definitionId: string };

const STANDALONE_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

/** Explicit storage boundary for project and standalone collaboration runs. */
export function resolveCollaborationRunLedgerPath(
  dataRoot: string,
  scope: CollaborationRunScope,
  runId: string,
): string {
  identifier(runId, 'runId');
  if (scope.kind === 'project') {
    identifier(scope.projectId, 'projectId');
    return path.join(dataRoot, 'projects', scope.projectId, 'collaboration-runs', `${runId}.json`);
  }
  if (!STANDALONE_IDENTIFIER.test(scope.definitionId) || !STANDALONE_IDENTIFIER.test(runId)) {
    throw new TypeError('Invalid standalone collaboration scope');
  }
  return path.join(dataRoot, 'agent-collaborations', scope.definitionId, 'runs', runId, 'ledger.json');
}

export async function runClaimAttempt(
  ctx: ContractExecutionCtx,
  input: WorkItemExecutionRequest,
): Promise<string> {
  let attemptId = '';
  await runMutate(ctx, input.runId, (snapshot) => {
    const item = ops.item(snapshot, input.workItemId);
    const matching = item.attempts.find(
      (attempt) => attempt.requestId === input.requestId,
    );
    if (matching && matching.payloadHash !== input.payloadHash) {
      throw new Error('Execution request ID conflicts with an existing payload');
    }
    if (matching) {
      attemptId = matching.attemptId;
      return snapshot;
    }
    ops.assertRunning(snapshot);
    if (!item.dependsOn.every(
      (id) => ops.item(snapshot, id).status === 'completed',
    )) {
      throw new Error('WorkItem dependencies are not satisfied');
    }
    if (item.status === 'completed') {
      throw new Error('WorkItem is already completed');
    }
    const budgetReason = ops.newAttemptBudgetFailure(ctx.clock, snapshot, item);
    if (budgetReason) {
      const timestamp = ctx.now();
      const nextItem: CollaborationWorkItem = {
        ...item,
        status: 'failed',
        revision: item.revision + 1,
      };
      return {
        ...updateItem(snapshot, nextItem, timestamp),
        failureReason: budgetReason,
      };
    }
    const leaseEpoch = item.leaseEpoch + 1;
    const timestamp = ctx.now();
    const attempt: WorkItemAttempt = {
      attemptId: `${item.id}:attempt-${leaseEpoch}`,
      leaseEpoch,
      requestId: input.requestId,
      payloadHash: input.payloadHash,
      status: 'intent',
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    attemptId = attempt.attemptId;
    const nextItem: CollaborationWorkItem = {
      ...item,
      status: 'running',
      revision: item.revision + 1,
      leaseEpoch,
      attempts: [...item.attempts, attempt],
    };
    return updateItem(snapshot, nextItem, timestamp);
  });
  if (!attemptId) {
    const current = await runReadRun(ctx, input.runId);
    const item = ops.item(current, input.workItemId);
    const existing = item.attempts.find(
      (attempt) => attempt.requestId === input.requestId,
    );
    if (!existing) {
      throw new Error(current.failureReason ?? 'WorkItem budget exhausted');
    }
    attemptId = existing.attemptId;
  }
  return attemptId;
}

export async function runTransition(
  ctx: ContractExecutionCtx,
  runId: string,
  status: CollaborationRunStatus,
  allowed: readonly CollaborationRunStatus[],
): Promise<CollaborationRunSnapshot> {
  identifier(runId, 'runId');
  return runMutate(ctx, runId, (snapshot) => {
    if (snapshot.terminalStatus || !allowed.includes(snapshot.status)) {
      throw new Error(
        `Cannot transition ${snapshot.terminalStatus ?? snapshot.status} run to ${status}`,
      );
    }
    const timestamp = ctx.now();
    const fencedItems = status === 'paused' || status === 'canceled'
      ? snapshot.workItems.map((item) => ops.fenceActiveAttempt(
        item,
        status === 'paused' ? 'RUN_PAUSED' : 'RUN_CANCELED',
        timestamp,
      ))
      : snapshot.workItems;
    return {
      ...snapshot,
      workItems: fencedItems,
      status,
      terminalStatus: status === 'canceled' ? 'canceled' : snapshot.terminalStatus,
      revision: snapshot.revision + 1,
      updatedAt: timestamp,
    };
  });
}
