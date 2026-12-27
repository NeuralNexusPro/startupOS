import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  AgentCollaborationValidationError, BoardRequestConflictError, boardAttachmentsSchema, boardRequestDigest,
  getPublishedAgentCollaboration,
  getPublishedAgentCollaborationExecutionPlan,
  listLaunchableAgentCollaborations, normalizeBoardRequest, publishAgentCollaboration,
  readAgentCollaborationRunBinding, readBoardRequestIndex, type CollaborationExecutionCapabilities,
} from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import type {
  StandaloneBoardHost, StandaloneBoardHostOptions, StandaloneDeliverablesQuery, StandaloneItemCapacity, StandaloneRunLedger,
  StandaloneItemAccess, StandaloneItemExecutionHost, StandaloneItemSessionReader,
} from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS, type StandaloneBatchCommand, type StandaloneBatchResult } from '../ipc-protocol';
import {
  canProtectCompletions, openCompletionJournal, recoverDesktopBatches, type DesktopProofStorage, type DesktopRun,
} from './collaboration-standalone-recovery';

const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
const desktopUser = 'default';
const invalid = { status: 'rejected', code: 400 } as const;
const forbidden = { status: 'rejected', code: 403 } as const;
const uncertain = { status: 'uncertain' } as const;
const identifier = z.string().regex(collaborationIdPattern);
const operation = z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._@:-]*$/).refine(value => !value.includes('..'));
const revision = z.number().int().safe().nonnegative();
const targetSchema = z.object({ definitionId: identifier, runId: identifier }).strict();
const definitionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('capabilities') }).strict(),
  z.object({ action: z.literal('launchable') }).strict(),
  z.object({ action: z.literal('publish'), id: identifier }).strict(),
]);
const commandSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('launch'), definitionId: identifier, version: z.number(), requestId: z.string(), message: z.string(),
    attachments: boardAttachmentsSchema.optional(),
  }).strict(),
  targetSchema.extend({ action: z.literal('advance') }),
  targetSchema.extend({
    action: z.literal('decide'), workItemId: operation, operationId: identifier,
    decision: z.enum(['approve', 'reject', 'revise']), note: z.string().optional(),
    expectedRunRevision: revision, expectedWorkItemRevision: revision,
  }),
  targetSchema.extend({
    action: z.literal('retryTask'), workItemId: operation, operationId: operation,
    expectedRunRevision: revision, expectedWorkItemRevision: revision,
  }),
  targetSchema.extend({ action: z.literal('cancel'), operationId: operation, expectedRunRevision: revision }),
  targetSchema.extend({
    action: z.literal('reconcile'), operationId: operation, expectedItemRevision: revision,
    workItemId: operation, itemId: z.string().regex(/^item-[0-9a-f]{64}$/), attemptId: operation,
  }),
]);

function parseRunCommand(value: unknown) {
  const command = commandSchema.parse(value);
  return (command.action === 'launch'
    ? { action: 'launch', ...normalizeBoardRequest(command) } : command) satisfies StandaloneBatchCommand;
}

function contractPort(root: string): SolutionExecutionContractPort {
  const contracts = new SolutionExecutionContractStore(root);
  return { load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract) };
}

async function readOnlyStore(root: string) {
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  return new CollaborationExecutionStore(contractPort(root), root);
}

export type DesktopBatchOptions = StandaloneBoardHostOptions<StandaloneItemExecutionHost> & {
  readonly root: string;
  readonly capacity: StandaloneItemCapacity;
  /** Host registry identity. The isolated implementation is checked again when Pi loads the tool. */
  readonly isolatedItemTool?: unknown;
  /** Main-process identity, registered independently of the host supplied to Core. */
  readonly sessionReader?: StandaloneItemSessionReader;
  /** Check global permission before a run exists, then independently check the actual bound run. */
  readonly authorizeRun: (target: DesktopRun | { action: 'capabilities'; definitionId?: never; runId?: never }) => boolean;
};

