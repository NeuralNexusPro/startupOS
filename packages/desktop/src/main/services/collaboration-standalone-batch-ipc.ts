import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  BoardRequestConflictError, getPublishedAgentCollaborationExecutionPlan, normalizeBoardRequest,
  readAgentCollaborationRunBinding, readBoardRequestIndex,
} from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import type {
  StandaloneBoardHost, StandaloneBoardHostOptions, StandaloneItemCapacity, StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS, type StandaloneBatchCommand, type StandaloneBatchResult } from '../ipc-protocol';
import {
  openCompletionJournal, recoverDesktopBatches, type DesktopProofStorage, type DesktopRun,
} from './collaboration-standalone-recovery';

const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
const identifier = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/).refine(value => !value.includes('..'));
const revision = z.number().int().safe().nonnegative();
const targetSchema = z.object({ definitionId: identifier, runId: identifier }).strict();
const commandSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('launch'), definitionId: identifier, version: z.number(), requestId: z.string(), message: z.string(),
  }).strict(),
  targetSchema.extend({ action: z.literal('advance') }),
  targetSchema.extend({
    action: z.literal('retrySummary'), workItemId: operation, operationId: operation,
    expectedRunRevision: revision, expectedWorkItemRevision: revision,
  }),
  targetSchema.extend({ action: z.literal('cancel'), operationId: operation, expectedRunRevision: revision }),
  targetSchema.extend({
    action: z.literal('reconcile'), operationId: operation, expectedItemRevision: revision,
    workItemId: operation, itemId: z.string().regex(/^item-[0-9a-f]{64}$/), attemptId: operation,
  }),
]);

function parseCommand(value: unknown): StandaloneBatchCommand {
  const command = commandSchema.parse(value);
  return command.action === 'launch' ? { action: 'launch', ...normalizeBoardRequest(command) } : command;
}

function contractPort(root: string): SolutionExecutionContractPort {
  const contracts = new SolutionExecutionContractStore(root);
  return { load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract) };
}

async function readOnlyStore(root: string) {
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  return new CollaborationExecutionStore(contractPort(root), root);
}

export type DesktopBatchOptions = StandaloneBoardHostOptions & {
  readonly root: string;
  readonly capacity: StandaloneItemCapacity;
  /** Execution grant within the local user’s data root. Occupancy accounting remains read-only on denial. */
  readonly authorizeRun: (target: DesktopRun) => boolean;
};

interface Registration {
  readonly host: StandaloneBoardHost;
  readonly lifetime: AbortController;
  readonly current: () => boolean;
  readonly authorized: (target: DesktopRun) => boolean;
  ready: boolean;
}

/** One trusted grant for the local single-user desktop. No renderer or window owns its lifetime. */
export class StandaloneBatchIpc {
  private registration?: Registration;
  private disposed = false;

