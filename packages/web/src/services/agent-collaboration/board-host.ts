import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  listLaunchableAgentCollaborations, publishAgentCollaboration, readAgentCollaborationRunBinding, readBoardRequestIndex,
  type AgentCollaborationRunBinding, type BoardLaunchRequest, type CollaborationExecutionCapabilities,
} from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import {
  CollaborationExecutionStore, StandaloneBoardHost, StandaloneItemCapacity, advanceStandaloneBoardRun, findStandaloneBoardRun,
  launchStandaloneBoardRun, type StandaloneBatchGrant, type StandaloneBatchItem, type StandaloneBoardCancellationRequest,
  type StandaloneBoardHostOptions, type StandaloneBoardReconciliationRequest, type StandaloneBoardRecoveryRequest,
  readStandaloneItemHistory, StandaloneItemResumeAccessError, type StandaloneItemHistoryQuery, type StandaloneItemHistoryResult,
  type StandaloneDeliverableScope, type StandaloneDeliverablesQuery,
  type StandaloneItemAccess, type StandaloneItemAnswer, type StandaloneItemExecutionHost, type StandaloneItemHost,
  type StandaloneItemLocator, type StandaloneItemResumeReceipt, type StandaloneItemResumeRequest, type StandaloneItemSessionHost,
  type StandaloneWorkerSessionAccess,
  type StandaloneRunLedger, type StandaloneSummaryRetryRequest,
} from '@originos/core/modules/collaboration-runtime/facade';

function contracts(root: string): SolutionExecutionContractPort {
  const store = new SolutionExecutionContractStore(root);
  return { load: input => store.load(input), verifyIntegrity: async contract => store.verifyIntegrity(contract) };
}

export type BoardBatchCommand = ({ action: 'cancel' } & StandaloneBoardCancellationRequest)
  | ({ action: 'reconcile' } & StandaloneBoardReconciliationRequest)
  | ({ action: 'retrySummary' } & StandaloneSummaryRetryRequest);

export interface BoardBatchResult {
  readonly ledger: StandaloneRunLedger;
  readonly item?: Pick<StandaloneBatchItem, 'revision' | 'status'>;
}

type Target = Pick<StandaloneBoardRecoveryRequest, 'definitionId' | 'runId'>;

function resumeTarget(ledger: StandaloneRunLedger): Target | undefined {
  if (ledger.stopRequestedAt || ledger.status === 'completed') { return; }
  return { definitionId: ledger.scope.definitionId, runId: ledger.runId };
}

interface Registration {
  readonly host: StandaloneBoardHost;
  readonly executionMode: StandaloneItemExecutionHost['executionMode'];
  readonly permitsBatch: CollaborationExecutionCapabilities['permitsBatch'];
  readonly standaloneItemAccess: StandaloneItemAccess;
  readonly authorizeDeliverable?: WebBoardHostOptions['authorizeDeliverable'];
  readonly current: () => boolean;
  readonly commands: Map<string, Promise<BoardBatchResult>>;
  ready: boolean;
  readonly resume: (target: Target) => Promise<void>;
}

// Keep the registration visible across server bundles in this Node process. Neither a
// request nor a read-only store can create a host or supply execution permissions.
const key = Symbol.for('originos.web.standaloneBoard.v2');
const processState = globalThis as typeof globalThis & {
  [key]?: { hosts: Map<string, Registration>; launching: Map<string, number> };
};
const { hosts, launching } = processState[key] ??= {
  hosts: new Map<string, Registration>(), launching: new Map<string, number>(),
};
const scopeKey = (root: string, id: string): string => JSON.stringify([root, id]);

export type WebBoardHostOptions<T extends StandaloneItemExecutionHost = StandaloneItemHost> =
  Omit<StandaloneBoardHostOptions<T>, 'root'> & {
    /** Current read permission and, independently, the authenticated review identity. Never infer it from the task. */
    readonly authorizeDeliverable?: (
      target: Omit<StandaloneDeliverableScope, 'state' | 'revision' | 'approverName'>,
    ) => { readonly canRead: true; readonly approverName?: string } | null;
    /** Only the legacy registry supplies a separate isolated tool implementation. */
    readonly isolatedItemTool?: T extends StandaloneItemSessionHost ? never : unknown;
    /** Complete authorized startup set for this resource pool. Omit only for a clean start. */
    readonly startup?: readonly StandaloneBoardRecoveryRequest[];
  };

