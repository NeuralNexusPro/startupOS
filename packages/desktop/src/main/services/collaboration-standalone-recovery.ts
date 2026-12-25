import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SafeStorage } from 'electron';
import {
  getAgentCollaborationRunDirectory, readAgentCollaborationRunBinding, readBoardRequestIndex,
} from '@originos/core/lib/features/agent-collaboration';
import type {
  CollaborationExecutionStore, StandaloneBoardHost, StandaloneBoardHostOptions, StandaloneBoardRecoveryRequest,
  StandaloneItemCapacity, StandaloneItemCompletionProof, StandaloneItemRecoveryTicket, StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';

export type DesktopProofStorage = Pick<SafeStorage,
  'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend' | 'encryptStringAsync' | 'decryptStringAsync'>;
export type DesktopRun = Pick<StandaloneBoardRecoveryRequest, 'definitionId' | 'runId'>;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function canProtectCompletions(storage: DesktopProofStorage): Promise<boolean> {
  try {
    return typeof storage.encryptStringAsync === 'function' && typeof storage.decryptStringAsync === 'function'
      && await storage.isAsyncEncryptionAvailable() === true && (process.platform !== 'linux'
        || !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()));
  } catch { return false; }
}

/** Only the main process can seal a captured proof. The data root itself is accessible to file IPC. */
export async function openCompletionJournal(root: string, storage: DesktopProofStorage) {
  if (!await canProtectCompletions(storage)) {
    throw new Error('桌面批量回执安全存储不可用');
  }
  const folder = path.join(root, '.collaboration-completions');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw new Error('桌面批量回执目录无效');

  function key({ attempt, ownerId }: Pick<StandaloneItemRecoveryTicket, 'attempt' | 'ownerId'>) {
    return createHash('sha256').update(JSON.stringify([
      'desktop-item-completion-v1', path.resolve(root), attempt.userId, attempt.definitionId, attempt.runId,
      attempt.workItemId, attempt.itemId, attempt.attemptId, attempt.claimOperationId, ownerId,
    ])).digest('hex');
  }

  return {
    async record(proof: StandaloneItemCompletionProof) {
      if (!await canProtectCompletions(storage)) throw new Error('桌面批量回执安全存储不可用');
      const id = key(proof);
      const sealed = await storage.encryptStringAsync(JSON.stringify({ id, proof }));
      const file = path.join(folder, id);
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, sealed, { flag: 'wx', mode: 0o600, flush: true });
        await link(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
    async lookup(ticket: StandaloneItemRecoveryTicket) {
      const id = key(ticket);
      const file = path.join(folder, id);
      try {
        if (!(await lstat(file)).isFile()) throw new Error('桌面批量回执文件无效');
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      const { result } = await storage.decryptStringAsync(await readFile(file));
      const saved = JSON.parse(result) as { id: string; proof: StandaloneItemCompletionProof };
      if (saved.id !== id || saved.proof.state !== 'completed') throw new Error('桌面批量回执归属无效');
      // Core compares the entire original ticket, Worker history, evidence and actual files under fresh grants.
      return saved.proof;
    },
  };
}

/** The index is a locator only. Neither directory contents nor a request reservation confer authority. */
async function* boardRuns(root: string, signal: AbortSignal) {
  const folder = path.join(root, 'agent-collaborations', '.board-requests');
  let files;
  try { files = await readdir(folder, { withFileTypes: true }); }
  catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const file of files) {
    signal.throwIfAborted();
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const index = await readBoardRequestIndex(file.name.slice(0, -5), root);
    if (!index) continue;
    const { definitionId, runId } = index;
    const binding = await readAgentCollaborationRunBinding(definitionId, runId, root);
    if (binding && !binding.plan.levels.flat().some(step => step.execution?.mode === 'forEach')) continue;
    // An interrupted reservation alone has no charges. An orphan ledger cannot be ignored safely.
    const ledger = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json');
    try {
      if (!(await lstat(ledger)).isFile()) throw new Error('桌面批量账本无效');
    } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    if (!binding?.boardRequest) throw new Error('桌面批量账本缺少看板绑定');
    yield { definitionId, runId };
  }
}

interface RecoveryOptions {
  readonly reader: Pick<CollaborationExecutionStore, 'inspectStandaloneRun'>;
  readonly userId: string;
  readonly inspections: Map<string, { failed: boolean }>;
  readonly capacity: StandaloneItemCapacity;
  readonly authorize: (target: DesktopRun) => boolean;
  readonly matches: (ledger: StandaloneRunLedger) => Promise<boolean>;
  readonly signal: AbortSignal;
  readonly clock?: () => Date;
  readonly onError: StandaloneBoardHostOptions['onError'];
}

/** No wake-ups (including on another run) until the entire pool has been charged for prior attempts. */
export async function recoverDesktopBatches(
  root: string, host: StandaloneBoardHost, options: RecoveryOptions,
) {
  const { authorize, capacity, signal, inspections, clock = () => new Date(), onError } = options;
  async function sweep(target: DesktopRun, prior?: Set<string>) {
    const started = clock().getTime();
    const inspection = { failed: false };
    inspections.set(target.runId, inspection);
    const ledger = await host.recover({ ...target, operationId: 'startup-' + randomUUID() })
      .finally(() => inspections.delete(target.runId));
    if (inspection.failed || ledger.stopRequestedAt || ledger.status === 'completed') return;
    // Core deliberately skips unexpired generations. Revisit only their leases, including renewals
    // by a still-live owner. The timer grants no execution rights and never releases capacity.
    const waiting = new Set<string>();
    let deadline = Infinity;
    for (const parent of ledger.workItems) {
      for (const row of parent.batch?.items ?? []) {
        const attempt = row.workerAttempts?.at(-1);
        if (row.status !== 'running' || !attempt || (prior && !prior.has(attempt.claimOperationId))) continue;
        const expiry = Date.parse(attempt.leaseExpiresAt);
        if (expiry <= started) continue;
        deadline = Math.min(deadline, expiry);
        waiting.add(attempt.claimOperationId);
      }
    }
    return { target, waiting, deadline };
  }

  type Pending = NonNullable<Awaited<ReturnType<typeof sweep>>>;
  async function resume(run: Pending) {
    if (!authorize(run.target)) return;
    await host.advance(run.target);
    if (!run.waiting.size || signal.aborted) return;
    void delay(Math.max(1, run.deadline - clock().getTime()), undefined, { signal, ref: false }).then(async () => {
      if (!authorize(run.target)) return;
      const next = await sweep(run.target, run.waiting);
      if (next) await resume(next);
    }).catch(async error => {
      if (!signal.aborted) {
        try { await onError(run.target, error); } catch { /* Keep the existing reservation. */ }
      }
    });
  }

  const recovered: Pending[] = [];
  for await (const target of boardRuns(root, signal)) {
    // Verify the frozen plan, operations and evidence before comparing tool identities. The execution
    // store intentionally rejects other dispatchers, including valid historical ones.
    const ledger = await options.reader.inspectStandaloneRun(target.definitionId, target.runId);
    if (ledger.operations.some(op => op.batchOwner && op.batchOwner.userId !== options.userId
      || op.kind === 'batch-stop' && op.stopUserId !== options.userId)) {
      throw new Error('桌面批量账本不属于当前用户');
    }
    if (!authorize(target) || !await options.matches(ledger) || !authorize(target)) {
      signal.throwIfAborted();
      // Revoked execution rights cannot free a shared slot. Only read the same user's verified
      // ledger here, without consulting Worker sessions, requesting stops or modifying the run.
      capacity.reconcile(path.resolve(root), ledger, true);
      continue;
    }
    const run = await sweep(target);
    if (run) recovered.push(run);
  }
  for (const run of recovered) await resume(run);
}
