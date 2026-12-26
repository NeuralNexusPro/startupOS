import path from 'node:path';

import type {
  BoardAgents, BoardLaunchRequest, CollaborationExecutionCapabilities,
} from '../../../lib/features/agent-collaboration';
import type { SolutionExecutionContractPort } from '../../../lib/features/solution';
import { getDataRoot } from '../../../lib/paths';
import { CollaborationExecutionStore, type CollaborationExecutionDependencies } from './contract-execution';
import type { StandaloneBatchHost } from './standalone-batch-manifest';
import {
  advanceStandaloneBoardRun, inspectBoardBatch, launchStandaloneBoardRun, notifyStandaloneItemIssues, reconcileStandaloneBoardItem,
  recoveryCommands, recoveryTarget, retryStandaloneTask, type StandaloneTaskRetryRequest,
  type StandaloneBoardReconciliationRequest, type StandaloneBoardRecoveryRequest,
} from './standalone-board';
import {
  fenceDispatches, inspectExecution, stopBoardWorkers, type StandaloneItemSupervision,
} from './standalone-execution-supervision';
import type { StandaloneItemClaim, StandaloneItemLocator } from './standalone-item-receipt';
import { cancellationRequest, type StandaloneBatchCancellationRequest } from './standalone-item-recovery';
import type { StandaloneItemResumeReceipt, StandaloneItemResumeRequest } from './standalone-item-resumption';
import type { StandaloneWorkerSessionAccess } from './standalone-worker-session';
import { ItemQuestions, type StandaloneItemAnswer } from './standalone-item-questions';
import { releaseItemSessions } from './standalone-item-session';
import type { StandaloneItemHost } from './standalone-item-tool';
import { assertSessionReader, isSessionHost, type StandaloneItemExecutionHost } from './standalone-item-session-result';
import {
  startStandaloneItems, type StandaloneItemExecution, type StandaloneItemExecutionPorts, type StandaloneRunExecutionPorts,
} from './standalone-run-executor';
import type { StandaloneRunLedger, StandaloneWorkItemState } from './standalone-work-item-plan';

/** Share one pool across all local schedulers using the same constrained resource. */
export class StandaloneItemCapacity {
  private limit = 0;
  private used = 0;
  private readonly occupied = new Set<string>();
  private readonly waiting = new Set<() => void>();

  constructor(limit: number) { this.setLimit(limit); }

  get available(): number { return Math.max(0, this.limit - this.used); }

  /** Resource notifications report the new total, including occupied slots. Shrinking never evicts a Worker. */
  setLimit(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('逐项宿主容量无效');
    this.limit = limit;
    this.notify();
  }

  /** Checking, reserving and registering a one-shot waiter are one synchronous operation. */
  reserve(wanted: number, wake: () => void): number {
    if (!Number.isSafeInteger(wanted) || wanted <= 0) throw new RangeError('逐项预留名额无效');
    const count = Math.min(wanted, this.available);
    this.used += count;
    if (count < wanted) this.waiting.add(wake);
    return count;
  }

  cancel(wake: () => void): void { this.waiting.delete(wake); }

  release(count: number): void {
    if (!Number.isSafeInteger(count) || count <= 0 || count > this.used) throw new RangeError('逐项归还名额无效');
    this.used -= count;
    this.notify();
  }

  /** Convert a temporary reservation to a durable generation, even if close() raced the claim. */
  bind(root: string, claims: readonly StandaloneItemClaim[]): void {
    for (const claim of claims) {
      const key = JSON.stringify([root, claim.definitionId, claim.runId, claim.claimOperationId]);
      if (this.occupied.has(key)) this.release(1);
      else this.occupied.add(key);
    }
  }

  /** Release each charged generation at most once, including lost write replies and replay after restart. */
  reconcile(root: string, ledger: StandaloneRunLedger, restore = false): void {
    let released = 0;
    for (const parent of ledger.workItems) {
      for (const row of parent.batch?.items ?? []) {
        for (const entry of row.workerAttempts ?? []) {
          const key = JSON.stringify([root, ledger.scope.definitionId, ledger.runId, entry.claimOperationId]);
          if (entry === row.workerAttempts?.at(-1) && (row.status === 'running' || row.status === 'unknown')) {
            // Only an explicit startup sweep restores prior charges to a newly created pool.
            if (restore && !this.occupied.has(key)) {
              this.occupied.add(key);
              this.used++;
            }
          } else if (this.occupied.delete(key)) released++;
        }
      }
    }
    if (released) this.release(released);
  }