  constructor(
    private readonly isTaskBoardSender: (event: IpcMainInvokeEvent) => boolean,
    private readonly storage?: DesktopProofStorage,
  ) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => this.dispatch(event, args));
  }

  /** Main-process composition only. Reuse the resource pool across grants while prior attempts may still be live. */
  async install(options: DesktopBatchOptions) {
    const { StandaloneBoardHost, StandaloneItemCapacity } = await import('@originos/core/modules/collaboration-runtime/facade');
    const { root, capacity, dependencies } = options;
    const { standaloneBatchHost: batch, standaloneItemHost: item } = dependencies;
    const batchTool = batch.toolName;
    const itemTool = item.toolName;
    const current = () => root === getDataRoot() && batch.userId === 'default' && item.userId === 'default'
      && batch.toolName === batchTool && item.toolName === itemTool && options.capabilities?.supportsForEach === true;
    if (!this.storage || this.disposed || this.active() || !current() || !(capacity instanceof StandaloneItemCapacity)
      || typeof options.authorizeRun !== 'function' || !itemTool?.trim() || typeof batch.authorize !== 'function'
      || typeof item.authorize !== 'function' || typeof item.isIsolatedTool !== 'function' || typeof options.onError !== 'function') {
      throw new Error('无法登记桌面批量执行宿主');
    }
    const journal = await openCompletionJournal(root, this.storage);
    if (this.disposed || this.active() || !current()) throw new Error('桌面批量执行宿主已变更');
    const lifetime = new AbortController();
    const authorize = batch.authorize.bind(batch);
    const allowed = ({ definitionId, runId }: DesktopRun) => current() && options.authorizeRun({ definitionId, runId }) === true;
    const stop = options.requestItemStop;
    const inspect = dependencies.inspectStandaloneItemRecovery;
    // Core reports failed inspections without dropping their charges or interrupting sibling stops.
    const inspections = new Map<string, { failed: boolean }>();
    const host = new StandaloneBoardHost(contractPort(root), {
      ...options,
      onError(target, error) {
        const inspection = inspections.get(target.runId);
        if (inspection) inspection.failed = true;
        return options.onError(target, error);
      },
      async recordItemCompletion(proof) {
        if (!allowed(proof.attempt)) throw new Error('桌面批量回执授权已失效');
        await journal.record(proof);
        await options.recordItemCompletion?.(proof);
      },
      // Without an external stop port Core verifies and aborts the original local Agent, if still present.
      requestItemStop: stop && (async ticket => {
        if (!lifetime.signal.aborted && ticket.stopRequestedAt && allowed(ticket.attempt)) await stop(ticket);
      }),
      dependencies: {
        ...dependencies,
        async inspectStandaloneItemRecovery(ticket) {
          const { attempt, ownerId } = ticket;
          if (!allowed(attempt)) throw new Error('桌面批量核对授权已失效');
          lifetime.signal.throwIfAborted();
          const saved = await journal.lookup(ticket);
          lifetime.signal.throwIfAborted();
          const report = saved ?? await inspect?.(ticket) ?? { state: 'unknown' as const, attempt, ownerId };
          lifetime.signal.throwIfAborted();
          if (!allowed(attempt)) throw new Error('桌面批量核对授权已失效');
          return report;
        },
        standaloneItemHost: {
          userId: item.userId, toolName: itemTool,
          isIsolatedTool: execute => current() && item.isIsolatedTool(execute),
          authorize: async (scope, purpose, signal) => {
            const grant = allowed(scope) ? await item.authorize(scope, purpose, signal) : null;
            return allowed(scope) ? grant : null;
          },
        },
        // Core also checks this grant under the claim lock, including autonomous refills without an IPC call.
        standaloneBatchHost: {
          userId: batch.userId, toolName: batchTool,
          authorize: async (scope, signal) => {
            if (!current() || !scope.runId.startsWith('run-board-')) return null;
            const index = await readBoardRequestIndex(scope.runId.slice('run-board-'.length), root);
            if (!index || index.runId !== scope.runId || !allowed(index)) return null;
            const grant = await authorize(scope, signal);
            return allowed(index) ? grant : null;
          },
        },
      },
    });
    const registration: Registration = { host, lifetime, current, authorized: allowed, ready: false };
    this.registration = registration;
    try {
      await recoverDesktopBatches(root, host, {
        authorize: target => this.active() === registration && allowed(target),
        inspections, capacity, signal: lifetime.signal, clock: dependencies.clock, onError: options.onError,
      });
      if (this.active() !== registration) throw new Error('桌面批量恢复已中止');
      registration.ready = true;
    } catch (error) {
      if (this.registration === registration) this.release();
      throw error;
    }
    return {
      setLimit: (total: number) => {
        if (this.active() === registration) capacity.setLimit(total);
      },
      close: () => {
        if (this.registration?.host === host) this.release();
      },
      drain: () => host.drain(),
    };
  }

  private active(): Registration | undefined {
    if (this.registration && !this.registration.current()) this.release();
    return this.registration;
  }

  private release(): void {
    const registration = this.registration;
    this.registration = undefined;
    registration?.lifetime.abort();
    registration?.host.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release();
    ipcMain.removeHandler(channel);
  }

  private async dispatch(event: IpcMainInvokeEvent, args: unknown[]): Promise<StandaloneBatchResult> {
    const forbidden = { status: 'rejected', code: 403 } as const;
    const uncertain = { status: 'uncertain' } as const;
    let failure: StandaloneBatchResult = forbidden;
    try {
      const frame = event.senderFrame;
      const trusted = () => frame && event.senderFrame === frame && this.isTaskBoardSender(event);
      if (!trusted()) return forbidden;
      if (this.disposed) return { status: 'rejected', code: 503 };
      failure = { status: 'rejected', code: 400 };
      if (args.length !== 1) return failure;
      const command = parseCommand(args[0]);
      const root = getDataRoot();
      const registration = this.active();
      const host = registration?.ready ? registration.host : undefined;
      const valid = () => !this.disposed && this.active() === registration && root === getDataRoot() && trusted();
      const { definitionId } = command;
      const runId = command.action === 'launch' ? 'run-board-' + command.requestId : command.runId;
      const target = { definitionId, runId };
      const control = command.action === 'cancel' || command.action === 'reconcile';
      if (control && !host) return { status: 'rejected', code: 503 };
      if (control && !registration?.authorized(target)) return forbidden;
      let batch: boolean;
      let reserved = false;
      if (command.action === 'launch') {
        // Replay must follow the original frozen binding, even if the Agent catalog has since changed.
        failure = uncertain;
        const index = await readBoardRequestIndex(command.requestId, root);
        if (index && (index.definitionId !== definitionId || index.version !== command.version)) {
          throw new BoardRequestConflictError();
        }
        reserved = !!index;
        const binding = index && await readAgentCollaborationRunBinding(definitionId, index.runId, root);
        if (binding && binding.boardRequest?.message !== command.message) throw new BoardRequestConflictError();
        if (!reserved) failure = { status: 'rejected', code: 400 };
        const plan = binding?.plan ?? await getPublishedAgentCollaborationExecutionPlan(definitionId, command.version, root);
        batch = plan.levels.some(level => level.some(step => step.execution?.mode === 'forEach'));
      } else {
        failure = { status: 'rejected', code: 409 };
        const store = host?.store ?? await readOnlyStore(root);
        const { binding, ledger } = await store.inspectStandaloneRunWithBinding(definitionId, command.runId);
        batch = ledger.workItems.some(item => item.execution?.mode === 'forEach');
        if (!batch && command.action === 'retrySummary') {
          // The retry button also serves ordinary runs prepared outside the board.
          const item = ledger.workItems.find(entry => entry.id === command.workItemId);
          if (!item || ledger.stopRequestedAt || ledger.revision !== command.expectedRunRevision
            || item.revision !== command.expectedWorkItemRevision
            || ledger.operations.some(op => op.operationId === command.operationId)) return failure;
        } else if (!binding.boardRequest) return forbidden;
        // A summary retry needs a prior handoff. Core checks both original revisions
        // against the claim on replay, even after completion.
        if (batch && command.action === 'retrySummary' && !ledger.operations.some(op =>
          op.kind === 'claim' && op.workItemId === command.workItemId && op.handoffHash)) return failure;
        if (command.action === 'reconcile') {
          const row = ledger.workItems.find(item => item.id === command.workItemId)?.batch?.items
            .find(item => item.itemId === command.itemId);
          if (!row?.workerAttempts?.some(entry => entry.attemptId === command.attemptId)) return failure;
        }
      }
      if (!valid()) return reserved ? uncertain : forbidden;
      if (!batch) return control ? forbidden : { status: 'ordinary' };
      if (!host) return reserved ? uncertain : { status: 'rejected', code: 503 };

      if (!registration?.authorized(target)) return forbidden;

      // After crossing the command boundary, a failed response cannot establish non-acceptance.
      failure = uncertain;
      let ledger: StandaloneRunLedger;
      if (command.action === 'launch') ledger = (await host.launch(command)).ledger;
      else if (command.action === 'advance') ledger = await host.advance(command);
      else {
        try {
          if (command.action === 'cancel') {
            const { action: _, ...request } = command;
            ledger = await host.cancel(request);
          } else if (command.action === 'retrySummary') {
            const { action: _, ...request } = command;
            ledger = await host.retrySummary(request);
            // A concurrent stop can return a valid ledger without ever claiming this retry.
            const claim = ledger.operations[request.expectedRunRevision];
            if (claim?.kind !== 'claim' || claim.operationId !== request.operationId
              || claim.workItemId !== request.workItemId || !claim.handoffHash) return uncertain;
          } else {
            const { action: _, ...request } = command;
            const result = await host.reconcile(request);
            ledger = result.ledger;
            if (!result.replayed && !ledger.stopRequestedAt && result.observation.state !== 'unknown'
              && result.observation.state !== 'running' && this.active() === registration && registration.authorized(target)) {
              await host.advance(target);
            }
          }
        } catch (error) {
          const { CollaborationMutationConflictError } = await import('@originos/core/modules/collaboration-runtime/facade');
          if (error instanceof CollaborationMutationConflictError) return { status: 'rejected', code: 409 };
          throw error;
        }
      }
      if (!valid() || !registration.authorized(target)) return uncertain;
      return { status: 'accepted', definitionId: ledger.scope.definitionId, runId: ledger.runId,
        definitionVersion: ledger.definitionVersion };
    } catch (error) {
      if (error instanceof BoardRequestConflictError) return { status: 'rejected', code: 409 };
      return failure;
    }
  }
}