interface Registration {
  readonly host: StandaloneBoardHost;
  readonly reader: Pick<Awaited<ReturnType<typeof readOnlyStore>>, 'inspectStandaloneRun' | 'inspectStandaloneRunWithBinding'>;
  readonly awaitingDispatcher: Set<string>;
  readonly standaloneItemAccess: StandaloneItemAccess;
  readonly batchTool: string;
  readonly sessionTool?: string;
  readonly matchesExecutor: (ledger: StandaloneRunLedger) => boolean;
  readonly matches: (ledger: StandaloneRunLedger) => Promise<boolean>;
  readonly lifetime: AbortController;
  readonly current: () => boolean;
  readonly authorized: (target: DesktopRun) => boolean;
  readonly canLaunch: () => boolean;
  readonly permitsBatch?: CollaborationExecutionCapabilities['permitsBatch'];
  readonly canProtect: () => Promise<boolean>;
  ready: boolean;
}

/** Next serves the editor and drafts. Only the main process owns the desktop execution grant. */
async function dispatchDefinition(
  command: z.infer<typeof definitionSchema>, root: string, registration: Registration | undefined, valid: () => boolean,
): Promise<StandaloneBatchResult> {
  const enabled = registration?.canLaunch() && await registration.canProtect();
  if (!valid()) return forbidden;
  const capabilities = {
    permitsBatch: registration?.permitsBatch,
    get supportsForEach() { return !!enabled && valid() && registration?.canLaunch() === true; },
  };
  if (command.action === 'capabilities') return { status: 'capabilities', supportsForEach: capabilities.supportsForEach };
  if (command.action === 'launchable') {
    const data = await listLaunchableAgentCollaborations(root, undefined, capabilities);
    return valid() && (!enabled || capabilities.supportsForEach) ? { status: 'launchable', data } : forbidden;
  }
  try {
    const data = await publishAgentCollaboration(command.id, root, undefined, capabilities);
    return valid() ? { status: 'published', data } : uncertain;
  } catch (error) {
    if (valid() && error instanceof AgentCollaborationValidationError) return { status: 'invalid', issues: error.issues };
    return uncertain;
  }
}

// The live question port is an execution capability. History alone can never resume a session.
async function dispatchQuestion(
  command: { action: unknown }, registration: Registration | undefined, valid: () => boolean,
): Promise<StandaloneBatchResult> {
  const unavailable = { status: 'unavailable' } as const;
  const { isStandaloneItemQuestionQuery, isStandaloneItemAnswer } =
    await import('@originos/core/modules/collaboration-runtime/facade');
  const { action, ...input } = command;
  const query = action === 'itemQuestion' && isStandaloneItemQuestionQuery(input) ? input : undefined;
  const answer = action === 'answerItemQuestion' && isStandaloneItemAnswer(input) ? input : undefined;
  const target = query ?? answer;
  if (!target || !registration?.ready || !registration.sessionTool) return unavailable;
  const { host, sessionTool } = registration;
  const { definitionId, runId } = target;
  const allowed = () => valid() && registration.authorized({ definitionId, runId });
  if (!allowed() || !await registration.canProtect() || !allowed()) return unavailable;
  const { binding, ledger } = await registration.reader.inspectStandaloneRunWithBinding(definitionId, runId);
  const batch = ledger.workItems.find(item => item.id === target.workItemId)?.batch;
  const row = batch?.items.find(item => item.itemId === target.itemId);
  const attempt = row?.workerAttempts?.at(-1);
  if (!binding.boardRequest || ledger.stopRequestedAt || batch?.source.userId !== desktopUser
    || batch.source.toolName !== registration.batchTool || row?.status !== 'running'
    || !attempt?.confirmedAt || attempt.attemptId !== target.attemptId
    || attempt.executionMode !== 'agent-session-v1' || attempt.toolName !== sessionTool
    || !await registration.matches(ledger) || !allowed()) return unavailable;
  const access = { userId: desktopUser, definitionId: binding.scope.definitionId, runId: binding.runId };
  const result = answer ? await host.answerItemQuestion(access, answer) : await host.readItemQuestion(access, target);
  return allowed() ? result : unavailable;
}