type RegistrationOptions = WebBoardHostOptions | WebBoardHostOptions<StandaloneItemSessionHost>;

/** Pin the original implementation and its authority. A matching tool name alone is insufficient. */
function itemAttestation(item: StandaloneItemExecutionHost, isolatedItemTool: unknown): () => boolean {
  if (item.executionMode === 'agent-session-v1') {
    const { readSessionResult, isSessionReader, authorize, authorizeSupplement } = item;
    return () => item.executionMode === 'agent-session-v1' && isolatedItemTool === undefined
      && item.executionTool === undefined && item.isIsolatedTool === undefined
      && item.authorize === authorize && item.authorizeSupplement === authorizeSupplement
      && (authorizeSupplement === undefined || typeof authorizeSupplement === 'function')
      && typeof readSessionResult === 'function' && item.readSessionResult === readSessionResult
      && typeof isSessionReader === 'function' && item.isSessionReader === isSessionReader
      && isSessionReader.call(item, readSessionResult) === true;
  }
  return () => item.executionMode === undefined && !('readSessionResult' in item) && !('isSessionReader' in item)
    && typeof isolatedItemTool === 'function' && item.isIsolatedTool(isolatedItemTool) === true;
}

function executionPortsCurrent(options: RegistrationOptions): () => boolean {
  const { capacity, capabilities, recordItemCompletion, dependencies, onError, isolatedItemTool, ports } = options;
  const { inspectStandaloneItemRecovery } = dependencies;
  const permitsBatch = capabilities?.permitsBatch;
  const worker = ports?.worker?.execute;
  const resolve = ports?.resolveIdentity;
  const configured = capabilities?.supportsForEach === true && capacity instanceof StandaloneItemCapacity
    && typeof onError === 'function' && typeof recordItemCompletion === 'function'
    && typeof inspectStandaloneItemRecovery === 'function'
    && (permitsBatch === undefined || typeof permitsBatch === 'function')
    && (ports === undefined || (typeof worker === 'function' && typeof resolve === 'function'));
  return () => configured && options.capabilities === capabilities && capabilities.supportsForEach === true
    && capabilities.permitsBatch === permitsBatch && options.capacity === capacity && options.onError === onError
    && options.dependencies === dependencies && dependencies.inspectStandaloneItemRecovery === inspectStandaloneItemRecovery
    && options.recordItemCompletion === recordItemCompletion && options.isolatedItemTool === isolatedItemTool
    && options.ports === ports && ports?.worker?.execute === worker && ports?.resolveIdentity === resolve;
}

/** Service lifetime only. The owner supplies the shared pool, private journal and stop ports.
 * No HTTP command can enroll a run for startup recovery or install a tool. */