  private notify(): void {
    if (!this.available) return;
    const listeners = [...this.waiting];
    this.waiting.clear();
    for (const wake of listeners) wake();
  }
}

interface Target {
  readonly definitionId: string;
  readonly runId: string;
}

export type StandaloneBoardCancellationRequest = Readonly<Required<StandaloneBatchCancellationRequest>>;

// Keep legacy registries strongly typed until they explicitly enroll the session capability.
export interface StandaloneBoardHostOptions<T extends StandaloneItemExecutionHost = StandaloneItemHost>
  extends StandaloneItemSupervision {
  readonly root?: string;
  readonly dependencies: CollaborationExecutionDependencies & {
    readonly standaloneBatchHost: StandaloneBatchHost;
    readonly standaloneItemHost: T;
  };
  /** Supplied only by the long-lived service. Omitted capabilities keep batch commands disabled. */
  readonly capabilities?: CollaborationExecutionCapabilities;
  readonly capacity?: StandaloneItemCapacity;
  readonly ports?: StandaloneRunExecutionPorts;
  readonly inspectIssue?: StandaloneItemExecutionPorts['inspectIssue'];
  /** Observation only. The host owns lease supervision independently of this hook. */
  readonly onItemStarted?: (execution: StandaloneItemExecution, shutdown: AbortSignal) => void | Promise<void>;
  readonly onError: (target: Target, error: unknown) => void | Promise<void>;
}

interface Run {
  readonly key: string;
  readonly target: Target;
  readonly wake: () => void;
  checking: boolean;
  again: boolean;
  waiting: boolean;
  active: number;
}

/** A reservation hint only. The store rechecks the plan, both revisions and actual occupancy under lock. */
function demand(parent: StandaloneWorkItemState): number {
  if (parent.execution?.mode !== 'forEach' || parent.status !== 'running' || !parent.batch) return 0;
  let remaining = parent.execution.maxConcurrency;
  let pending = 0;
  for (const row of parent.batch.items) {
    if (row.status === 'running' || row.status === 'unknown') remaining--;
    if (row.status === 'pending') pending++;
  }
  return Math.min(pending, Math.max(0, remaining));
}

/** One service-owned instance per data root and trust boundary. Never construct it in a read handler. */
export class StandaloneBoardHost {
  readonly store: CollaborationExecutionStore;
  private readonly root: string;
  private readonly capabilities: CollaborationExecutionCapabilities;
  private readonly runs = new Map<string, Run>();
  private readonly shutdown = new AbortController();
  private readonly questions = new ItemQuestions();
  private readonly assertDispatchReady?: () => void;
  private readonly sweeps = new Map<string, Promise<void>>();
  private readonly tasks = new Set<Promise<unknown>>();

  constructor(
    contracts: SolutionExecutionContractPort, private readonly options: StandaloneBoardHostOptions<StandaloneItemExecutionHost>,
  ) {
    this.root = path.resolve(options.root ?? getDataRoot());
    this.capabilities = {
      supportsForEach: options.capabilities?.supportsForEach === true,
      permitsBatch: options.capabilities?.permitsBatch,
    };
    const { standaloneBatchHost, standaloneItemHost, ...ordinary } = options.dependencies;
    if (!standaloneBatchHost || !standaloneItemHost) {
      throw new Error('逐项后台执行宿主不可用');
    }
    if (this.capabilities.supportsForEach && isSessionHost(standaloneItemHost)) {
      const { capacity, recordItemCompletion } = options;
      const inspect = options.dependencies.inspectStandaloneItemRecovery;
      const reader = standaloneItemHost.readSessionResult;
      this.assertDispatchReady = () => {
        if (!(capacity instanceof StandaloneItemCapacity) || typeof recordItemCompletion !== 'function'
          || typeof inspect !== 'function' || this.root !== path.resolve(getDataRoot())
          || options.capacity !== capacity || options.recordItemCompletion !== recordItemCompletion
          || options.dependencies.inspectStandaloneItemRecovery !== inspect
          || options.dependencies.standaloneItemHost !== standaloneItemHost || standaloneItemHost.readSessionResult !== reader) {
          throw new Error('逐项会话缺少容量、回执或恢复能力');
        }
        assertSessionReader(standaloneItemHost);
      };
      this.assertDispatchReady();
    }
    // The store's execution guard also protects direct calls outside launch/advance.
    this.store = new CollaborationExecutionStore(contracts, this.root,
      this.capabilities.supportsForEach ? {
        ...options.dependencies,
        inspectStandaloneItemRecovery: ticket => inspectExecution(this.root, ticket,
          options.dependencies.inspectStandaloneItemRecovery, options.requestItemStop),
      } : ordinary, this.shutdown.signal);
  }