/** A local board may still inspect its verified history with execution disabled. */
async function dispatchItem(
  command: { action: unknown },
  root: string, registration: Registration | undefined, valid: () => boolean,
): Promise<StandaloneBatchResult> {
  const host = registration?.ready ? registration.host : undefined;
  const {
    CollaborationMutationConflictError, StandaloneItemResumeAccessError,
    isStandaloneItemHistoryQuery, isStandaloneItemResumeRequest, readStandaloneItemHistory,
  } = await import('@originos/core/modules/collaboration-runtime/facade');
  function authorized(target: DesktopRun) {
    try { return valid() && (!registration || registration.authorized(target)); }
    catch { return false; }
  }
  if (command.action === 'itemHistory') {
    const { action: _, ...query } = command;
    if (!isStandaloneItemHistoryQuery(query)) return invalid;
    if (!authorized(query)) return forbidden;
    const binding = await readAgentCollaborationRunBinding(query.definitionId, query.runId, root);
    if (!binding?.boardRequest) return { status: 'unavailable' };
    if (!authorized(query)) return forbidden;
    const result = await readStandaloneItemHistory({
      userId: desktopUser, definitionId: binding.scope.definitionId, runId: binding.runId,
    }, query, root, registration?.matchesExecutor);
    return authorized(query) ? result : forbidden;
  }
  if (!isStandaloneItemResumeRequest(command)) return invalid;
  if (!host || !registration || !await registration.canProtect()) return { status: 'rejected', code: 503 };
  if (!authorized(command)) return forbidden;
  const conflict = { status: 'rejected', code: 409 } as const;
  // Inspect without an execution owner so a foreign batch is denied explicitly before calling the host.
  const { binding, ledger } = await registration.reader.inspectStandaloneRunWithBinding(command.definitionId, command.runId);
  if (!await registration.matches(ledger) || !authorized(command)) return forbidden;
  const batch = ledger.workItems.find(item => item.id === command.workItemId)?.batch;
  if (!binding.boardRequest || !batch || batch.source.userId !== desktopUser
    || batch.source.toolName !== registration.batchTool) return forbidden;
  const row = batch.items.find(item => item.itemId === command.itemId);
  // A replay can legitimately target an older attempt. Core checks the payload before the current revision.
  if (!row?.workerAttempts?.some(entry => entry.attemptId === command.attemptId)) return conflict;
  try {
    const receipt = await host.resumeItem({
      userId: desktopUser, definitionId: binding.scope.definitionId, runId: binding.runId,
    }, command);
    return authorized(command) ? receipt : uncertain;
  } catch (error) {
    if (error instanceof StandaloneItemResumeAccessError) return forbidden;
    if (error instanceof CollaborationMutationConflictError) return conflict;
    return uncertain;
  }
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
    const { root, capacity, dependencies, isolatedItemTool, sessionReader, ports } = options;
    const storage = this.storage;
    const { standaloneBatchHost: batch, standaloneItemHost: item } = dependencies;
    const batchTool = batch.toolName;
    const itemTool = item.toolName;
    const dispatcher = batch.executionTool;
    const authorizeBatch = batch.authorize;
    const authorizeRun = options.authorizeRun;
    const itemExecutionTool = item.executionTool;
    const mode = item.executionMode;
    const { authorize: authorizeItem, authorizeSupplement, isIsolatedTool } = item;
    const isSessionReader = mode === 'agent-session-v1' && item.isSessionReader;
    const current = () => {
      try {
        if (root !== getDataRoot() || options.root !== root || options.dependencies !== dependencies
          || dependencies.standaloneBatchHost !== batch || dependencies.standaloneItemHost !== item
          || batch.userId !== desktopUser || item.userId !== desktopUser || batch.toolName !== batchTool
          || item.toolName !== itemTool || options.capabilities?.supportsForEach !== true
          || typeof authorizeBatch !== 'function' || typeof authorizeItem !== 'function'
          || batch.authorize !== authorizeBatch || options.authorizeRun !== authorizeRun || options.capacity !== capacity
          || item.authorize !== authorizeItem || item.authorizeSupplement !== authorizeSupplement
          || batch.executionTool !== dispatcher || (dispatcher && dispatcher.name !== batchTool)
          || options.sessionReader !== sessionReader || options.isolatedItemTool !== isolatedItemTool
          || item.executionMode !== mode) return false;
        if (mode === 'agent-session-v1') {
          return isolatedItemTool === undefined && item.executionTool === undefined && item.isIsolatedTool === undefined
            && typeof sessionReader === 'function' && item.readSessionResult === sessionReader
            && item.isSessionReader === isSessionReader && item.isSessionReader(sessionReader) === true;
        }
        return mode === undefined && sessionReader === undefined && !('readSessionResult' in item)
          && !('isSessionReader' in item) && typeof isolatedItemTool === 'function'
          && itemExecutionTool === item.executionTool && (!itemExecutionTool
            || itemExecutionTool.name === itemTool && itemExecutionTool.execute === isolatedItemTool)
          && item.isIsolatedTool === isIsolatedTool && item.isIsolatedTool(isolatedItemTool) === true;
      } catch { return false; }
    };
    if (!storage || this.disposed || this.active() || !current() || !(capacity instanceof StandaloneItemCapacity)
      || (ports !== undefined && (typeof ports.worker?.execute !== 'function' || typeof ports.resolveIdentity !== 'function'))
      || typeof options.authorizeRun !== 'function' || !batchTool?.trim() || !itemTool?.trim() || typeof options.onError !== 'function') {
      throw new Error('无法登记桌面批量执行宿主');
    }
    const reader = await readOnlyStore(root);
    const journal = await openCompletionJournal(root, storage);
    // Until the first dispatcher claim, only the registration that launched this request can identify it.
    const awaitingDispatcher = new Set<string>();
    if (this.disposed || this.active() || !current()) throw new Error('桌面批量执行宿主已变更');
    const lifetime = new AbortController();
    const allowed = ({ definitionId, runId }: DesktopRun) => current() && options.authorizeRun({ definitionId, runId }) === true;
    const access: StandaloneItemAccess = {
      userId: desktopUser, toolName: itemTool,
      async authorize(scope, purpose, signal) {
        if (!allowed(scope) || scope.executionMode !== mode || scope.toolName !== itemTool || scope.userId !== desktopUser) return null;
        if (mode && (!await canProtectCompletions(storage) || !allowed(scope))) return null;
        const grant = await authorizeItem.call(item, scope, purpose, signal);
        return allowed(scope) ? grant : null;
      },
      authorizeSupplement: authorizeSupplement && (async (scope, signal) => {
        const active = () => !lifetime.signal.aborted && !signal.aborted && scope.userId === desktopUser && allowed(scope);
        if (!active()) return null;
        const grant = await authorizeSupplement.call(item, scope, AbortSignal.any([signal, lifetime.signal]));
        return active() ? grant : null;
      }),
    };
    const guardedItem: StandaloneItemExecutionHost = mode === 'agent-session-v1' ? {
      ...access, executionMode: mode, readSessionResult: item.readSessionResult,
      isSessionReader: fn => fn === sessionReader && current(),
    } : {
      ...access, executionTool: itemExecutionTool, isIsolatedTool: fn => fn === isolatedItemTool && current(),
    };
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
        standaloneItemHost: guardedItem,
        // Core also checks this grant under the claim lock, including autonomous refills without an IPC call.
        standaloneBatchHost: {
          userId: batch.userId, toolName: batchTool, executionTool: dispatcher,
          authorize: async (scope, signal) => {
            if (!current() || !scope.runId.startsWith('run-board-')) return null;
            const index = await readBoardRequestIndex(scope.runId.slice('run-board-'.length), root);
            if (!index || index.runId !== scope.runId || !await canProtectCompletions(storage) || !allowed(index)) return null;
            awaitingDispatcher.delete(scope.runId);
            const grant = await authorizeBatch.call(batch, scope, signal);
            return allowed(index) ? grant : null;
          },
        },
      },
    });
    // A new grant must not wake a historical run under a different executor, even on an explicit replay.
    const permitsBatch = options.capabilities?.permitsBatch;
    function matchesExecutor(ledger: StandaloneRunLedger) {
      let claimed = false;
      for (const { batchOwner, stopUserId } of ledger.operations) {
        if (stopUserId !== undefined && stopUserId !== desktopUser) return false;
        if (!batchOwner) continue;
        if (batchOwner.userId !== desktopUser || batchOwner.toolName !== batchTool) return false;
        claimed = true;
      }
      if (!claimed && !awaitingDispatcher.has(ledger.runId)) return false;
      for (const { batch } of ledger.workItems) {
        if (!batch) continue;
        if (batch.source.userId !== desktopUser || batch.source.toolName !== batchTool
          || batch.items.some(row => row.workerAttempts?.some(attempt =>
            attempt.executionMode !== mode || attempt.toolName !== itemTool))) return false;
      }
      return true;
    }
    async function matches(ledger: StandaloneRunLedger) {
      if (!matchesExecutor(ledger)) return false;
      if (!permitsBatch) return true;
      const definition = await getPublishedAgentCollaboration(ledger.scope.definitionId, ledger.definitionVersion, root);
      return !!definition && permitsBatch(definition);
    }
    const registration: Registration = {
      host, reader, awaitingDispatcher, batchTool, sessionTool: mode && itemTool, lifetime, current, authorized: allowed,
      ready: false, permitsBatch, matchesExecutor, matches,
      standaloneItemAccess: {
        userId: desktopUser, toolName: itemTool,
        async authorize(scope, purpose, signal) {
          if (purpose !== 'read' || scope.userId !== desktopUser || scope.toolName !== itemTool
            || lifetime.signal.aborted || signal.aborted || !allowed(scope)) return null;
          const grant = await item.authorize(scope, purpose, signal);
          return !lifetime.signal.aborted && !signal.aborted && allowed(scope) ? grant : null;
        },
      },
      canProtect: () => canProtectCompletions(storage),
      canLaunch() {
        try { return this.ready && current() && options.authorizeRun({ action: 'capabilities' }) === true; }
        catch { return false; }
      },
    };
    this.registration = registration;
    try {
      await recoverDesktopBatches(root, host, {
        reader, userId: desktopUser, authorize: target => this.active() === registration && allowed(target),
        inspections, capacity, matches, signal: lifetime.signal, clock: dependencies.clock, onError: options.onError,
      });
      if (!await registration.canProtect() || this.active() !== registration) throw new Error('桌面批量恢复已中止');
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

  /** Pin this registration without active(), which can stop a host. Expose no execution port. */
  captureDeliverableAccess() {
    const registration = this.registration;
    if (!registration?.ready) return;
    const { lifetime, authorized, standaloneItemAccess, host } = registration;
    return {
      signal: lifetime.signal, authorized, standaloneItemAccess,
      // The registered store also checks the dispatcher identity against the frozen batch owner.
      async inspectBinding(target: StandaloneDeliverablesQuery) {
        if (lifetime.signal.aborted || !authorized(target)) return null;
        const { definitionId, runId, workItemId, itemId } = target;
        const { binding } = itemId === undefined
          ? await host.store.inspectStandaloneRunWithBinding(definitionId, runId)
          : await host.store.inspectStandaloneItemWithBinding({ definitionId, runId, workItemId, itemId }, 'current');
        return !lifetime.signal.aborted && authorized(target) ? binding : null;
      },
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
    let failure: StandaloneBatchResult = forbidden;
    try {
      const frame = event.senderFrame;
      const trusted = () => !!frame && event.senderFrame === frame && this.isTaskBoardSender(event);
      if (!trusted()) return forbidden;
      if (this.disposed) return { status: 'rejected', code: 503 };
      failure = invalid;
      if (args.length !== 1) return failure;
      const [input] = args;
      const request = input && typeof input === 'object' && 'action' in input ? input : undefined;
      const root = getDataRoot();
      if (request && (request.action === 'capabilities' || request.action === 'launchable' || request.action === 'publish')) {
        const command = definitionSchema.parse(input);
        const registration = this.registration;
        const valid = () => !this.disposed && root === getDataRoot() && trusted() && registration === this.registration;
        failure = uncertain;
        return await dispatchDefinition(command, root, registration, valid);
      }
      // A read must never release a registration or fall through to an unregistered read after a grant change.
      const registered = () => request?.action === 'itemHistory' ? this.registration : this.active();
      const registration = registered();
      const valid = () => !this.disposed && registered() === registration && root === getDataRoot() && trusted();
      if (request && (request.action === 'itemQuestion' || request.action === 'answerItemQuestion')) {
        failure = { status: 'unavailable' };
        return await dispatchQuestion(request, registration, valid);
      }
      if (request && (request.action === 'itemHistory' || request.action === 'retryItem' || request.action === 'supplementItem')) {
        failure = request.action === 'itemHistory' ? { status: 'unavailable' } : { status: 'rejected', code: 409 };
        return await dispatchItem(request, root, registration, valid);
      }
      const command = parseRunCommand(input);
      const host = registration?.ready ? registration.host : undefined;
      const { definitionId } = command;
      const runId = command.action === 'launch' ? 'run-board-' + command.requestId : command.runId;
      const target = { definitionId, runId };
      const control = command.action === 'cancel' || command.action === 'reconcile';
      if (control && !host) return { status: 'rejected', code: 503 };
      if (control && !registration?.authorized(target)) return forbidden;
      let batch: boolean;
      let review: StandaloneRunLedger['workItems'][number] | undefined;
      let reserved = false;
      let replay: StandaloneRunLedger | null = null;
      if (command.action === 'launch') {
        // Replay must follow the original frozen binding, even if the Agent catalog has since changed.
        failure = uncertain;
        const index = await readBoardRequestIndex(command.requestId, root);
        if (index && (index.definitionId !== definitionId || index.version !== command.version
          || index.digest !== boardRequestDigest(command))) {
          throw new BoardRequestConflictError();
        }
        reserved = !!index;
        const binding = index && await readAgentCollaborationRunBinding(definitionId, index.runId, root);
        if (!reserved) failure = { status: 'rejected', code: 400 };
        const plan = binding?.plan ?? await getPublishedAgentCollaborationExecutionPlan(definitionId, command.version, root);
        batch = plan.levels.some(level => level.some(step => step.execution?.mode === 'forEach'));
        if (reserved && batch && host && registration) {
          if (!binding) return uncertain;
          replay = await registration.reader.inspectStandaloneRun(definitionId, runId);
          if (!await registration.matches(replay)) return uncertain;
        }
      } else {
        failure = { status: 'rejected', code: 409 };
        const store = registration?.reader ?? await readOnlyStore(root);
        const { binding, ledger } = await store.inspectStandaloneRunWithBinding(definitionId, command.runId);
        batch = ledger.workItems.some(item => item.execution?.mode === 'forEach');
        if (batch && registration && !await registration.matches(ledger)) return forbidden;
        if (command.action === 'decide') review = ledger.workItems.find(item => item.id === command.workItemId);
        if (!batch && command.action === 'retryTask') {
          // The retry button also serves ordinary runs prepared outside the board.
          const item = ledger.workItems.find(entry => entry.id === command.workItemId);
          if (!item || ledger.stopRequestedAt || ledger.revision !== command.expectedRunRevision
            || item.revision !== command.expectedWorkItemRevision
            || ledger.operations.some(op => op.operationId === command.operationId)) return failure;
        } else if (!binding.boardRequest) return forbidden;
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
      if (!control) {
        if (!await registration.canProtect() || (command.action === 'launch' && !registration.canLaunch())) {
          return reserved ? uncertain : { status: 'rejected', code: 503 };
        }
        if (!valid() || !registration.authorized(target)) return reserved ? uncertain : forbidden;
      }

      // After crossing the command boundary, a failed response cannot establish non-acceptance.
      failure = uncertain;
      let ledger: StandaloneRunLedger;
      if (command.action === 'launch') {
        // A replay reports the verified receipt only. Never re-register a previously reserved run.
        if (replay) ledger = replay;
        else {
          const result = await host.launch(command).catch(async (error: unknown) => {
            // Core rejects invalid attachments before reserving. Never report a failed send after a possible write.
            if (command.attachments && error instanceof TypeError
              && !await readBoardRequestIndex(command.requestId, root) && valid()) return null;
            throw error;
          });
          if (!result) return invalid;
          ledger = result.ledger;
          if (!result.replayed) registration.awaitingDispatcher.add(ledger.runId);
        }
      } else if (command.action === 'advance') ledger = await host.advance(command);
      else {
        try {
          if (command.action === 'decide') {
            // Forward the existing versioned decision. The renderer cannot supply an approver or evidence.
            if (!review?.approverName || !review.workerReceipt?.evidenceHash) return { status: 'rejected', code: 409 };
            const { standaloneBatchDecisionPayloadHash } = await import('@originos/core/modules/collaboration-runtime/facade');
            if (!valid() || !registration.authorized(target)) return forbidden;
            const { action: _, ...request } = command;
            ledger = await host.store.decideStandaloneDelivery({
              ...request, approverName: review.approverName,
              payloadHash: standaloneBatchDecisionPayloadHash(request, review.workerReceipt.evidenceHash),
            });
          } else if (command.action === 'cancel') {
            const { action: _, ...request } = command;
            ledger = await host.cancel(request);
          } else if (command.action === 'retryTask') {
            const { action: _, ...request } = command;
            ledger = await host.retryTask(request);
            // A concurrent stop can return a valid ledger without ever claiming this retry.
            const claim = ledger.operations[request.expectedRunRevision];
            if (claim?.kind !== 'claim' || claim.operationId !== request.operationId
              || claim.workItemId !== request.workItemId) return uncertain;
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