export function registerWebBoardHost(options: RegistrationOptions): {
  ready: Promise<void>; close(): void; drain(): Promise<void>;
} {
  const root = path.resolve(getDataRoot());
  const { standaloneBatchHost: batch, standaloneItemHost: item } = options.dependencies;
  if (batch.userId !== 'default' || item.userId !== batch.userId) {
    throw new Error('本地协作宿主授权不一致');
  }
  const scope = scopeKey(root, batch.userId);
  if (hosts.has(scope)) { throw new Error('当前数据根已登记协作宿主'); }
  const { startup = [], isolatedItemTool, authorizeDeliverable, ...core } = options;
  const targets = startup.map(target => ({ ...target }));
  const batchTool = batch.toolName;
  const itemTool = item.toolName;
  const { capacity, dependencies, capabilities, onError } = core;
  const { executionMode } = item;
  const batchAuthorize = batch.authorize;
  const portsCurrent = executionPortsCurrent(options);
  const trustedItem = itemAttestation(item, isolatedItemTool);
  const authorized = (): boolean => {
    try {
      return portsCurrent() && path.resolve(getDataRoot()) === root && dependencies.standaloneBatchHost === batch
        && dependencies.standaloneItemHost === item && batch.userId === 'default' && item.userId === 'default'
        && batch.toolName === batchTool && item.toolName === itemTool && typeof batch.authorize === 'function'
        && typeof item.authorize === 'function' && (executionMode === undefined || batch.authorize === batchAuthorize) && trustedItem();
    } catch { return false; }
  };
  // A registration missing an execution port cannot be upgraded in place by a later flag change.
  const enabled = !!batchTool?.trim() && !!itemTool?.trim() && authorized();
  const permitsBatch: NonNullable<CollaborationExecutionCapabilities['permitsBatch']> = definition => {
    try { return registration.current() && (!capabilities?.permitsBatch || capabilities.permitsBatch(definition) === true); }
    catch { return false; }
  };
  const access: StandaloneItemAccess = {
    userId: item.userId, toolName: itemTool,
    async authorize(scope, purpose, signal) {
      const grant = authorized() ? await item.authorize(scope, purpose, signal) : null;
      return authorized() ? grant : null;
    },
    async authorizeSupplement(scope, signal) {
      const grant = authorized() ? await item.authorizeSupplement?.(scope, signal) : null;
      return authorized() ? grant ?? null : null;
    },
  };
  const reader = item.executionMode === 'agent-session-v1' ? item.readSessionResult : undefined;
  const standaloneItemHost: StandaloneItemExecutionHost = item.executionMode === 'agent-session-v1' ? {
    ...access, executionMode: 'agent-session-v1', readSessionResult: item.readSessionResult,
    isSessionReader: fn => fn === reader && authorized(),
  } : {
    ...access, isIsolatedTool: execute => execute === isolatedItemTool && authorized(),
  };
  let recoveryFailed = false;
  const host = new StandaloneBoardHost(contracts(root), {
    ...core, root, capabilities: { supportsForEach: enabled, permitsBatch },
    dependencies: {
      ...dependencies, standaloneItemHost,
      // Recheck even on autonomous refills. Closing still allows an authorized in-flight result to commit.
      standaloneBatchHost: {
        userId: batch.userId, toolName: batchTool,
        authorize: async (target, signal): Promise<StandaloneBatchGrant | null> => {
          const grant = authorized() ? await batch.authorize(target, signal) : null;
          return authorized() ? grant : null;
        },
      },
    },
    onError(target, error): void | Promise<void> {
      // Core retains the slot and reports an invalid proof without rejecting the sweep.
      if (!registration.ready) { recoveryFailed = true; }
      return onError(target, error);
    },
  });
  const registration: Registration = {
    host, executionMode, permitsBatch, commands: new Map(), ready: !targets.length,
    current: () => enabled && hosts.get(scope) === registration && authorized(),
    authorizeDeliverable,
    standaloneItemAccess: {
      userId: item.userId, toolName: itemTool,
      async authorize(source, purpose, signal) {
        if (purpose !== 'read' || !registration.ready || !registration.current() || signal.aborted) { return null; }
        const grant = await item.authorize(source, purpose, signal);
        return registration.current() && !signal.aborted ? grant : null;
      },
    },
    async resume(target): Promise<void> {
      if (!registration.current()) { return; }
      // Advance rereads the binding and stop fence. A wake failure cannot undo a committed reconciliation.
      try { await host.advance(target); }
      catch (error) {
        try { await onError(target, error); } catch { /* Keep the durable result. */ }
      }
    },
  };
  hosts.set(scope, registration);
  function close(): void {
    if (hosts.get(scope) !== registration) { return; }
    hosts.delete(scope);
    host.close();
  }
  function checkRegistration(): void {
    if (!registration.current()) { throw new Error('恢复宿主授权已失效'); }
  }
  async function recover(): Promise<void> {
    // Charge every live generation before a journal lookup can release capacity to another waiter.
    if (capacity) {
      for (const { definitionId, runId } of targets) {
        checkRegistration();
        const { ledger } = await host.store.inspectStandaloneRunForExecution(definitionId, runId);
        checkRegistration();
        capacity.reconcile(root, ledger, true);
      }
    }
    const recovered: Target[] = [];
    for (const target of targets) {
      checkRegistration();
      const next = resumeTarget(await host.recover(target));
      if (next) { recovered.push(next); }
    }
    checkRegistration();
    if (recoveryFailed) { throw new Error('协作启动核对未完成'); }
    for (const target of recovered) { await registration.resume(target); }
    checkRegistration();
    registration.ready = true;
  }
  const ready = targets.length ? recover() : Promise.resolve();
  const settled = ready.catch(close);
  return {
    ready, close,
    async drain(): Promise<void> {
      await settled;
      await Promise.allSettled(registration.commands.values());
      await host.drain();
    },
  };
}