  private ensureOpen(): void {
    if (this.shutdown.signal.aborted) throw new Error('逐项后台执行宿主已关闭');
  }

  /** The launch lock and ledger write have completed before the first wake, including on replay. */
  async launch(request: BoardLaunchRequest, agents?: BoardAgents) {
    this.ensureOpen();
    this.assertDispatchReady?.();
    const accepted = await launchStandaloneBoardRun(this.store, request, this.root, agents, this.capabilities);
    this.register(accepted.ledger);
    return accepted;
  }

  /** Explicit advance, or after a successful decision/recovery write. Never called by GET. */
  async advance({ definitionId, runId }: Target): Promise<StandaloneRunLedger> {
    this.ensureOpen();
    const { ledger, binding } = await this.store.inspectStandaloneRunForExecution(definitionId, runId);
    if (!binding.boardRequest) throw new Error('仅看板发起的任务支持自动推进');
    if (!ledger.stopRequestedAt && ledger.workItems.some(item => item.execution?.mode === 'forEach')) this.assertDispatchReady?.();
    if (this.register(ledger)) return ledger;
    // A foreground once command also owns in-flight writes that drain must wait for.
    const work = advanceStandaloneBoardRun(this.store, { definitionId, runId }, this.root, this.options.ports);
    this.tasks.add(work);
    try { return await work; }
    finally { this.tasks.delete(work); }
  }

  /** A trusted service must authorize item operations independently of read-only history access. */
  async readItemQuestion(access: StandaloneWorkerSessionAccess, target: StandaloneItemLocator) {
    this.ensureOpen();
    return this.questions.read(access, target);
  }

  async answerItemQuestion(access: StandaloneWorkerSessionAccess, request: StandaloneItemAnswer) {
    this.ensureOpen();
    return this.questions.answer(access, request);
  }

  /** The authenticated service supplies access separately. A repeated receipt is never a dispatch grant. */
  async resumeItem(access: StandaloneWorkerSessionAccess, input: StandaloneItemResumeRequest): Promise<StandaloneItemResumeReceipt> {
    this.ensureOpen();
    this.assertDispatchReady?.();
    const work = this.store.resumeStandaloneItem(access, input);
    this.tasks.add(work);
    try {
      const { ledger, receipt, replayed } = await work;
      if (!replayed && !this.shutdown.signal.aborted) this.register(ledger);
      return receipt;
    } finally { this.tasks.delete(work); }
  }

  /** Same trusted ports as initial execution, but only the requested failed delivery may run. */
  async retryTask(input: StandaloneTaskRetryRequest): Promise<StandaloneRunLedger> {
    this.ensureOpen();
    this.assertDispatchReady?.();
    const work = retryStandaloneTask(this.store, input, this.root, this.options.ports);
    this.tasks.add(work);
    try { return await work; }
    finally { this.tasks.delete(work); }
  }

  /** Commit the fence first. Idempotent cancellation never reuses an expired Worker credential. */
  async cancel(input: StandaloneBoardCancellationRequest): Promise<StandaloneRunLedger> {
    this.ensureOpen();
    const request = cancellationRequest.parse(input) as StandaloneBoardCancellationRequest;
    await inspectBoardBatch(this.store, request);
    const ledger = await this.store.cancelStandaloneBatch(request);
    const stop = ledger.operations.find(op => op.kind === 'batch-stop');
    if (!stop) throw new Error('缺少可信停止记录');
    this.stopDispatch(ledger);
    return this.sweep(ledger, {
      definitionId: request.definitionId, runId: request.runId, operationId: stop.operationId,
    }, true);
  }

  /** Explicit, versioned command. Resolving a reservation does not itself invoke a Worker. */
  async reconcile(input: StandaloneBoardReconciliationRequest) {
    this.ensureOpen();
    const result = await reconcileStandaloneBoardItem(this.store, input);
    await releaseItemSessions(this.root, result.ledger);
    this.options.capacity?.reconcile(this.root, result.ledger);
    await notifyStandaloneItemIssues(this.root, result.ledger, this.options.dependencies.standaloneItemHost.userId);
    return result;
  }