export function boardStore(root = getDataRoot()): CollaborationExecutionStore {
  return new CollaborationExecutionStore(contracts(root), root);
}

function readyRegistration(root: string, userId: string | null): Registration | undefined {
  const registration = userId && hosts.get(scopeKey(root, userId));
  return registration && registration.ready && registration.current() ? registration : undefined;
}

function registeredHost(root: string, userId: string | null): StandaloneBoardHost | undefined {
  return readyRegistration(root, userId)?.host;
}

/** Pin the read ports across awaits, including the absence of a host for ordinary local runs. */
export async function boardDeliverableHost(
  root: string, userId: string, { definitionId, runId, itemId }: StandaloneDeliverablesQuery, signal: AbortSignal,
): Promise<{
  binding: AgentCollaborationRunBinding;
  standaloneItemAccess?: StandaloneItemAccess;
  authorizeDeliverable?: WebBoardHostOptions['authorizeDeliverable'];
  current(): boolean;
} | undefined> {
  const key = scopeKey(root, userId);
  const registration = hosts.get(key);
  const ready = registration?.ready && registration.current() ? registration : undefined;
  const binding = await readAgentCollaborationRunBinding(definitionId, runId, root, 'current');
  if (!binding) { return; }
  // A formal summary has no itemId. The entire frozen plan determines whether a live host is required.
  const batch = binding.plan.levels.some(level => level.some(step => step.execution?.mode === 'forEach'));
  const current = (): boolean => !signal.aborted && path.resolve(getDataRoot()) === root
    && (batch ? ready?.current() === true : hosts.get(key) === registration);
  if (!current() || (itemId && !batch)) { return; }
  if (batch) {
    if (!ready || !binding.boardRequest) { return; }
    // Only the registered store checks the frozen dispatcher against this host's user and tool.
    const inspected = await ready.host.store.inspectStandaloneRunWithBinding(definitionId, runId, 'current');
    if (!current() || !isDeepStrictEqual(inspected.binding, binding)) { return; }
  }
  return {
    binding, current,
    standaloneItemAccess: itemId ? ready?.standaloneItemAccess : undefined,
    authorizeDeliverable: registration?.authorizeDeliverable,
  };
}

// Keep the same registration and root through Core's asynchronous draft/snapshot reads.
export function boardDefinitionHost(userId: string | null): {
  capabilities: CollaborationExecutionCapabilities;
  launchable(): ReturnType<typeof listLaunchableAgentCollaborations>;
  publish(id: string): ReturnType<typeof publishAgentCollaboration>;
} {
  const root = path.resolve(getDataRoot());
  const registration = readyRegistration(root, userId);
  const capabilities = {
    get supportsForEach(): boolean { return !!registration && registration === readyRegistration(root, userId); },
    permitsBatch: registration?.permitsBatch,
  };
  return {
    capabilities,
    async launchable(): ReturnType<typeof listLaunchableAgentCollaborations> {
      const data = await listLaunchableAgentCollaborations(root, undefined, capabilities);
      if (root !== path.resolve(getDataRoot()) || (registration && !capabilities.supportsForEach)) {
        throw new Error('协作执行宿主已变更，请刷新清单');
      }
      return data;
    },
    publish: id => publishAgentCollaboration(id, root, undefined, capabilities),
  };
}

// A client may select a run. Only its verified binding can supply the access scope.
async function itemAccess(root: string, userId: string, target: Target): Promise<StandaloneWorkerSessionAccess> {
  const binding = await readAgentCollaborationRunBinding(target.definitionId, target.runId, root);
  if (!binding?.boardRequest || path.resolve(getDataRoot()) !== root) { throw new StandaloneItemResumeAccessError(); }
  return { userId, definitionId: binding.scope.definitionId, runId: binding.runId };
}

export async function boardItemHistory(query: StandaloneItemHistoryQuery, userId: string): Promise<StandaloneItemHistoryResult> {
  const root = path.resolve(getDataRoot());
  try {
    const access = await itemAccess(root, userId, query);
    return await readStandaloneItemHistory(access, query, root);
  } catch { return { status: 'unavailable' }; }
}

// Questions belong only to the live host. Core rechecks the pending session's original item
// execution grant and batch claim. Never consult history, cache an answer or retry on a successor.
async function withItemQuestion<T>(
  target: StandaloneItemLocator, userId: string,
  operation: (host: StandaloneBoardHost, access: StandaloneWorkerSessionAccess) => Promise<T>,
): Promise<T | { status: 'unavailable' }> {
  const unavailable = { status: 'unavailable' } as const;
  try {
    const root = path.resolve(getDataRoot());
    const registration = readyRegistration(root, userId);
    if (registration?.executionMode !== 'agent-session-v1') { return unavailable; }
    const access = await itemAccess(root, userId, target);
    if (!registration.current()) { return unavailable; }
    const result = await operation(registration.host, access);
    return registration.current() ? result : unavailable;
  } catch { return unavailable; }
}

export function boardItemQuestion(query: StandaloneItemLocator, userId: string): ReturnType<StandaloneBoardHost['readItemQuestion']> {
  return withItemQuestion(query, userId, (host, access) => host.readItemQuestion(access, query));
}

export function answerBoardItemQuestion(input: StandaloneItemAnswer, userId: string): ReturnType<StandaloneBoardHost['answerItemQuestion']> {
  return withItemQuestion(input, userId, (host, access) => host.answerItemQuestion(access, input));
}

/** Let Core compare every payload under the ledger lock and wake only a new admission. */
export async function resumeBoardItem(
  command: StandaloneItemResumeRequest, userId: string,
): Promise<StandaloneItemResumeReceipt | null> {
  const root = path.resolve(getDataRoot());
  const host = registeredHost(root, userId);
  if (!host) { return null; }
  const access = await itemAccess(root, userId, command);
  if (host !== registeredHost(root, userId)) { return null; }
  return host.resumeItem(access, command);
}

/** Only a verified non-batch board run can use the legacy retry. Never infer it from a missing host. */
export async function controlBoardBatch(command: BoardBatchCommand, userId: string): Promise<BoardBatchResult | 'ordinary' | null> {
  const root = path.resolve(getDataRoot());
  const registration = hosts.get(scopeKey(root, userId));
  if (command.action === 'retrySummary') {
    const ready = registration?.ready && registration.current();
    const { binding, ledger } = await boardStore(root).inspectStandaloneRunWithBinding(command.definitionId, command.runId);
    const item = ledger.workItems.find(entry => entry.id === command.workItemId);
    if (!binding.boardRequest || !item || path.resolve(getDataRoot()) !== root) { throw new Error('重试目标无效'); }
    if (!ledger.workItems.some(entry => entry.execution?.mode === 'forEach')) {
      if (ledger.revision !== command.expectedRunRevision || item.revision !== command.expectedWorkItemRevision) {
        throw new Error('交付版本已变更');
      }
      return 'ordinary';
    }
    if (!ready) { return null; }
  }
  // Cancellation can fence a sweep in progress. Recheck the same registration after any async reads.
  if (!registration?.current() || (!registration.ready && command.action !== 'cancel')) { return null; }
  // Coalesce only identical in-flight requests. The ledger adjudicates every conflict and durable replay.
  const id = JSON.stringify(command);
  const pending = registration.commands.get(id);
  if (pending) { return pending; }
  const result = applyBatchCommand(registration, command);
  registration.commands.set(id, result);
  try { return await result; }
  finally { registration.commands.delete(id); }
}