  /** Trusted startup only. Sweep authorized runs before enabling new work, then explicitly advance as needed. */
  async recover(input: StandaloneBoardRecoveryRequest): Promise<StandaloneRunLedger> {
    this.ensureOpen();
    const request = recoveryTarget.parse(input) as StandaloneBoardRecoveryRequest;
    const ledger = await inspectBoardBatch(this.store, request);
    this.ensureOpen();
    if (ledger.stopRequestedAt) this.stopDispatch(ledger);
    const latest = await this.sweep(ledger, request, false);
    await notifyStandaloneItemIssues(this.root, latest, this.options.dependencies.standaloneItemHost.userId);
    return latest;
  }

  private stopDispatch(ledger: StandaloneRunLedger) {
    fenceDispatches(this.root, ledger);
    const run = this.runs.get(JSON.stringify([this.root, ledger.scope.definitionId, ledger.runId]));
    if (run) this.remove(run);
  }

  private async sweep(ledger: StandaloneRunLedger, request: StandaloneBoardRecoveryRequest, stopping: boolean) {
    const commands = recoveryCommands(ledger, request, this.options.dependencies.clock?.() ?? new Date(), stopping);
    if (!stopping) this.options.capacity?.reconcile(this.root, ledger, true);
    const { definitionId, runId } = request;
    // One refusing Worker cannot prevent a stop request reaching its siblings. A failed proof keeps its slot.
    const inspections = commands.map(command => {
      const existing = this.sweeps.get(command.operationId);
      if (existing) return existing;
      const work = this.store.reconcileStandaloneItem(command).then(result => {
        this.options.capacity?.reconcile(this.root, result.ledger);
      }).catch(async error => {
        try { await this.options.onError({ definitionId, runId }, error); } catch { /* Still occupied. */ }
      }).finally(() => {
        this.sweeps.delete(command.operationId);
        this.tasks.delete(work);
      });
      this.sweeps.set(command.operationId, work);
      this.tasks.add(work);
      return work;
    });
    await Promise.all([stopBoardWorkers(this.root, ledger), ...inspections]);
    const latest = await this.store.inspectStandaloneRun(definitionId, runId);
    await releaseItemSessions(this.root, latest);
    this.options.capacity?.reconcile(this.root, latest);
    return latest;
  }

  /** Stop accepting work immediately. Already dispatched items still have their independent write handlers. */
  close(): void {
    this.shutdown.abort();
    for (const run of this.runs.values()) this.remove(run);
  }

  /** Optional graceful drain for service shutdown/tests. Does not drive the queue or wait for resource changes. */
  async drain(): Promise<void> {
    while (this.tasks.size) await Promise.allSettled(this.tasks);
  }

  private register(ledger: StandaloneRunLedger): boolean {
    this.ensureOpen();
    if (!ledger.workItems.some(item => item.execution?.mode === 'forEach')) return false;
    // Explicit advance can observe an exit committed by another process after this pool lost contact.
    this.options.capacity?.reconcile(this.root, ledger);
    if (ledger.stopRequestedAt) {
      this.stopDispatch(ledger);
      return true;
    }
    const target = { definitionId: ledger.scope.definitionId, runId: ledger.runId };
    const key = JSON.stringify([this.root, target.definitionId, target.runId]);
    const existing = this.runs.get(key);
    if (existing) {
      existing.wake();
    } else if (ledger.status !== 'completed') {
      const run: Run = {
        key, target, checking: false, again: false, waiting: false, active: 0,
        wake: () => {
          if (this.runs.get(key) !== run) return;
          if (run.checking) { run.again = true; return; }
          run.checking = true;
          this.track(run, this.check(run));
        },
      };
      this.runs.set(key, run);
      run.wake();
    }
    return true;
  }

  private remove(run: Run): void {
    this.options.capacity?.cancel(run.wake);
    if (this.runs.get(run.key) === run) this.runs.delete(run.key);
  }

  private track(run: Run, work: Promise<void>): void {
    const task = work.catch(async error => {
      this.remove(run);
      if (this.shutdown.signal.aborted && error === this.shutdown.signal.reason) return;
      // Keep private error details inside the trusted service. Reporting must not cause redispatch.
      try { await this.options.onError(run.target, error); } catch { /* The run remains stopped. */ }
    }).finally(() => this.tasks.delete(task));
    this.tasks.add(task);
  }

  private async check(run: Run): Promise<void> {
    do {
      run.again = false;
      run.waiting = false;
      this.options.capacity?.cancel(run.wake);
      this.assertDispatchReady?.();
      const ledger = await advanceStandaloneBoardRun(this.store, run.target, this.root, this.options.ports);
      if (ledger.status === 'running' && ledger.stopRequestedAt === undefined) await this.fill(run, ledger);
      // No await between the last signal check and going idle.
    } while (run.again && this.runs.get(run.key) === run);
    run.checking = false;
    if (!run.waiting && !run.active) this.remove(run);
  }

  private async fill(run: Run, ledger: StandaloneRunLedger): Promise<void> {
    const { capacity, ports, inspectIssue } = this.options;
    for (const parent of ledger.workItems) {
      if (this.runs.get(run.key) !== run) return;
      const wanted = demand(parent);
      if (!wanted) continue;
      const slots = capacity?.reserve(wanted, run.wake) ?? wanted;
      run.waiting = slots < wanted;
      if (!slots) return;
      let reservation: Awaited<ReturnType<CollaborationExecutionStore['claimStandaloneItems']>>;
      try {
        reservation = await this.store.claimStandaloneItems({
          ...run.target, workItemId: parent.id, hostCapacity: slots,
          expectedRunRevision: ledger.revision, expectedWorkItemRevision: parent.revision,
        });
      } catch (error) {
        capacity?.cancel(run.wake);
        capacity?.release(slots);
        throw error;
      }
      const count = reservation.claims.length;
      capacity?.bind(this.root, reservation.claims);
      // Returning a lost reservation is not itself a reason to retry the same snapshot.
      if (count < slots) {
        run.waiting = false;
        capacity?.cancel(run.wake);
        capacity?.release(slots - count);
      }
      // A close racing the lock must not launch newly granted rows. Leave their claims for reconciliation.
      if (this.runs.get(run.key) !== run) {
        if (count && capacity) {
          const { definitionId, runId } = run.target;
          capacity.reconcile(this.root, await this.store.inspectStandaloneRun(definitionId, runId));
        }
        return;
      }
      if (!count) {
        if (reservation.ledger.revision !== ledger.revision) run.again = true;
        return;
      }
      ledger = reservation.ledger;
      const executions = startStandaloneItems(this.store, reservation, this.root, {
        resolveIdentity: ports?.resolveIdentity, inspectIssue, questions: this.questions,
        clock: this.options.dependencies.clock, recordItemCompletion: this.options.recordItemCompletion,
        onLeaseError: error => {
          if (this.runs.get(run.key) === run) this.track(run, Promise.reject(error));
        },
      });
      for (const execution of executions) {
        run.active++;
        this.track(run, this.observe(run, execution));
      }
      for (const execution of executions) {
        if (this.shutdown.signal.aborted) return;
        const supervision = this.options.onItemStarted?.(execution, this.shutdown.signal);
        if (supervision) this.track(run, supervision);
      }
      if (run.waiting) return;
    }
  }

  private async observe(run: Run, { claim, completion }: StandaloneItemExecution): Promise<void> {
    let ledger: StandaloneRunLedger;
    try { ledger = await completion; }
    catch (error) {
      // An in-flight write can lose its reply, or lose the race with a committed stop.
      const latest = await this.store.inspectStandaloneRun(claim.definitionId, claim.runId);
      await releaseItemSessions(this.root, latest);
      this.options.capacity?.reconcile(this.root, latest);
      if (!latest.stopRequestedAt) throw error;
      this.stopDispatch(latest);
      return;
    }
    const row = ledger.workItems.find(item => item.id === claim.workItemId)?.batch?.items
      .find(item => item.itemId === claim.itemId);
    const attempt = row?.workerAttempts?.at(-1);
    if (attempt?.attemptId !== claim.attemptId || attempt.claimOperationId !== claim.claimOperationId) {
      throw new Error('逐项落账与当前认领不一致');
    }
    // Unknown, a rejected write or an expired claim is never evidence of exit.
    if (attempt.submission || attempt.issue?.stopped) {
      await releaseItemSessions(this.root, ledger);
      // This run wakes below regardless. Only notify other capacity waiters here.
      this.options.capacity?.cancel(run.wake);
      this.options.capacity?.reconcile(this.root, ledger);
    }
    run.active--;
    run.wake();
    if (attempt.issue) {
      await notifyStandaloneItemIssues(this.root, ledger, this.options.dependencies.standaloneItemHost.userId, claim);
    }
  }
}