async function applyBatchCommand(registration: Registration, command: BoardBatchCommand): Promise<BoardBatchResult> {
  const { host } = registration;
  if (command.action === 'retrySummary') {
    const { action: _action, ...input } = command;
    // Core checks the direct dependency, original versions, live grants and idempotent replay under the run lock.
    const ledger = await host.retrySummary(input);
    if (!registration.current()) { throw new Error('协作宿主授权已失效'); }
    // A concurrent stop can return a ledger without a claim. Replays retain the original claim position.
    const claim = ledger.operations[input.expectedRunRevision];
    if (claim?.kind !== 'claim' || claim.operationId !== input.operationId
      || claim.workItemId !== input.workItemId || !claim.handoffHash) {
      throw new Error('汇总重试认领未确认');
    }
    return { ledger };
  }
  if (command.action === 'cancel') {
    const { action: _action, ...input } = command;
    return { ledger: await host.cancel(input) };
  }
  const { action: _action, ...input } = command;
  const { ledger, observation, replayed } = await host.reconcile(input);
  const next = resumeTarget(ledger);
  if (next && !replayed && observation.state !== 'unknown' && observation.state !== 'running') {
    await registration.resume(next);
  }
  const item = ledger.workItems.find(entry => entry.id === input.workItemId)?.batch?.items
    .find(row => row.itemId === input.itemId);
  // Historical replay may return a ledger that already contains a successor attempt.
  return { ledger, item: item?.workerAttempts?.at(-1)?.attemptId === input.attemptId ? item : undefined };
}

// The dispatcher's human decision must verify the original host grant. Approval
// materializes the items but does not register the run or start a Worker.
export function boardReviewStore(userId: string | null): Pick<
  CollaborationExecutionStore, 'inspectStandaloneRun' | 'decideStandaloneDelivery'
> {
  const root = path.resolve(getDataRoot());
  return registeredHost(root, userId)?.store ?? boardStore(root);
}

export async function launchBoardRun(
  input: BoardLaunchRequest, userId: string | null,
): ReturnType<typeof launchStandaloneBoardRun> {
  const root = path.resolve(getDataRoot());
  const host = registeredHost(root, userId);
  const request = scopeKey(root, input.requestId);
  launching.set(request, (launching.get(request) ?? 0) + 1);
  try {
    return await (host ? host.launch(input) : launchStandaloneBoardRun(boardStore(root), input, root));
  } finally {
    const remaining = launching.get(request)! - 1;
    if (remaining) { launching.set(request, remaining); }
    else { launching.delete(request); }
  }
}

export function advanceBoardRun(
  target: { definitionId: string; runId: string }, userId: string | null,
): Promise<StandaloneRunLedger> {
  const root = path.resolve(getDataRoot());
  const host = registeredHost(root, userId);
  return host ? host.advance(target) : advanceStandaloneBoardRun(boardStore(root), target, root);
}

/** A missing ledger after reservation is not a negative acknowledgement. Never
 * recreate a binding, wake a run or authorize a resend from this read. */
export async function lookupBoardRun(requestId: string): Promise<StandaloneRunLedger | 'pending' | null> {
  const root = path.resolve(getDataRoot());
  const request = scopeKey(root, requestId);
  const inFlight = launching.has(request);
  const ledger = await findStandaloneBoardRun(boardStore(root), requestId, root);
  if (ledger) { return ledger; }
  if (inFlight || await readBoardRequestIndex(requestId, root) || launching.has(request)) { return 'pending'; }
  return null;
}
