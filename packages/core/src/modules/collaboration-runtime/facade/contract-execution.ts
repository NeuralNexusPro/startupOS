/**
 * contract-execution — CollaborationExecutionStore 主类——公共执行 API、observers 桥接与模块组装（ctx 工厂）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { RunObserver } from "./run-observation";
import { getDataRoot } from '../../../lib/paths';
import {
  checkBoardRunInputVersions, checkSubmittedDelivery, getAgentCollaborationRunDirectory, getPublishedAgentCollaboration,
  isPathCollection, openBoardWorkerInputs, readAgentCollaborationRunBinding, type AgentCollaborationRunBinding,
  type CollaborationExecutionCapabilities, type CollaborationValidationPurpose,
} from '../../../lib/features/agent-collaboration';
import type { SolutionExecutionContractPort } from '../../../lib/features/solution';
import type {
  AcceptedExternalOutputInput,
  AcceptedExternalOutputResult,
  AttemptStatus,
  CollaborationExecutionDependencies,
  CollaborationExecutionPort,
  CollaborationMutationLockPort,
  CollaborationRunSnapshot,
  CollaborationRunStatus,
  CollaborationWorkItem,
  EvidenceReceipt,
  ListWorkItemHandoffCandidatesInput,
  ResolveWorkItemHitlInput,
  SolutionTaskBinding,
  StartCollaborationRunInput,
  WorkItemAttempt,
  WorkItemExecutionRequest,
  WorkItemHandoffInput,
  WorkItemHandoffReceipt,
  WorkItemHandoffResult,
  WorkItemHitlRequest,
  WorkItemStatus,
  WorkerReceipt,
  WorkItemHandoffCandidate,
} from './contract-execution-types';
import {
  DEFAULT_CLAIM_TTL_MS,
  aggregateRun,
  assertIntegrity,
  clone,
  createWorkItems,
  identifier,
  nonEmpty,
  TERMINAL_ATTEMPT_STATUSES,
  updateItem,
  CollaborationMutationConflictError,
  CollaborationReconciliationError,
  CollaborationWorkItemHandoffError,
} from './contract-execution-shared';
import { FileCollaborationMutationLock } from './contract-execution-lock';
import * as ops from './contract-execution-ops';
import {
  replaceRunLedgerFile,
  runClaimAttempt,
  runMutate,
  runPath,
  runReadRun,
  runTransition,
  resolveCollaborationRunLedgerPath,
  type ContractExecutionCtx,
} from './contract-execution-ledger';
import { runAdvanceLedger } from './contract-execution-advance';
import { runCommitAttemptStage, runCommitEvidence } from './contract-execution-stages';
import {
  assertStandaloneExecutionSupported, planStandaloneWorkItems, standalonePlanFromState,
  type StandaloneItemIssue, type StandaloneRunLedger, type StandaloneWorkItemState,
} from './standalone-work-item-plan';
import {
  reserveWorkerAttempt, verifyStandaloneWorkerAttempts, workerConfirmation, workerFailureHash,
} from './standalone-worker-attempt';
import {
  createStandaloneBatchWorker, pinStandaloneExecutionTool, verifyCapturedStandaloneItemResult,
  type StandaloneItemWorkerResult, type StandaloneWorkerPort,
} from './standalone-agent-worker';
import {
  appendItemChanges, appendStandaloneItemResult, claimOf, confirmedStandaloneItem, confirmItemSession, currentStandaloneItem, liveItemClaim,
  commitReconciliation, openReconciliation, recordItemIssue, renewItemLease, replayReconciliation,
} from './standalone-item-ledger';
import {
  cancellationRequest, checkRecoveryReport, reconciliationRequest, renewalRequest, requestBatchStop,
  STANDALONE_ITEM_LEASE_MS, type StandaloneBatchCancellationRequest, type StandaloneItemReconciliationRequest,
  type StandaloneItemRenewalRequest,
} from './standalone-item-recovery';
import { authorizeBatchRoot, checkQueuedResumptions, reserveStandaloneItems, type StandaloneItemClaimRequest } from './standalone-item-claims';
import {
  parseStandaloneItemLocator, standaloneItemAttempt, standaloneItemEvidence, type StandaloneItemClaim, type StandaloneItemLocator,
} from './standalone-item-receipt';
import { assertSessionReader, isSessionHost, type StandaloneItemExecutionHost } from './standalone-item-session-result';
import {
  checkResumeInputs, checkStandaloneItemFiles, readStandaloneItemArtifact, type StandaloneItemAccess,
} from './standalone-item-tool';
import {
  parseResumeRequest, queueReceipt, resumeOperation, resumeTarget, StandaloneItemResumeAccessError,
  type StandaloneItemResumeRequest,
} from './standalone-item-resumption';
import type { StandaloneWorkerSessionAccess } from './standalone-worker-session';
import { checkStandaloneBatchCollection } from './standalone-batch-collection';
import {
  acceptCollection, batchDecisionHash, batchDependencies, firstClaimId, handoffHash, readyCollection, standaloneBatchDecisionPayloadHash,
} from './standalone-batch-handoff';
import {
  captureDeliveryFile, currentDeliveryFile, deliveryEvidenceRef, deliverySummary, verifyDeliveryFile,
} from './standalone-delivery-file';
import {
  checkBatchFiles, checkCollectionFiles, checkItemEvidenceFile, writeStandaloneEvidence, type CheckedBatchDelivery,
} from './standalone-batch-files';
import {
  acceptBatchSubmission, canRetryBatchTask, isBatchDispatcher,
  materializeAcceptedBatch, verifyBoardManifest, verifyStandaloneBatches,
} from './standalone-batch-ledger';
import { batchWorkerReceipt, type StandaloneBatchHost, type StandaloneBatchReceipt } from './standalone-batch-manifest';

export class CollaborationExecutionStore implements CollaborationExecutionPort {
  private readonly mutationLock: CollaborationMutationLockPort;
  private readonly hostId: string;
  private readonly claimTtlMs: number;
  private readonly clock: () => Date;
  private readonly batchWorker?: StandaloneWorkerPort;
  private readonly batchHost?: StandaloneBatchHost;
  private readonly batchOwner?: Pick<StandaloneBatchHost, 'userId' | 'toolName'>;
  private readonly itemHost?: StandaloneItemExecutionHost;

  constructor(
    private readonly contractPort: SolutionExecutionContractPort,
    private readonly dataRoot = getDataRoot(),
    private readonly dependencies: CollaborationExecutionDependencies & {
      /** Host-only injection. A launch capability alone never enables dispatch. */
      readonly standaloneBatchHost?: StandaloneBatchHost;
      /** A file grant alone never enables dispatch or acquires a claim. */
      readonly standaloneItemAccess?: StandaloneItemAccess;
      /** Trusted executor only. Requires the original batch host to recheck its local grant. */
      readonly standaloneItemHost?: StandaloneItemExecutionHost;
    } = {},
    /** Process-local host lifetime. Only fences new claims and starts, never confirmations or results. */
    readonly standaloneShutdown?: AbortSignal,
  ) {
    const host = dependencies.standaloneBatchHost;
    if (host) {
      this.batchWorker = createStandaloneBatchWorker(host);
      this.batchOwner = Object.freeze({ userId: host.userId, toolName: host.toolName });
      this.batchHost = Object.freeze({ ...this.batchOwner, authorize: host.authorize.bind(host) });
    }
    const item = dependencies.standaloneItemHost;
    if (item) {
      if (!host || item.userId !== host.userId || typeof item.authorize !== 'function') {
        throw new Error('逐项宿主与分发授权不一致');
      }
      const access = {
        userId: item.userId, toolName: item.toolName, authorize: item.authorize.bind(item),
        authorizeSupplement: item.authorizeSupplement?.bind(item),
      };
      if (isSessionHost(item)) {
        assertSessionReader(item);
        const reader = item.readSessionResult;
        const attest = item.isSessionReader.bind(item);
        this.itemHost = Object.freeze({
          ...access, executionMode: item.executionMode, readSessionResult: reader,
          isSessionReader: (candidate: unknown) => candidate === reader && item.readSessionResult === reader
            && item.executionMode === 'agent-session-v1' && attest(reader) === true,
        });
      } else {
        if (item.executionMode !== undefined || typeof item.isIsolatedTool !== 'function') {
          throw new Error('逐项宿主与分发授权不一致');
        }
        this.itemHost = Object.freeze({
          ...access,
          executionTool: pinStandaloneExecutionTool(item.executionTool, item.toolName, item.isIsolatedTool.bind(item)),
          isIsolatedTool: item.isIsolatedTool.bind(item),
        });
      }
    }
    this.mutationLock =
      dependencies.mutationLock ?? new FileCollaborationMutationLock(dataRoot);
    this.hostId = dependencies.hostId ?? `host-${randomUUID()}`;
    this.claimTtlMs = dependencies.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
    this.clock = dependencies.clock ?? (() => new Date());
  }

  private readonly observers = new Map<string, { observer: RunObserver; users: number }>();

  private createCtx(): ContractExecutionCtx {
    const ctx: ContractExecutionCtx = {
      contractPort: this.contractPort,
      dataRoot: this.dataRoot,
      dependencies: this.dependencies,
      mutationLock: this.mutationLock,
      hostId: this.hostId,
      claimTtlMs: this.claimTtlMs,
      clock: this.clock,
      now: () => this.now(),
      readRun: (runId) => runReadRun(ctx, runId),
      observers: this.observers,
    };
    return ctx;
  }

  private mutate(
    runId: string,
    operation: (
      snapshot: CollaborationRunSnapshot,
    ) => CollaborationRunSnapshot | Promise<CollaborationRunSnapshot>,
  ): Promise<CollaborationRunSnapshot> {
    return runMutate(this.createCtx(), runId, operation);
  }

  private readRun(runId: string): Promise<CollaborationRunSnapshot> {
    return runReadRun(this.createCtx(), runId);
  }

  private runPath(projectId: string, runId: string): string {
    return runPath(this.createCtx(), projectId, runId);
  }

  private async requireSupportedStandaloneBinding(
    definitionId: string, runId: string, capabilities?: CollaborationExecutionCapabilities,
  ): Promise<AgentCollaborationRunBinding> {
    const binding = await readAgentCollaborationRunBinding(definitionId, runId, this.dataRoot, 'current');
    if (!binding) throw new Error('协作运行绑定不存在');
    const steps = binding.plan.levels.flat();
    if (steps.some((step) => step.execution?.mode === 'forEach')) {
      // Topological order can differ from the published field paths. Keep the frozen values.
      const source = await getPublishedAgentCollaboration(definitionId, binding.definitionVersion, this.dataRoot);
      const byId = new Map(steps.map((step) => [step.deliveryId, step]));
      if (!source || source.deliveries.length !== steps.length || source.deliveries.some(({ id }) => !byId.has(id))) {
        throw new Error('协作运行绑定与已发布契约不一致');
      }
      assertStandaloneExecutionSupported(source.deliveries.map(({ id }) => byId.get(id)!),
        capabilities ?? (this.batchWorker ? { supportsForEach: true } : undefined));
    }
    return binding;
  }

  /** Trusted host capabilities allow preparing a snapshot only. No Worker starts here. */
  async createStandaloneRunLedger(
    definitionId: string, runId: string, capabilities?: CollaborationExecutionCapabilities,
  ): Promise<StandaloneRunLedger> {
    const binding = await this.requireSupportedStandaloneBinding(definitionId, runId, capabilities);
    const filePath = resolveCollaborationRunLedgerPath(this.dataRoot, binding.scope, runId);
    const ledger = await this.mutationLock.withLock(runId, async () => {
      try { return await this.readStandaloneLedger(binding); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const snapshot: StandaloneRunLedger = {
        runId, scope: binding.scope, definitionVersion: binding.definitionVersion,
        status: 'prepared', revision: 0, createdAt: this.now(),
        workItems: planStandaloneWorkItems(binding).map((item) => ({ ...item, status: 'pending', revision: 0 })),
        operations: [],
      };
      const temporary = `${filePath}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(snapshot, null, 2), { flag: 'wx' });
      try { await fs.link(temporary, filePath); }
      finally { await fs.rm(temporary, { force: true }); }
      return snapshot;
    });
    await this.checkStandaloneBatchFiles(ledger, binding);
    return ledger;
  }

  async inspectStandaloneRun(definitionId: string, runId: string): Promise<StandaloneRunLedger> {
    return (await this.inspectStandaloneRunWithBinding(definitionId, runId)).ledger;
  }

  async inspectStandaloneRunWithBinding(
    definitionId: string, runId: string, purpose: CollaborationValidationPurpose = 'inspect-frozen',
  ) {
    return this.inspectStandaloneSnapshot(definitionId, runId, purpose);
  }

  /** For item reads and host authorization only. The ledger is replayed in full, but sibling
   * file availability is not established. Batch replay and mutations use the run inspection. */
  async inspectStandaloneItemWithBinding(
    { definitionId, runId, workItemId, itemId }: Omit<StandaloneItemLocator, 'attemptId'>,
    purpose: CollaborationValidationPurpose = 'inspect-frozen',
  ) {
    return this.inspectStandaloneSnapshot(definitionId, runId, purpose, { workItemId, itemId });
  }

  private async inspectStandaloneSnapshot(
    definitionId: string, runId: string, purpose: CollaborationValidationPurpose,
    target?: Pick<StandaloneItemLocator, 'workItemId' | 'itemId'>,
  ) {
    const binding = await readAgentCollaborationRunBinding(definitionId, runId, this.dataRoot, purpose);
    if (!binding) throw new Error('协作运行绑定不存在');
    const ledger = await this.readStandaloneLedger(binding);
    await this.checkStandaloneBatchFiles(ledger, binding, target);
    return { binding, ledger };
  }

  /** The ordinary Worker path cannot dispatch a forEach parent, even with a prepared ledger. */
  async inspectStandaloneRunForExecution(definitionId: string, runId: string) {
    const binding = await this.requireSupportedStandaloneBinding(definitionId, runId);
    const ledger = await this.readStandaloneLedger(binding);
    await this.checkStandaloneBatchFiles(ledger, binding);
    return { binding, ledger, batchWorker: this.batchWorker };
  }

  /** Bind managed file access to the store's actual root and clock, including after a lease takeover. */
  async assertStandalonePathClaim(
    target: { definitionId: string; runId: string; workItemId: string; operationId: string },
    template: string, artifactRoot: string,
  ) {
    const { definitionId, runId, workItemId, operationId } = target;
    const run = getAgentCollaborationRunDirectory(definitionId, runId, this.dataRoot);
    if (!this.batchOwner || !isPathCollection(template) || artifactRoot !== path.join(run, 'artifacts')) {
      throw new Error('交付根目录与运行授权不一致');
    }
    const binding = await this.requireSupportedStandaloneBinding(definitionId, runId);
    const ledger = await this.readStandaloneLedger(binding);
    verifyStandaloneBatches(ledger, this.batchOwner);
    const item = ledger.workItems.find(row => row.id === workItemId);
    if (ledger.stopRequestedAt || !isBatchDispatcher(ledger, workItemId) || item?.artifactPath !== template
      || item.status !== 'running' || item.claimOperationId !== operationId || !item.workerAttempts?.at(-1)?.confirmedAt
      || !item.leaseExpiresAt || !(Date.parse(item.leaseExpiresAt) > this.clock().getTime())) {
      throw new Error('本轮交付路径与冻结计划或当前认领不一致');
    }
  }

  /** Upload receipts are independent of the produced files. Reopen the original ordered set outside the lock. */
  private async checkPathUploads(binding: AgentCollaborationRunBinding, item: StandaloneWorkItemState) {
    if (!binding.boardRequest?.attachments || !isPathCollection(item.artifactPath)) return;
    // A later dispatcher has no attachment reader. Check the original upload through a frozen
    // first step and discard the capability here, without granting it to the later Worker.
    const source = item.dependsOn.length ? binding.plan.levels[0]?.[0]?.deliveryId : item.deliveryId;
    if (!source) throw new Error('本次任务缺少附件来源');
    const inputs = await openBoardWorkerInputs(binding.scope.definitionId, binding.runId, source, this.dataRoot);
    if (!inputs && !item.dependsOn.length) throw new Error('本轮路径交付缺少附件读取授权');
  }

  private async checkPathGrant(receipt: StandaloneBatchReceipt) {
    if (!this.batchHost) throw new Error('缺少路径交付宿主授权');
    await authorizeBatchRoot(this.batchHost, { source: receipt.source, batchId: receipt.manifest.batchId });
  }

  private async checkStandaloneBatchFiles(
    snapshot: StandaloneRunLedger, binding: AgentCollaborationRunBinding,
    target?: Pick<StandaloneItemLocator, 'workItemId' | 'itemId'>,
  ) {
    const checks = new Map<string, CheckedBatchDelivery>();
    const deliveries = verifyStandaloneBatches(snapshot, this.batchOwner);
    // Only an accepted dispatch can supply a row. Never take a path or inputRef from the caller.
    const batch = target && snapshot.workItems.find(item => item.id === target.workItemId)?.batch;
    const row = target && batch?.items.find(item => item.itemId === target.itemId);
    const source = batch && deliveries.find(({ item }) => item.id === batch.source.workItemId);
    if (target && (!row || !source || source.item.status !== 'completed'
      || source.item.machineReceipt?.operationId !== batch?.submissionId)) {
      throw new Error('逐项读取与已验收的分发清单不一致');
    }
    // All path deliveries share the same uploads. Check only their ownership and versions once per snapshot.
    if (deliveries.some(({ item }) => isPathCollection(item.artifactPath))) {
      await checkBoardRunInputVersions(binding, this.dataRoot);
    }
    for (const delivery of deliveries) {
      checks.set(delivery.item.id, await checkBatchFiles(this.dataRoot, snapshot.scope.definitionId, delivery,
        delivery === source ? { row } : undefined));
    }
    return checks;
  }

  /** Validate the frozen plan and ACB.6 attempts. Callers must also verify batch data before use. */
  private async readStandaloneLedger(binding: AgentCollaborationRunBinding): Promise<StandaloneRunLedger> {
    const { runId, scope: { definitionId } } = binding;
    const filePath = resolveCollaborationRunLedgerPath(this.dataRoot, binding.scope, runId);
    const snapshot = JSON.parse(await fs.readFile(filePath, 'utf8')) as StandaloneRunLedger;
    if (snapshot.runId !== runId || snapshot.scope?.kind !== 'agent-collaboration'
      || snapshot.scope.definitionId !== definitionId
      || snapshot.definitionVersion !== binding.definitionVersion
      || !['prepared', 'running', 'completed'].includes(snapshot.status) || !Number.isSafeInteger(snapshot.revision)
      || !Array.isArray(snapshot.operations) || !Array.isArray(snapshot.workItems)
      || !isDeepStrictEqual(
        snapshot.workItems.map(standalonePlanFromState),
        JSON.parse(JSON.stringify(planStandaloneWorkItems(binding))),
      )) {
      throw new Error('独立协作账本与冻结绑定不一致');
    }
    verifyStandaloneWorkerAttempts(snapshot);
    if (binding.boardRequest?.attachments) {
      for (const op of snapshot.operations) {
        if (op.batchReceipt) {
          const dispatcher = snapshot.workItems.find(item => item.id === op.workItemId);
          verifyBoardManifest(op.batchReceipt, binding.boardRequest.attachments, dispatcher?.artifactPath);
        }
      }
    }
    if (snapshot.workItems.some((item) => item.status === 'completed'
      && (item.machineReceipt?.status !== 'accepted' && item.machineReceipt?.status !== 'pending_hitl'
        || item.requiresHitl && item.approvalReceipt?.decision !== 'approve'))) {
      throw new Error('独立协作账本缺少交付验收回执');
    }
    return snapshot;
  }

  async listStandaloneRuns(definitionId: string): Promise<StandaloneRunLedger[]> {
    const parent = path.dirname(getAgentCollaborationRunDirectory(definitionId, 'run-list', this.dataRoot));
    let directories: Dirent[];
    try { directories = await fs.readdir(parent, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const runs = await Promise.all(directories.filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        try { return await this.inspectStandaloneRun(definitionId, entry.name); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        }
      }));
    return runs.filter((run): run is StandaloneRunLedger => run !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Read the exact evidence accepted into the ledger for human review. */
  async readStandaloneEvidence(definitionId: string, runId: string, workItemId: string): Promise<string> {
    const snapshot = await this.inspectStandaloneRun(definitionId, runId);
    const item = snapshot.workItems.find((entry) => entry.id === workItemId);
    if (!item?.workerReceipt) throw new Error('交付证据不存在');
    const artifactRoot = await fs.realpath(path.join(
      getAgentCollaborationRunDirectory(definitionId, runId, this.dataRoot), 'artifacts',
    ));
    const evidencePath = await fs.realpath(path.resolve(artifactRoot, item.workerReceipt.evidenceRef));
    if (!evidencePath.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('交付证据路径越界');
    const stat = await fs.stat(evidencePath);
    if (!stat.isFile() || stat.size > 100_000) throw new Error('交付证据文件无效');
    const content = await fs.readFile(evidencePath, 'utf8');
    if (createHash('sha256').update(content).digest('hex') !== item.workerReceipt.evidenceHash) {
      throw new Error('交付证据已变更');
    }
    return deliverySummary(item, content);
  }

  private async replaceStandaloneRunLedger(
    snapshot: StandaloneRunLedger, shutdown?: AbortSignal, beforeRename?: () => void,
  ): Promise<void> {
    shutdown?.throwIfAborted();
    const filePath = resolveCollaborationRunLedgerPath(this.dataRoot, snapshot.scope, snapshot.runId);
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(snapshot, null, 2), { flag: 'wx' });
    try {
      // Never report cancellation after a successful rename has made the claim durable.
      await replaceRunLedgerFile(temporary, filePath, () => {
        shutdown?.throwIfAborted();
        beforeRename?.();
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  /** Temporary-file I/O may outlive the lease. A renewal is authorized by the old deadline. */
  private itemWriteFence(current: StandaloneRunLedger, claim: StandaloneItemClaim, toolName: string) {
    return () => {
      if (!liveItemClaim(current, claim, { ownerId: this.hostId, toolName }, this.clock())) {
        throw new Error('逐项写入已失去当前执行权');
      }
    };
  }

  /** Hash evidence up front. In the lock re-read the binding and log, and recheck the local grant and file identities. */
  private async prepareStandaloneBatchMutation({
    definitionId, runId,
  }: Pick<StandaloneItemClaim, 'definitionId' | 'runId'>) {
    const host = this.batchHost;
    if (!host) throw new Error('缺少分发工具宿主授权');
    const binding = await this.requireSupportedStandaloneBinding(definitionId, runId);
    const before = await this.readStandaloneLedger(binding);
    const files = await this.checkStandaloneBatchFiles(before, binding);
    const locked = <T>(apply: (
      current: StandaloneRunLedger, recheck: (parent: StandaloneWorkItemState) => Promise<void>,
    ) => Promise<T>) => this.mutationLock.withLock(runId, async () => {
      const frozen = await readAgentCollaborationRunBinding(definitionId, runId, this.dataRoot, 'current');
      if (!isDeepStrictEqual(binding, frozen)) throw new Error('逐项操作的运行绑定已变更');
      const current = await this.readStandaloneLedger(binding);
      verifyStandaloneBatches(current, this.batchOwner);
      return apply(current, async parent => {
        const dispatcher = parent.dependsOn[0];
        const source = dispatcher && files.get(dispatcher);
        if (!parent.batch || !source || !isDeepStrictEqual(current.workItems.find(item => item.id === dispatcher),
          before.workItems.find(item => item.id === dispatcher))) throw new Error('逐项操作的原始来源已变更');
        await authorizeBatchRoot(host, parent.batch);
        await source.recheck();
      });
    });
    return { binding, before, locked };
  }

  private async prepareStandaloneItemMutation(
    target: Pick<StandaloneItemClaim, 'definitionId' | 'runId' | 'workItemId'>,
  ) {
    const { workItemId } = target;
    const { before, locked } = await this.prepareStandaloneBatchMutation(target);
    const batch = before.workItems.find(item => item.id === workItemId)?.batch;
    if (!batch) throw new Error('缺少已核对的分发清单');
    return {
      before, grant: { source: batch.source, batchId: batch.batchId },
      locked: <T>(apply: (current: StandaloneRunLedger, parent: StandaloneWorkItemState) => Promise<T>) =>
        locked(async (current, recheck) => {
          const parent = current.workItems.find(item => item.id === workItemId);
          if (!parent?.batch) throw new Error('缺少已核对的分发清单');
          await recheck(parent);
          return apply(current, parent);
        }),
    };
  }

  /** This write can only requeue a row. The registered host alone wakes the ordinary scheduler. */
  async resumeStandaloneItem(access: StandaloneWorkerSessionAccess, input: StandaloneItemResumeRequest) {
    this.standaloneShutdown?.throwIfAborted();
    const host = this.itemHost;
    const batchHost = this.batchHost;
    const request = parseResumeRequest(input);
    if (!host || !batchHost || access?.userId !== host.userId || access.definitionId !== request.definitionId
      || access.runId !== request.runId) throw new StandaloneItemResumeAccessError();
    const { binding, before, locked } = await this.prepareStandaloneBatchMutation(request);
    if (!binding.boardRequest) throw new StandaloneItemResumeAccessError();

    // Hash the real original and any newly granted file outside the lock. Replays need no
    // new grant for the supplement and cannot launch a second attempt.
    const checkInputs = async () => {
      const { parent, row, entry } = resumeTarget(before, request, host.toolName);
      if (entry.executionMode !== host.executionMode) throw new StandaloneItemResumeAccessError();
      const attempt = standaloneItemAttempt(before, claimOf(before, row, entry), entry.expectedSessionId, host.toolName);
      const reference = request.action === 'supplementItem' ? request.reference : attempt.supplement?.reference;
      try {
        await authorizeBatchRoot(batchHost, parent.batch!);
        const files = await checkResumeInputs(host, attempt, reference, this.standaloneShutdown ?? new AbortController().signal);
        if (request.action === 'retryItem' && files.digest !== attempt.supplement?.digest) {
          throw new StandaloneItemResumeAccessError();
        }
        return { row, attempt, files };
      } catch {
        throw new StandaloneItemResumeAccessError();
      }
    };
    const checked = queueReceipt(before, request) ? undefined : await checkInputs();
    return locked(async (current, recheck) => {
      const previous = queueReceipt(current, request);
      const parent = current.workItems.find(item => item.id === request.workItemId);
      if (!parent?.batch || parent.batch.source.userId !== host.userId) throw new StandaloneItemResumeAccessError();
      try { await recheck(parent); }
      catch { throw new StandaloneItemResumeAccessError(); }
      if (previous) return { ledger: current, receipt: previous, replayed: true };
      const { row } = resumeTarget(current, request, host.toolName);
      if (!checked || !isDeepStrictEqual(row, checked.row)) {
        throw new CollaborationMutationConflictError('原子项已变更，请刷新后核对');
      }
      try { await checked.files.recheck(); }
      catch { throw new StandaloneItemResumeAccessError(); }
      const supplement = request.action === 'supplementItem' ? {
        ...(request.note ? { note: request.note } : {}),
        ...(request.reference ? { reference: request.reference, digest: checked.files.digest } : {}),
      } : undefined;
      const operation = resumeOperation(checked.attempt, request.operationId, row.revision,
        request.action, supplement, this.clock().toISOString());
      const items = parent.batch.items.map(item => item === row
        ? { ...row, revision: row.revision + 1, status: 'pending' as const } : item);
      const ledger = appendItemChanges(current, parent, items, [operation]);
      verifyStandaloneWorkerAttempts(ledger);
      verifyStandaloneBatches(ledger, this.batchOwner);
      await this.replaceStandaloneRunLedger(ledger, this.standaloneShutdown);
      return { ledger, receipt: queueReceipt(ledger, request)!, replayed: false };
    });
  }

  /** Only newly reserved rows receive dispatch rights. A stale wake-up is a read of the winning ledger. */
  async claimStandaloneItems(input: StandaloneItemClaimRequest) {
    this.standaloneShutdown?.throwIfAborted();
    const host = this.itemHost;
    const batchHost = this.batchHost;
    if (!host || !batchHost) throw new Error('缺少逐项执行宿主授权');
    const owner = { ownerId: this.hostId, toolName: host.toolName };
    const request = { ...input };
    const { before, locked, grant } = await this.prepareStandaloneItemMutation(request);
    if (isSessionHost(host)) assertSessionReader(host);
    const checkQueued = await checkQueuedResumptions(before, request, batchHost, host,
      this.standaloneShutdown ?? new AbortController().signal);
    const { ledger, claims } = await locked(async (current, parent) => {
      const checked = checkQueued ? await checkQueued(current, parent, this.clock()) : current;
      if (checked !== current) {
        verifyStandaloneWorkerAttempts(checked);
        verifyStandaloneBatches(checked, this.batchOwner);
        await this.replaceStandaloneRunLedger(checked, this.standaloneShutdown);
        return { ledger: checked, claims: [] };
      }
      const next = reserveStandaloneItems(current, parent, request, this.hostId, host.toolName, this.clock(),
        this.dependencies.claimTtlMs ?? STANDALONE_ITEM_LEASE_MS, host.executionMode);
      if (next.ledger !== current) await this.replaceStandaloneRunLedger(next.ledger, this.standaloneShutdown);
      return next;
    });
    // Never derive dispatch rights from a persisted attempt, even on another store with the same host ID.
    const granted = new Map(claims.map(claim => [claim.itemId, claim]));
    const ports = {
      host,
      currentClaim: async (target: StandaloneItemClaim) => {
        const claim = granted.get(target.itemId);
        if (!claim || !isDeepStrictEqual(claim, target)) return null;
        await authorizeBatchRoot(batchHost, grant);
        const { binding, ledger } = await this.inspectStandaloneRunWithBinding(claim.definitionId, claim.runId, 'current');
        // File checks can suspend. Use the latest atomic snapshot for dispatch without contending with writers.
        const current = await this.readStandaloneLedger(binding);
        if (!isDeepStrictEqual(current, ledger)) verifyStandaloneBatches(current, this.batchOwner);
        return liveItemClaim(current, claim, owner, this.clock());
      },
      confirmSession: async (target: StandaloneItemClaim, sessionId: string) => {
        const claim = granted.get(target.itemId);
        if (!claim || !isDeepStrictEqual(claim, target)) throw new Error('子项未获本次派发授权');
        const mutation = await this.prepareStandaloneItemMutation(claim);
        await mutation.locked(async current => {
          const next = confirmItemSession(current, claim, owner, this.clock(), sessionId);
          if (next !== current) await this.replaceStandaloneRunLedger(next, undefined,
            this.itemWriteFence(current, claim, owner.toolName));
        });
      },
    };
    return { ledger, claims, ports };
  }

  /** Only the active claim owner can extend its lease. A retry of the same heartbeat cannot extend it again. */
  async renewStandaloneItemLease(input: StandaloneItemRenewalRequest): Promise<StandaloneRunLedger> {
    this.standaloneShutdown?.throwIfAborted();
    const host = this.itemHost;
    if (!host) throw new Error('缺少逐项执行宿主授权');
    const request = renewalRequest.parse(input);
    const owner = { ownerId: this.hostId, toolName: host.toolName };
    const { locked } = await this.prepareStandaloneItemMutation(request.claim);
    return locked(async current => {
      const next = renewItemLease(current, request, owner, this.clock());
      if (next !== current) await this.replaceStandaloneRunLedger(next, this.standaloneShutdown,
        this.itemWriteFence(current, request.claim, owner.toolName));
      return next;
    });
  }

  /** Commit the run-wide fence before the service contacts any Worker. No exit is inferred here. */
  async cancelStandaloneBatch(input: StandaloneBatchCancellationRequest): Promise<StandaloneRunLedger> {
    this.standaloneShutdown?.throwIfAborted();
    const host = this.batchHost;
    if (!host || !this.itemHost) throw new Error('缺少逐项执行宿主授权');
    const request = cancellationRequest.parse(input);
    const { locked } = await this.prepareStandaloneBatchMutation(request);
    return locked(async (current, recheck) => {
      for (const item of current.workItems) {
        if (item.batch) await recheck(item);
      }
      const next = requestBatchStop(current, request, host.userId, this.clock());
      if (next !== current) await this.replaceStandaloneRunLedger(next);
      return next;
    });
  }

  /**
   * An authorized host inspects the original dispatch outside the run lock. No caller-supplied
   * status, session ID or receipt is accepted. Only a winning, revalidated ticket can publish.
   */
  async reconcileStandaloneItem(input: StandaloneItemReconciliationRequest) {
    this.standaloneShutdown?.throwIfAborted();
    const host = this.itemHost;
    const inspect = this.dependencies.inspectStandaloneItemRecovery;
    if (!host || typeof inspect !== 'function') throw new Error('缺少可信逐项核对宿主');
    const request = reconciliationRequest.parse(input);
    const { locked } = await this.prepareStandaloneItemMutation(request.claim);
    const acquired = await locked(async current => {
      const previous = replayReconciliation(current, request, host.toolName);
      if (previous) return { ledger: current, replayed: true, observation: previous } as const;
      const { ticket } = openReconciliation(current, request, host.toolName, this.clock());
      if (ticket.attempt.executionMode !== host.executionMode) throw new Error('逐项核对与原执行来源不一致');
      return ticket;
    });
    if ('ledger' in acquired) return acquired;

    this.standaloneShutdown?.throwIfAborted();
    const { observation, receipt } = checkRecoveryReport(acquired, await inspect(acquired));
    const checked = observation.state === 'completed'
      ? await checkStandaloneItemFiles(this.dataRoot, host, receipt, acquired.attempt, observation.evidenceHash)
      : undefined;
    return locked(async current => {
      const previous = replayReconciliation(current, request, host.toolName);
      if (previous) {
        if (!isDeepStrictEqual(previous, observation)) throw new Error('核对操作 ID 与已有结果冲突');
        return { ledger: current, replayed: true, observation: previous } as const;
      }
      const { selected, ticket } = openReconciliation(current, request, host.toolName, this.clock());
      if (!isDeepStrictEqual(acquired, ticket)) throw new CollaborationMutationConflictError('核对期间认领或取消状态已变更');
      if (checked) {
        await checked.recheck();
        if (!ticket.stopRequestedAt) {
          await checkItemEvidenceFile(this.dataRoot, checked.receipt, standaloneItemEvidence(checked.receipt), true);
        }
      }
      const next = commitReconciliation(current, selected, ticket, observation, this.hostId, this.clock(), checked?.receipt);
      verifyStandaloneWorkerAttempts(next);
      verifyStandaloneBatches(next, this.batchOwner);
      await this.replaceStandaloneRunLedger(next);
      return { ledger: next, replayed: false, observation } as const;
    });
  }

  /** For host-observed exits and loss of contact, including failures before session confirmation. */
  async recordStandaloneItemIssue(claim: StandaloneItemClaim, issue: StandaloneItemIssue): Promise<StandaloneRunLedger> {
    if (!this.itemHost) throw new Error('缺少逐项执行宿主授权');
    const owner = { ownerId: this.hostId, toolName: this.itemHost.toolName };
    claim = Object.freeze({ ...claim });
    issue = Object.freeze({ ...issue });
    const { locked } = await this.prepareStandaloneItemMutation(claim);
    return locked(async current => {
      const next = recordItemIssue(current, claim, owner, this.clock(), issue);
      if (next !== current) await this.replaceStandaloneRunLedger(next, undefined,
        this.itemWriteFence(current, claim, owner.toolName));
      return next;
    });
  }

  /** A durable, confirmed claim and the captured result. No global revision precondition. */
  async submitStandaloneItemResult(
    claim: StandaloneItemClaim, result: StandaloneItemWorkerResult,
  ): Promise<StandaloneRunLedger> {
    claim = Object.freeze({ ...claim });
    const host = this.dependencies.standaloneItemAccess ?? this.itemHost;
    if (!host) throw new Error('缺少逐项文件授权');
    const owner = { ownerId: this.hostId, toolName: host.toolName };
    const { before, locked } = await this.prepareStandaloneItemMutation(claim);
    const selected = currentStandaloneItem(before, claim, owner, this.clock());
    const previous = selected.entry.submission;
    if (previous && (result.sessionId !== selected.attempt.sessionId || result.evidenceText !== previous.evidenceText
      || !isDeepStrictEqual(result.receipt, previous.receipt))) throw new Error('逐项提交与已有结果冲突');
    const receipt = previous?.receipt ?? verifyCapturedStandaloneItemResult(result, selected.attempt);
    const checked = await checkStandaloneItemFiles(this.dataRoot, host, receipt, selected.attempt, receipt.evidenceHash);
    return locked(async current => {
      const active = currentStandaloneItem(current, claim, owner, this.clock());
      if (!isDeepStrictEqual(active.attempt, selected.attempt)) throw new Error('逐项提交的原始来源已变更');
      await checked.recheck();
      if (active.entry.submission) {
        if (!isDeepStrictEqual(active.entry.submission.receipt, checked.receipt)) throw new Error('逐项提交与已有结果冲突');
        await checkItemEvidenceFile(this.dataRoot, checked.receipt, active.entry.submission.evidenceText);
        return current;
      }
      if (previous) throw new Error('原逐项提交记录缺失');
      await checkItemEvidenceFile(this.dataRoot, checked.receipt, standaloneItemEvidence(checked.receipt), true);
      // Authorization may suspend. Fence expiry once more immediately before publishing.
      const now = this.clock();
      const live = currentStandaloneItem(current, claim, owner, now);
      const next = appendStandaloneItemResult(current, live, checked.receipt, now.toISOString());
      await this.replaceStandaloneRunLedger(next, undefined, this.itemWriteFence(current, claim, owner.toolName));
      return next;
    });
  }

  private async registeredStandaloneItem(query: StandaloneItemLocator) {
    const target = parseStandaloneItemLocator(query);
    const host = this.dependencies.standaloneItemAccess ?? this.itemHost;
    if (!host) throw new Error('缺少逐项文件授权');
    const { ledger } = await this.inspectStandaloneItemWithBinding(target);
    const { entry, attempt } = confirmedStandaloneItem(ledger, target);
    const submission = entry.submission;
    if (!submission) throw new Error('该尝试尚未登记产物');
    // A new attempt may have started while hashing a large group or taking the file snapshot.
    const recheck = async () => {
      const { ledger: latest } = await this.inspectStandaloneItemWithBinding(target);
      const selected = confirmedStandaloneItem(latest, target);
      if (!isDeepStrictEqual(entry, selected.entry)) throw new Error('逐项登记记录已变更');
      await checkItemEvidenceFile(this.dataRoot, submission.receipt, submission.evidenceText);
      return { current: selected.current, revision: selected.row.revision };
    };
    return { host, attempt, submission, recheck };
  }

  /** Availability is per attempt and per read. A historical group can never be the current candidate. */
  async readStandaloneItemResult(query: StandaloneItemLocator) {
    try {
      const { host, attempt, submission, recheck } = await this.registeredStandaloneItem(query);
      const { receipt, evidenceText } = submission;
      const checked = await checkStandaloneItemFiles(this.dataRoot, host, receipt, attempt, receipt.evidenceHash, 'read');
      await checked.recheck();
      return {
        status: 'available' as const, ...await recheck(), evidenceText, evidenceHash: receipt.evidenceHash,
        artifacts: receipt.outputs.map(({ ref, displayName, bytes, digest }) => ({ ref, displayName, bytes, digest })),
      };
    } catch {
      return { status: 'unavailable' as const };
    }
  }

  /** A surviving file remains readable by its exact historical locator even if another file disappeared. */
  async readStandaloneItemFile<T>(
    query: StandaloneItemLocator, ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      const { host, attempt, submission: { receipt }, recheck } = await this.registeredStandaloneItem(query);
      return await readStandaloneItemArtifact(this.dataRoot, host, receipt, attempt, receipt.evidenceHash, ref, async data => {
        await recheck();
        return consume(data);
      }, signal);
    } catch {
      throw new Error('逐项产物不可用');
    }
  }

  private async checkCollection(ledger: StandaloneRunLedger, parent: StandaloneWorkItemState) {
    const batchHost = this.batchHost;
    const itemAccess = this.dependencies.standaloneItemAccess ?? this.itemHost;
    const collection = readyCollection(ledger, parent);
    if (!batchHost || !itemAccess || !collection) throw new Error('整批交付未就绪或缺少授权');
    const checked = await checkStandaloneBatchCollection({
      dataRoot: this.dataRoot, workItemId: parent.id, batchHost, itemAccess,
      inspect: () => this.inspectStandaloneRun(ledger.scope.definitionId, ledger.runId),
    }, collection);
    return { collection, recheck: checked.recheck };
  }

  /** Only a fully verified current round can advance the parent. A competing host gets no new delivery. */
  async finalizeStandaloneBatch(target: Pick<StandaloneItemClaim, 'definitionId' | 'runId' | 'workItemId'>) {
    this.standaloneShutdown?.throwIfAborted();
    const { before, locked } = await this.prepareStandaloneItemMutation(target);
    const item = before.workItems.find(entry => entry.id === target.workItemId)!;
    if (item.status !== 'running' || !readyCollection(before, item)) {
      return { ledger: before, submitted: false };
    }
    const checked = await this.checkCollection(before, item);
    return locked(async (current, parent) => {
      if (current.stopRequestedAt || parent.status !== 'running' || parent.revision !== item.revision) {
        return { ledger: current, submitted: false };
      }
      this.standaloneShutdown?.throwIfAborted();
      await checked.recheck(current);
      const files = await checkCollectionFiles(this.dataRoot, parent, checked.collection, true);
      this.standaloneShutdown?.throwIfAborted();
      const result = parent.requiresHitl ? files.result : await files.publish();
      if (result.status === 'rework') throw new Error(result.reason);
      const next = acceptCollection(current, parent, checked.collection, result.status, this.now());
      await this.replaceStandaloneRunLedger(next, this.standaloneShutdown);
      return { ledger: next, submitted: true };
    });
  }

  /** Obtain a fresh view for the exact active consumer. No directory enumeration or arbitrary file selector. */
  async openStandaloneBatchInput(target: {
    definitionId: string; runId: string; workItemId: string; operationId: string;
  }, parentId: string) {
    const { definitionId, runId, workItemId, operationId } = target;
    const inspect = async () => {
      const { ledger } = await this.inspectStandaloneRunForExecution(definitionId, runId);
      const consumer = ledger.workItems.find(item => item.id === workItemId);
      const parent = ledger.workItems.find(item => item.id === parentId);
      if (ledger.stopRequestedAt || !parent?.batch || parent.status !== 'completed'
        || consumer?.status !== 'running' || consumer.claimOperationId !== operationId
        || !consumer.dependsOn.includes(parentId)) throw new Error('整批交接已失效');
      return { ledger, parent };
    };
    const { ledger, parent } = await inspect();
    const checked = await this.checkCollection(ledger, parent);
    const files = await checkCollectionFiles(this.dataRoot, parent, checked.collection);
    const recheck = async () => {
      const latest = await inspect();
      await checked.recheck(latest.ledger);
      await files.recheck();
      // Reauthorization and streaming can race a different process canceling the run.
      if (!isDeepStrictEqual((await inspect()).parent, parent)) throw new Error('整批交接已变更');
    };
    await recheck();
    return { manifest: checked.collection.manifest, recheck };
  }

  private async mutateStandaloneRun<T>(
    { definitionId, runId, workItemId }: { definitionId: string; runId: string; workItemId: string },
    mutate: (current: StandaloneRunLedger, files?: Map<string, CheckedBatchDelivery>) => Promise<T>,
    prepare?: (snapshot: StandaloneRunLedger, files: Map<string, CheckedBatchDelivery>, binding: AgentCollaborationRunBinding) => Promise<void>,
    gate?: 'claim' | 'submit' | 'decision',
  ): Promise<T> {
    // File hashing, including ordinary file submissions and approvals, must stay outside the lock.
    const binding = await this.requireSupportedStandaloneBinding(definitionId, runId);
    const steps = binding.plan.levels.flat();
    const fileMutation = (gate === 'submit' || gate === 'decision')
      && steps.some(step => step.artifactPath && workItemId === runId + ':' + step.deliveryId);
    if (!fileMutation && !steps.some(step => step.execution?.mode === 'forEach')) {
      return this.mutationLock.withLock(runId, async () => {
        const current = await this.readStandaloneLedger(binding);
        verifyStandaloneBatches(current);
        return mutate(current);
      });
    }
    // File contents and tool evidence are checked outside the lock. If another process won the race,
    // verify its snapshot afresh before deciding whether this is an exact replay or a conflict.
    for (;;) {
      const before = await this.readStandaloneLedger(binding);
      const files = await this.checkStandaloneBatchFiles(before, binding);
      if (before.stopRequestedAt !== undefined) throw new Error('独立协作已请求停止');
      const item = before.workItems.find(entry => entry.id === workItemId);
      if (item?.execution?.mode === 'forEach' && gate !== 'decision') {
        throw new Error('逐项父任务不接受单次执行操作');
      }
      const pathMutation = (gate === 'submit' || gate === 'decision') && item && isPathCollection(item.artifactPath);
      if (pathMutation && item.machineReceipt) {
        const receipt = before.operations.find(op => op.operationId === item.machineReceipt?.operationId)?.batchReceipt;
        if (!receipt) throw new Error('路径交付缺少原始回执');
        await this.checkPathUploads(binding, item);
        await this.checkPathGrant(receipt);
      }
      const parents = gate && item ? (item.batch ? [item] : batchDependencies(before, item)) : [];
      const checks: Array<(current: StandaloneRunLedger) => Promise<void>> = [];
      for (const parent of parents) {
        if (parent !== item && parent.status !== 'completed') throw new Error('上游交付尚未验收通过');
        const checked = await this.checkCollection(before, parent);
        checks.push(checked.recheck);
        files.set(parent.id, await checkCollectionFiles(this.dataRoot, parent, checked.collection));
      }
      // Mixed inputs retain each ordinary dependency, including its approval, evidence and artifact.
      if (item && !item.batch && parents.length) {
        const root = path.join(getAgentCollaborationRunDirectory(definitionId, runId, this.dataRoot), 'artifacts');
        for (const dependency of before.workItems) {
          if (!item.dependsOn.includes(dependency.id) || files.has(dependency.id)) continue;
          if (dependency.status !== 'completed' || !dependency.workerReceipt) throw new Error('上游交付尚未验收通过');
          await this.readStandaloneEvidence(definitionId, runId, dependency.id);
          checks.push(async () => {
            const result = await checkSubmittedDelivery(dependency, root);
            if (result.status === 'rework' || result.status !== dependency.machineReceipt?.status) {
              throw new Error('上游交付已失效');
            }
          });
        }
      }
      await prepare?.(before, files, binding);
      const result = await this.mutationLock.withLock(runId, async () => {
        const frozen = await readAgentCollaborationRunBinding(definitionId, runId, this.dataRoot, 'current');
        if (!isDeepStrictEqual(binding, frozen)) throw new Error('协作运行绑定已变更');
        const current = await this.readStandaloneLedger(binding);
        if (!isDeepStrictEqual(before, current)) return null;
        if (pathMutation) await checkBoardRunInputVersions(binding, this.dataRoot);
        for (const recheck of checks) await recheck(current);
        for (const checked of files.values()) await checked.recheck();
        return { value: await mutate(current, files) };
      });
      if (result) return result.value;
    }
  }

  async claimStandaloneWorkItem(input: {
    definitionId: string;
    runId: string;
    workItemId: string;
    operationId: string;
    payloadHash: string;
    expectedRunRevision: number;
    expectedWorkItemRevision: number;
    leaseMs?: number;
    requireNewClaim?: boolean;
    retryTask?: boolean;
  }): Promise<StandaloneRunLedger> {
    this.standaloneShutdown?.throwIfAborted();
    identifier(input.operationId, 'operationId');
    nonEmpty(input.payloadHash, 'payloadHash');
    const leaseMs = input.leaseMs ?? 300_000;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) {
      throw new TypeError('Invalid standalone WorkItem lease');
    }
    return this.mutateStandaloneRun(input, async (current) => {
      const previous = current.operations.find((operation) => operation.operationId === input.operationId);
      if (previous) {
        if (previous.kind !== 'claim' || previous.workItemId !== input.workItemId
          || previous.payloadHash !== input.payloadHash) throw new Error('协作操作 ID 与已有请求冲突');
        if (input.requireNewClaim) throw new CollaborationMutationConflictError('交付工作项已被认领');
        return current;
      }
      const item = current.workItems.find((entry) => entry.id === input.workItemId);
      if (!item) throw new Error('交付工作项不存在');
      const dispatch = isBatchDispatcher(current, item.id);
      if (current.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationMutationConflictError('独立协作账本版本已变更');
      }
      if (item.dependsOn.some((parent) => current.workItems.find((entry) => entry.id === parent)?.status !== 'completed')) {
        throw new Error('上游交付尚未验收通过');
      }
      const now = this.clock();
      if (item.status === 'running' && (!item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) > now.getTime())) {
        throw new Error('交付工作项仍由有效租约执行');
      }
      if (item.status !== 'pending' && item.status !== 'revision' && item.status !== 'running') {
        throw new Error('交付工作项当前不可认领');
      }
      const evidence = handoffHash(current, item);
      if (input.retryTask) {
        if (!canRetryBatchTask(current, item)) throw new CollaborationMutationConflictError('任务当前不可重试');
      } else if (evidence && (item.status !== 'pending' || input.operationId !== firstClaimId(current, item))) {
        throw new Error('集合下游仅允许首次自动认领或显式重试失败的交付');
      }
      const attempt = reserveWorkerAttempt(current.runId, item, input.operationId);
      const next: StandaloneRunLedger = {
        ...current, status: 'running', revision: current.revision + 1,
        workItems: current.workItems.map((entry) => entry.id === item.id ? {
          ...entry, status: 'running' as const, revision: entry.revision + 1,
          claimOperationId: input.operationId, failureReason: undefined,
          ...(dispatch ? { machineReceipt: undefined, workerReceipt: undefined, approvalReceipt: undefined } : {}),
          workerAttempts: [...(entry.workerAttempts ?? []), attempt],
          leaseExpiresAt: new Date(now.getTime() + leaseMs).toISOString(),
        } : entry),
        operations: [...current.operations, {
          operationId: input.operationId, kind: 'claim', workItemId: item.id,
          workerAttemptId: attempt.attemptId,
          ...(dispatch ? { batchOwner: this.batchOwner } : {}),
          ...(evidence ? { handoffHash: evidence } : {}),
          payloadHash: input.payloadHash, recordedAt: now.toISOString(),
        }],
      };
      await this.replaceStandaloneRunLedger(next, this.standaloneShutdown);
      return next;
    }, undefined, 'claim');
  }

  /** A Worker can confirm only its own active reservation, never create one from a session ID. */
  async confirmStandaloneWorkerSession(input: {
    definitionId: string; runId: string; workItemId: string; claimOperationId: string;
    assignedAgentId: string; sessionId: string;
  }): Promise<void> {
    await this.mutateStandaloneRun(input, async (current) => {
      const item = current.workItems.find((entry) => entry.id === input.workItemId);
      const attempt = item?.workerAttempts?.at(-1);
      const now = this.clock();
      if (!item || item.status !== 'running' || item.claimOperationId !== input.claimOperationId
        || !attempt || attempt.claimOperationId !== input.claimOperationId
        || !item.leaseExpiresAt || !(Date.parse(item.leaseExpiresAt) > now.getTime())) {
        throw new Error('Worker 启动确认不属于当前执行租约');
      }
      if (attempt.assignedAgentId !== input.assignedAgentId || attempt.expectedSessionId !== input.sessionId) {
        throw new Error('Worker 启动确认与预期会话或 Agent 不一致');
      }
      if (attempt.confirmedAt) { return; }
      const confirmation = workerConfirmation(item.id, attempt, now.toISOString());
      if (current.operations.some((operation) => operation.operationId === confirmation.operationId)) {
        throw new Error('协作操作 ID 与已有请求冲突');
      }
      await this.replaceStandaloneRunLedger({
        ...current, revision: current.revision + 1,
        workItems: current.workItems.map((entry) => entry.id === item.id ? {
          ...entry, revision: entry.revision + 1,
          workerAttempts: entry.workerAttempts?.map((record) => record === attempt
            ? { ...record, confirmedAt: confirmation.recordedAt } : record),
        } : entry),
        operations: [...current.operations, confirmation],
      });
    });
  }

  async submitStandaloneDelivery(input: {
    definitionId: string; runId: string; workItemId: string; claimOperationId: string;
    operationId: string; payloadHash: string; evidenceText?: string; workerSessionId?: string;
    batchReceipt?: StandaloneBatchReceipt;
    expectedRunRevision: number; expectedWorkItemRevision: number;
  }): Promise<StandaloneRunLedger> {
    input = { ...input };
    identifier(input.operationId, 'operationId');
    nonEmpty(input.payloadHash, 'payloadHash');
    const requestHash = createHash('sha256').update(JSON.stringify({
      claimOperationId: input.claimOperationId, payloadHash: input.payloadHash,
      evidenceText: input.evidenceText, workerSessionId: input.workerSessionId,
    })).digest('hex');
    let captured: Awaited<ReturnType<typeof captureDeliveryFile>>;
    return this.mutateStandaloneRun(input, async (current, files) => {
      const previous = current.operations.find((operation) => operation.operationId === input.operationId);
      if (previous) {
        const owner = current.workItems.find(entry => entry.id === input.workItemId);
        if (previous.kind !== 'submit' || previous.workItemId !== input.workItemId
          || previous.payloadHash !== requestHash || !isDeepStrictEqual(previous.batchReceipt, input.batchReceipt)
          || previous.batchReceipt && owner?.claimOperationId !== input.claimOperationId) {
          throw new Error('协作操作 ID 与已有请求冲突');
        }
        return current;
      }
      const item = current.workItems.find((entry) => entry.id === input.workItemId);
      if (!item || item.status !== 'running' || item.claimOperationId !== input.claimOperationId) {
        throw new Error('交付工作项不属于当前执行租约');
      }
      if (current.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationMutationConflictError('独立协作账本版本已变更');
      }
      const attempt = item.workerAttempts?.at(-1);
      if (attempt?.confirmedAt && input.workerSessionId !== attempt.expectedSessionId) {
        throw new Error('Worker 交付与已确认会话不一致');
      }
      const dispatch = isBatchDispatcher(current, item.id);
      if (!dispatch && input.batchReceipt !== undefined) throw new Error('仅分发节点可以提交清单');
      const batchReceipt = dispatch ? acceptBatchSubmission(current, item, input, this.clock()) : undefined;
      const artifactRoot = path.join(getAgentCollaborationRunDirectory(input.definitionId, input.runId, this.dataRoot), 'artifacts');
      const checked = files?.get(item.id);
      if (batchReceipt && !checked) throw new Error('分发清单缺少已核对的交付证据');
      const check = checked
        ? (item.requiresHitl ? checked.result : await checked.publish())
        : !item.artifactPath && !input.evidenceText?.trim()
          ? { status: 'rework' as const, reason: '缺少可审阅的交付证据' }
          : await checkSubmittedDelivery(item, artifactRoot);
      const artifact = check.status !== 'rework' ? captured?.file : undefined;
      const evidenceText = deliverySummary(item, input.evidenceText ?? '', artifact);
      let evidenceRef = item.artifactPath ?? '';
      let evidenceHash = '';
      if (batchReceipt) {
        ({ evidenceRef, evidenceHash } = batchWorkerReceipt(batchReceipt));
      } else if (evidenceText.trim()) {
        if (evidenceText.length > 100_000) throw new Error('交付证据过长');
        evidenceRef = deliveryEvidenceRef(item.deliveryId, input.operationId);
        await writeStandaloneEvidence(this.dataRoot, input.definitionId, input.runId, evidenceRef, evidenceText);
        evidenceHash = createHash('sha256').update(evidenceText).digest('hex');
      }
      if (!batchReceipt && check.status !== 'rework' && item.artifactPath && !artifact
        && (!evidenceHash || item.criteria.some(c => c.check === 'artifact_exists'))) {
        throw new Error('交付文件已变更');
      }
      if (!evidenceHash && artifact) evidenceHash = artifact.digest;
      const status: StandaloneWorkItemState['status'] = check.status === 'accepted'
        ? 'completed' : check.status === 'pending_hitl' ? 'waiting_hitl' : 'revision';
      const now = this.now();
      const nextItems = current.workItems.map((entry) => entry.id === item.id ? {
          ...entry, status, revision: entry.revision + 1,
          approvalReceipt: undefined,
          machineReceipt: { operationId: input.operationId, status: check.status,
            checkedAt: now, reason: check.status === 'rework' ? check.reason : undefined },
          workerReceipt: evidenceRef && evidenceHash ? {
            sessionId: input.workerSessionId, evidenceRef, evidenceHash,
          } : undefined,
          leaseExpiresAt: undefined,
        } : entry);
      const next: StandaloneRunLedger = {
        ...current, revision: current.revision + 1,
        status: nextItems.every((entry) => entry.status === 'completed') ? 'completed' : 'running',
        workItems: nextItems,
        operations: [...current.operations, { operationId: input.operationId, kind: 'submit',
          workItemId: item.id, payloadHash: requestHash, recordedAt: now,
          ...(artifact ? { artifact: { ...artifact, evidenceHash } } : {}),
          ...(batchDependencies(current, item).length ? { handoffOutcome: status } : {}),
          ...(batchReceipt ? { batchReceipt } : {}) }],
      };
      const committed = batchReceipt && status === 'completed'
        ? materializeAcceptedBatch(next, item.id, batchReceipt) : next;
      if (artifact) await captured!.recheck();
      await this.replaceStandaloneRunLedger(committed, undefined, batchReceipt && isPathCollection(item.artifactPath) ? () => {
        if (!item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) <= this.clock().getTime()) {
          throw new Error('路径交付已失去当前执行权');
        }
      } : undefined);
      return committed;
    }, async (before, files, binding) => {
      if (before.operations.some(op => op.operationId === input.operationId)) return;
      const item = before.workItems.find(entry => entry.id === input.workItemId);
      if (!item || item.status !== 'running' || item.claimOperationId !== input.claimOperationId) return;
      if (!isBatchDispatcher(before, input.workItemId)) {
        if (item.artifactPath && before.revision === input.expectedRunRevision && item.revision === input.expectedWorkItemRevision) {
          captured = await captureDeliveryFile(this.dataRoot, before, item);
        }
        return;
      }
      if (before.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationMutationConflictError('独立协作账本版本已变更');
      }
      const receipt = acceptBatchSubmission(before, item, input, this.clock(), binding.boardRequest?.attachments);
      verifyBoardManifest(receipt, binding.boardRequest?.attachments, item.artifactPath);
      // Only the live, confirmed attempt can issue this receipt. Host reauthorization reads the
      // committed ledger, so it applies on decision and replay, never before first publication.
      if (isPathCollection(item.artifactPath)) await this.checkPathUploads(binding, item);
      files.set(item.id, await checkBatchFiles(this.dataRoot, input.definitionId, { item, receipt }, { create: true }));
    }, 'submit');
  }

  async recordStandaloneWorkerFailure(input: {
    definitionId: string; runId: string; workItemId: string; claimOperationId: string;
    operationId: string; reason: string;
    expectedRunRevision: number; expectedWorkItemRevision: number;
  }): Promise<StandaloneRunLedger> {
    identifier(input.operationId, 'operationId');
    const reason = input.reason.trim().slice(0, 2_000);
    nonEmpty(reason, 'reason');
    const requestHash = workerFailureHash(input.claimOperationId, reason);
    return this.mutateStandaloneRun(input, async (current) => {
      const previous = current.operations.find((operation) => operation.operationId === input.operationId);
      if (previous) {
        if (previous.kind !== 'failure' || previous.workItemId !== input.workItemId
          || previous.payloadHash !== requestHash) throw new Error('协作操作 ID 与已有请求冲突');
        return current;
      }
      const item = current.workItems.find((entry) => entry.id === input.workItemId);
      if (!item || item.status !== 'running' || item.claimOperationId !== input.claimOperationId) {
        throw new Error('交付工作项不属于当前执行租约');
      }
      if (current.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationMutationConflictError('独立协作账本版本已变更');
      }
      const now = this.now();
      const next: StandaloneRunLedger = {
        ...current, revision: current.revision + 1,
        workItems: current.workItems.map((entry) => entry.id === item.id ? {
          ...entry, status: 'revision' as const, revision: entry.revision + 1,
          leaseExpiresAt: undefined, failureReason: reason,
          workerAttempts: entry.workerAttempts?.map((attempt) => attempt.claimOperationId === input.claimOperationId
            ? { ...attempt, failureReason: reason } : attempt),
        } : entry),
        operations: [...current.operations, { operationId: input.operationId, kind: 'failure',
          workItemId: item.id, payloadHash: requestHash, recordedAt: now }],
      };
      await this.replaceStandaloneRunLedger(next);
      return next;
    });
  }

  async decideStandaloneDelivery(input: {
    definitionId: string; runId: string; workItemId: string;
    operationId: string; payloadHash: string; approverName: string;
    decision: 'approve' | 'reject' | 'revise'; note?: string;
    expectedRunRevision: number; expectedWorkItemRevision: number;
  }): Promise<StandaloneRunLedger> {
    input = { ...input };
    identifier(input.operationId, 'operationId');
    nonEmpty(input.payloadHash, 'payloadHash');
    const ordinaryHash = createHash('sha256').update(JSON.stringify({
      payloadHash: input.payloadHash, approverName: input.approverName,
      decision: input.decision, note: input.note,
    })).digest('hex');
    let reviewed: Awaited<ReturnType<typeof verifyDeliveryFile>> | undefined;
    return this.mutateStandaloneRun(input, async (current, files) => {
      const item = current.workItems.find(entry => entry.id === input.workItemId);
      const dispatch = isBatchDispatcher(current, input.workItemId);
      const receipt = dispatch ? current.operations.find(op => op.operationId === item?.machineReceipt?.operationId)?.batchReceipt
        : undefined;
      const batchDecision = { decision: input.decision, note: input.note, payloadHash: input.payloadHash };
      const evidenceHash = item?.batch ? item.workerReceipt?.evidenceHash : receipt?.evidenceHash;
      const requestHash = evidenceHash ? batchDecisionHash(batchDecision, input.approverName, evidenceHash) : ordinaryHash;
      const previous = current.operations.find((operation) => operation.operationId === input.operationId);
      if (previous) {
        if (previous.kind !== 'decision' || previous.workItemId !== input.workItemId
          || previous.payloadHash !== requestHash) throw new Error('协作操作 ID 与已有请求冲突');
        return current;
      }
      if (!item || item.status !== 'waiting_hitl' || item.machineReceipt?.status !== 'pending_hitl') {
        throw new Error('交付工作项不在待人工验收状态');
      }
      if (item.approverName !== input.approverName) throw new Error('当前用户不是指定审批人');
      if (current.revision !== input.expectedRunRevision || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationMutationConflictError('独立协作账本版本已变更');
      }
      if (item.batch && (!evidenceHash || input.payloadHash !== standaloneBatchDecisionPayloadHash(input, evidenceHash))) {
        throw new CollaborationMutationConflictError('整批验收证据已变更，请重新核对');
      }
      if (dispatch || item.batch) {
        const checked = files?.get(item.id);
        if (!checked || !evidenceHash || !['approve', 'reject', 'revise'].includes(input.decision)) {
          throw new Error('分发清单缺少有效验收证据');
        }
        if (input.decision === 'approve') await checked.publish();
      }
      const now = this.now();
      const nextItems = current.workItems.map((entry) => entry.id === item.id ? {
        ...entry, status: input.decision === 'approve' ? 'completed' as const : 'revision' as const,
        revision: entry.revision + 1,
        approvalReceipt: { operationId: input.operationId, decision: input.decision,
          approverName: input.approverName, decidedAt: now, note: input.note },
      } : entry);
      const next: StandaloneRunLedger = {
        ...current, revision: current.revision + 1,
        status: nextItems.every((entry) => entry.status === 'completed') ? 'completed' : 'running',
        workItems: nextItems,
        operations: [...current.operations, { operationId: input.operationId, kind: 'decision',
          workItemId: item.id, payloadHash: requestHash, recordedAt: now,
          ...(batchDependencies(current, item).length ? {
            handoffOutcome: input.decision === 'approve' ? 'completed' as const : 'revision' as const,
          } : {}),
          ...(evidenceHash ? { batchDecision } : {}) }],
      };
      const committed = receipt && input.decision === 'approve'
        ? materializeAcceptedBatch(next, item.id, receipt) : next;
      await reviewed?.recheck();
      await this.replaceStandaloneRunLedger(committed);
      return committed;
    }, async before => {
      const item = before.workItems.find(entry => entry.id === input.workItemId);
      if (input.decision === 'approve' && item?.status === 'waiting_hitl' && input.approverName === item.approverName
        && before.revision === input.expectedRunRevision && item.revision === input.expectedWorkItemRevision
        && currentDeliveryFile(before, item)) {
        reviewed = await verifyDeliveryFile(this.dataRoot, before, item);
      }
    }, 'decision');
  }

  async start(input: StartCollaborationRunInput): Promise<CollaborationRunSnapshot> {
    for (const [field, value] of Object.entries(input)) {
      if (typeof value === 'string') identifier(value, field);
    }
    if (!Number.isInteger(input.taskRevision) || input.taskRevision < 0) {
      throw new TypeError('taskRevision must be a non-negative integer');
    }
    const published = await this.contractPort.load(input);
    if (!published) throw new Error('Execution contract not found');
    if (published.revocation) throw new Error('Execution contract is revoked');
    const { contract } = published;
    if (
      contract.projectId !== input.projectId
      || contract.solutionId !== input.solutionId
      || contract.solutionVersion !== input.solutionVersion
    ) {
      throw new Error('Execution contract reference does not match the request');
    }
    if (contract.status !== 'approved') {
      throw new Error('Execution contract is not approved');
    }
    if (contract.contractId !== input.executionContractId) {
      throw new Error('Execution contract ID does not match the task binding');
    }
    if (contract.contractHash !== input.contractHash) {
      throw new Error('Execution contract hash does not match the task binding');
    }
    assertIntegrity(await this.contractPort.verifyIntegrity(contract));
    const timestamp = this.now();
    const runId = `run-${randomUUID()}`;
    const binding: SolutionTaskBinding = {
      parentTaskId: input.parentTaskId,
      parentStepId: input.parentStepId,
      runId,
      solutionId: contract.solutionId,
      solutionVersion: contract.solutionVersion,
      executionContractId: contract.contractId,
      contractHash: contract.contractHash,
      taskRevision: input.taskRevision,
      parentSessionId: input.parentSessionId,
    };
    const entryDesignNodeId = input.entryDesignNodeId
      ?? contract.topology.nodes.find((node) =>
        !contract.topology.edges.some((edge) => edge.toNodeId === node.id)
      )?.id;
    const snapshot: CollaborationRunSnapshot = {
      runId,
      projectId: input.projectId,
      binding,
      contract,
      workItems: createWorkItems(
        contract,
        binding,
        input.inputRefs,
        [entryDesignNodeId].filter(
          (nodeId): nodeId is string => Boolean(nodeId),
        ),
        true,
      ),
      status: 'running',
      revision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const filePath = this.runPath(input.projectId, runId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8');
    try {
      await fs.link(temporary, filePath);
    } finally {
      await fs.unlink(temporary).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
    return snapshot;
  }

  async inspect(runId: string): Promise<CollaborationRunSnapshot> {
    identifier(runId, 'runId');
    return this.readRun(runId);
  }

  async findByTask(
    projectId: string,
    parentTaskId: string,
    parentSessionId?: string,
  ): Promise<CollaborationRunSnapshot | null> {
    identifier(projectId, 'projectId');
    identifier(parentTaskId, 'parentTaskId');
    if (parentSessionId) identifier(parentSessionId, 'parentSessionId');
    let files: Dirent[];
    try {
      files = await fs.readdir(
        path.join(this.dataRoot, 'projects', projectId, 'collaboration-runs'),
        { withFileTypes: true },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const matches = await Promise.all(files
      .filter((file) => file.isFile() && file.name.endsWith('.json'))
      .map(async (file) => {
        const snapshot = ops.normalizeSnapshot(JSON.parse(
          await fs.readFile(path.join(
            this.dataRoot,
            'projects',
            projectId,
            'collaboration-runs',
            file.name,
          ), 'utf8'),
        ) as CollaborationRunSnapshot);
        if (snapshot.projectId !== projectId) {
          throw new Error('Collaboration run crossed project scope');
        }
        assertIntegrity(await this.contractPort.verifyIntegrity(snapshot.contract));
        return snapshot.binding.parentTaskId === parentTaskId
          && (!parentSessionId || snapshot.binding.parentSessionId === parentSessionId)
          ? snapshot
          : null;
      }));
    const runs = matches.filter(
      (snapshot): snapshot is CollaborationRunSnapshot => Boolean(snapshot),
    );
    if (runs.length > 1) {
      throw new Error('Multiple collaboration runs match one project task');
    }
    return runs[0] ?? null;
  }

  async listWorkItemHandoffCandidates(
    input: ListWorkItemHandoffCandidatesInput,
  ): Promise<readonly WorkItemHandoffCandidate[]> {
    identifier(input.projectId, 'projectId');
    identifier(input.runId, 'runId');
    identifier(input.workItemId, 'workItemId');
    const snapshot = await this.readRun(input.runId);
    if (snapshot.projectId !== input.projectId) {
      throw new CollaborationWorkItemHandoffError(
        'HANDOFF_SCOPE_MISMATCH',
        'The run does not belong to the requested project',
      );
    }
    const item = ops.item(snapshot, input.workItemId);
    return ops.handoffCandidates(snapshot, item);
  }

  async handoffWorkItem(input: WorkItemHandoffInput): Promise<WorkItemHandoffResult> {
    identifier(input.projectId, 'projectId');
    identifier(input.runId, 'runId');
    identifier(input.workItemId, 'workItemId');
    identifier(input.targetAgentId, 'targetAgentId');
    identifier(input.requestId, 'requestId');
    for (const [field, value] of Object.entries({
      expectedRunRevision: input.expectedRunRevision,
      expectedWorkItemRevision: input.expectedWorkItemRevision,
      expectedLeaseEpoch: input.expectedLeaseEpoch,
    })) {
      if (!Number.isInteger(value) || value < 0) {
        throw new TypeError(`${field} must be a non-negative integer`);
      }
    }
    const snapshot = await this.mutate(input.runId, (current) => {
      if (current.projectId !== input.projectId) {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_SCOPE_MISMATCH',
          'The run does not belong to the requested project',
        );
      }
      const recorded = current.workItems.flatMap(
        (candidate) => candidate.handoffReceipts ?? [],
      ).find((receipt) => receipt.requestId === input.requestId);
      if (recorded) {
        if (recorded.projectId !== input.projectId || recorded.runId !== input.runId
          || recorded.workItemId !== input.workItemId
          || recorded.assignedAgentId !== input.targetAgentId
          || recorded.runRevisionBefore !== input.expectedRunRevision
          || recorded.workItemRevisionBefore !== input.expectedWorkItemRevision
          || recorded.leaseEpochBefore !== input.expectedLeaseEpoch) {
          throw new CollaborationWorkItemHandoffError(
            'HANDOFF_REQUEST_ID_CONFLICT',
            'The handoff requestId was already used with different input',
          );
        }
        return current;
      }
      if (current.terminalStatus || current.status === 'canceled') {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_TERMINAL',
          'A terminal collaboration run cannot be handed off',
        );
      }
      const item = ops.item(current, input.workItemId);
      if (current.revision !== input.expectedRunRevision
        || item.revision !== input.expectedWorkItemRevision) {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_REVISION_CONFLICT',
          'The Run or WorkItem revision changed before handoff',
        );
      }
      if (item.leaseEpoch !== input.expectedLeaseEpoch) {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_LEASE_CONFLICT',
          'The WorkItem lease epoch changed before handoff',
        );
      }
      if (item.status === 'completed' || item.status === 'reported') {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_TERMINAL',
          'A terminal WorkItem cannot be handed off',
        );
      }
      if (item.assignedAgentId === input.targetAgentId) {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_TARGET_UNCHANGED',
          'The target Agent already owns this WorkItem',
        );
      }
      const authorized = ops.handoffCandidates(current, item)
        .some(({ agentId }) => agentId === input.targetAgentId);
      if (!authorized) {
        throw new CollaborationWorkItemHandoffError(
          'HANDOFF_TARGET_UNAUTHORIZED',
          'The target Agent is not authorized by the frozen contract',
        );
      }
      const timestamp = this.now();
      const leaseEpochAfter = item.leaseEpoch + 1;
      const workItemRevisionAfter = item.revision + 1;
      const runRevisionAfter = current.revision + 1;
      const receiptBase = {
        version: 1 as const,
        requestId: input.requestId,
        projectId: input.projectId,
        runId: input.runId,
        workItemId: input.workItemId,
        previousAgentId: item.assignedAgentId,
        assignedAgentId: input.targetAgentId,
        runRevisionBefore: current.revision,
        runRevisionAfter,
        workItemRevisionBefore: item.revision,
        workItemRevisionAfter,
        leaseEpochBefore: item.leaseEpoch,
        leaseEpochAfter,
        unknownExternalResults: 'manual_review' as const,
        acceptedAt: timestamp,
      };
      const receipt: WorkItemHandoffReceipt = {
        ...receiptBase,
        receiptId: `handoff:${createHash('sha256')
          .update(JSON.stringify(receiptBase))
          .digest('hex')}`,
      };
      const active = item.attempts.at(-1);
      const attempts = !active || TERMINAL_ATTEMPT_STATUSES.has(active.status)
        ? item.attempts
        : item.attempts.map((attempt) => attempt.attemptId === active.attemptId
          ? {
              ...attempt,
              status: 'blocked' as const,
              stageClaim: undefined,
              reason: 'AGENT_HANDOFF',
              updatedAt: timestamp,
            }
          : attempt);
      const nextItem: CollaborationWorkItem = {
        ...item,
        assignedAgentId: input.targetAgentId,
        status: 'assigned',
        revision: workItemRevisionAfter,
        leaseEpoch: leaseEpochAfter,
        attempts,
        handoffReceipts: [...(item.handoffReceipts ?? []), receipt],
      };
      return updateItem(current, nextItem, timestamp);
    });
    const receipt = snapshot.workItems.flatMap(
      (item) => item.handoffReceipts ?? [],
    ).find((candidate) => candidate.requestId === input.requestId);
    if (!receipt) {
      throw new CollaborationMutationConflictError(
        'The accepted handoff receipt is missing from the Run ledger',
      );
    }
    return { receipt: clone(receipt), snapshot };
  }

  async pause(runId: string): Promise<CollaborationRunSnapshot> {
    const snapshot = await this.transition(runId, 'paused', ['running']);
    await this.observers.get(runId)?.observer.stop();
    this.observers.delete(runId);
    return snapshot;
  }

  async resume(runId: string): Promise<CollaborationRunSnapshot> {
    return this.transition(runId, 'running', ['paused']);
  }

  async cancel(runId: string): Promise<CollaborationRunSnapshot> {
    const snapshot = await this.transition(runId, 'canceled', ['running', 'paused']);
    await this.observers.get(runId)?.observer.stop();
    this.observers.delete(runId);
    return snapshot;
  }

  async executeWorkItem(
    input: WorkItemExecutionRequest,
  ): Promise<CollaborationRunSnapshot> {
    identifier(input.runId, 'runId');
    identifier(input.workItemId, 'workItemId');
    identifier(input.requestId, 'requestId');
    nonEmpty(input.payloadHash, 'payloadHash');
    const attemptId = await runClaimAttempt(this.createCtx(), input);
    return this.advance(input.runId, input.workItemId, attemptId);
  }

  async recover(runId: string): Promise<CollaborationRunSnapshot> {
    identifier(runId, 'runId');
    let snapshot = await this.readRun(runId);
    if (snapshot.status !== 'running') return snapshot;
    for (const item of snapshot.workItems) {
      const attempt = item.attempts.at(-1);
      if (!attempt || TERMINAL_ATTEMPT_STATUSES.has(attempt.status)) continue;
      snapshot = await this.advance(runId, item.id, attempt.attemptId);
      if (snapshot.status !== 'running') break;
    }
    return snapshot;
  }

  /** Materialize only the next topology wave after every predecessor completes. */
  async materializeReadyWorkItems(runId: string): Promise<CollaborationRunSnapshot> {
    identifier(runId, 'runId');
    return this.mutate(runId, (current) => {
      if (current.status === 'canceled' || current.status === 'paused'
        || current.terminalStatus === 'failed') return current;

      const existingNodeIds = new Set(
        current.workItems.map(({ designNodeId }) => designNodeId),
      );
      const completedNodeIds = new Set(current.workItems
        .filter(({ status }) => status === 'completed')
        .map(({ designNodeId }) => designNodeId));
      const readyNodeIds = current.contract.topology.nodes
        .filter(({ id }) => !existingNodeIds.has(id))
        .filter(({ id }) => {
          const incoming = current.contract.topology.edges.filter(
            (edge) => edge.toNodeId === id,
          );
          return incoming.length > 0
            && incoming.every((edge) => completedNodeIds.has(edge.fromNodeId));
        })
        .map(({ id }) => id);
      // A previous host may have persisted the last WorkItem completion before
      // the run-level terminal projection was written. Re-aggregate even when
      // there is no next wave so recovery deterministically closes such runs.
      if (readyNodeIds.length === 0) {
        const aggregated = aggregateRun(current);
        if (aggregated.terminalStatus === current.terminalStatus
          && aggregated.status === current.status) return current;
        return {
          ...aggregated,
          revision: current.revision + 1,
          updatedAt: this.now(),
        };
      }

      return aggregateRun({
        ...current,
        workItems: [
          ...current.workItems,
          ...createWorkItems(
            current.contract,
            current.binding,
            [],
            readyNodeIds,
          ),
        ],
        status: 'running',
        terminalStatus: undefined,
        failureReason: undefined,
        revision: current.revision + 1,
        updatedAt: this.now(),
      });
    });
  }

  async resolveHitl(
    input: ResolveWorkItemHitlInput,
  ): Promise<CollaborationRunSnapshot> {
    identifier(input.runId, 'runId');
    identifier(input.requestId, 'requestId');
    identifier(input.attemptId, 'attemptId');
    identifier(input.decisionRef, 'decisionRef');
    if (input.decision === 'edit') {
      nonEmpty(input.editedPayloadHash ?? '', 'editedPayloadHash');
    }
    const snapshot = await this.mutate(input.runId, (current) => {
      const located = ops.findHitl(current, input.requestId);
      const { item, attempt, request } = located;
      if (
        attempt.attemptId !== input.attemptId
        || attempt.leaseEpoch !== input.leaseEpoch
        || item.leaseEpoch !== input.leaseEpoch
      ) {
        throw new Error('Stale HITL lease epoch');
      }
      if (request.status === 'resolved') {
        if (
          request.decision !== input.decision
          || request.decisionRef !== input.decisionRef
          || request.editedPayloadHash !== input.editedPayloadHash
        ) {
          throw new Error('HITL decision conflicts with recorded decision');
        }
        return current;
      }
      ops.assertRunning(current);
      const timestamp = this.now();
      const resolved: WorkItemHitlRequest = {
        ...request,
        status: 'resolved',
        decision: input.decision,
        decisionRef: input.decisionRef,
        editedPayloadHash: input.editedPayloadHash,
        updatedAt: timestamp,
      };
      let attemptStatus: AttemptStatus;
      let itemStatus: WorkItemStatus;
      if (input.decision === 'approve') {
        if (request.trigger === 'before_execution') {
          attemptStatus = 'ready';
          itemStatus = 'running';
        } else if (request.trigger === 'after_verification') {
          attemptStatus = 'outcome_pending';
          itemStatus = 'verifying';
        } else {
          attemptStatus = 'revision';
          itemStatus = 'revision';
        }
      } else if (
        input.decision === 'edit'
        || (
          input.decision === 'reject'
          && request.trigger === 'after_verification'
        )
      ) {
        attemptStatus = 'revision';
        itemStatus = 'revision';
      } else {
        attemptStatus = 'failed';
        itemStatus = 'failed';
      }
      const nextAttempt: WorkItemAttempt = {
        ...attempt,
        status: attemptStatus,
        payloadHash: input.editedPayloadHash ?? attempt.payloadHash,
        hitlRequests: (attempt.hitlRequests ?? []).map((candidate) =>
          candidate.requestId === resolved.requestId ? resolved : candidate
        ),
        updatedAt: timestamp,
        reason: input.decision === 'reject'
          ? request.trigger === 'after_verification'
            ? 'OUTPUT_ACCEPTANCE_REJECTED'
            : 'HITL_REJECTED'
          : attempt.reason,
      };
      const nextItem: CollaborationWorkItem = {
        ...item,
        status: itemStatus,
        revision: item.revision + 1,
        attempts: item.attempts.map((candidate) =>
          candidate.attemptId === attempt.attemptId ? nextAttempt : candidate
        ),
      };
      return updateItem(current, nextItem, timestamp);
    });
    if (input.decision === 'approve') {
      const located = ops.findHitl(snapshot, input.requestId);
      if (located.request.trigger !== 'on_failure') {
        return this.advance(input.runId, located.item.id, located.attempt.attemptId);
      }
    }
    return snapshot;
  }

  async recordWorkerReceipt(
    runId: string,
    workItemId: string,
    attemptId: string,
    leaseEpoch: number,
    receipt: WorkerReceipt,
  ): Promise<CollaborationRunSnapshot> {
    return runCommitAttemptStage(
      this.createCtx(),
      runId,
      workItemId,
      attemptId,
      leaseEpoch,
      undefined,
      (attempt) => {
        ops.assertWorkerReceipt(receipt);
        return {
          ...attempt,
          status: 'worker_received',
          workerReceipt: receipt,
          stageClaim: undefined,
        };
      },
      'running',
    );
  }

  async reconcileAcceptedOutput(
    input: AcceptedExternalOutputInput,
  ): Promise<AcceptedExternalOutputResult> {
    let recovered = false;
    let snapshot = await this.mutate(input.runId, (current) => {
      if (current.projectId !== input.projectId) {
        throw new CollaborationReconciliationError(
          'WORK_ITEM_SCOPE_MISMATCH',
          'The run does not belong to the requested project',
        );
      }
      const item = ops.item(current, input.workItemId);
      let attempt = item.attempts.find(
        (candidate) => candidate.attemptId === input.attemptId,
      );
      if (attempt) {
        recovered = true;
        if (
          attempt.leaseEpoch !== input.leaseEpoch
          || item.leaseEpoch !== input.leaseEpoch
        ) {
          throw new CollaborationReconciliationError(
            'OLD_LEASE_EPOCH',
            'The WorkItem lease epoch is no longer current',
          );
        }
        if (
          attempt.requestId !== input.requestId
          || attempt.payloadHash !== input.payloadHash
          || (
            attempt.workerReceipt
            && attempt.workerReceipt.receiptId !== input.workerReceipt.receiptId
          )
        ) {
          throw new CollaborationReconciliationError(
            'WORK_ITEM_SCOPE_MISMATCH',
            'The existing attempt does not match the accepted output',
          );
        }
        if (attempt.evidenceReceipt) return current;
      } else {
        if (item.revision !== input.expectedWorkItemRevision) {
          throw new CollaborationReconciliationError(
            'WORK_ITEM_REVISION_CONFLICT',
            'The WorkItem revision changed before reconciliation',
          );
        }
        ops.assertRunning(current);
        if (input.leaseEpoch !== item.leaseEpoch + 1) {
          throw new CollaborationReconciliationError(
            'OLD_LEASE_EPOCH',
            'The WorkItem lease epoch is stale or skips the current fence',
          );
        }
        const timestamp = this.now();
        attempt = {
          attemptId: input.attemptId,
          leaseEpoch: input.leaseEpoch,
          requestId: input.requestId,
          payloadHash: input.payloadHash,
          status: 'evidence_pending',
          createdAt: timestamp,
          updatedAt: timestamp,
          readinessReceipt: {
            receiptId: `${input.requestId}:external-readiness`,
            status: 'ready',
            checkedAt: timestamp,
            inputRefs: item.inputRefs,
            grantedPermissions: current.contract.permissions.allowed,
            targetAvailable: true,
          },
          workerReceipt: input.workerReceipt,
          verifierResult: input.verifierResult,
          outcomeReceipt: input.outcomeReceipt ?? {
            receiptId: `${input.requestId}:external-outcome`,
            status: 'accepted',
            operationRef: input.workerReceipt.receiptId,
            contentHash: input.workerReceipt.outputHash,
          },
        };
        const nextItem: CollaborationWorkItem = {
          ...item,
          status: 'verifying',
          revision: item.revision + 1,
          leaseEpoch: input.leaseEpoch,
          attempts: [...item.attempts, attempt],
        };
        return updateItem(current, nextItem, timestamp);
      }
      const timestamp = this.now();
      const mergedAttempt: WorkItemAttempt = {
        ...attempt,
        status: 'evidence_pending',
        workerReceipt: attempt.workerReceipt ?? input.workerReceipt,
        verifierResult: attempt.verifierResult ?? input.verifierResult,
        outcomeReceipt: attempt.outcomeReceipt ?? input.outcomeReceipt ?? {
          receiptId: `${input.requestId}:external-outcome`,
          status: 'accepted',
          operationRef: input.workerReceipt.receiptId,
          contentHash: input.workerReceipt.outputHash,
        },
        updatedAt: timestamp,
      };
      const nextItem: CollaborationWorkItem = {
        ...item,
        status: 'verifying',
        revision: item.revision + 1,
        attempts: item.attempts.map((candidate) =>
          candidate.attemptId === mergedAttempt.attemptId
            ? mergedAttempt
            : candidate
        ),
      };
      return updateItem(current, nextItem, timestamp);
    });

    const item = ops.item(snapshot, input.workItemId);
    const attempt = ops.attempt(item, input.attemptId);
    if (!attempt.evidenceReceipt) {
      if (!this.dependencies.evidenceSink) {
        throw new CollaborationReconciliationError(
          'UNKNOWN_EXTERNAL_RECEIPT',
          'The Evidence sink is unavailable for accepted output reconciliation',
        );
      }
      const evidenceHash = ops.evidenceHash(snapshot, item, attempt);
      let evidence: EvidenceReceipt;
      try {
        evidence = await this.dependencies.evidenceSink.record({
          run: snapshot,
          workItem: item,
          attempt,
          executionKey: ops.executionKey(snapshot, item, attempt),
          idempotencyKey: `${input.requestId}:evidence`,
          workerReceipt: input.workerReceipt,
          verifierResult: input.verifierResult,
          outcomeReceipt: attempt.outcomeReceipt!,
          evidenceHash,
        });
      } catch {
        throw new CollaborationReconciliationError(
          'UNKNOWN_EXTERNAL_RECEIPT',
          'The Evidence result could not be proven; manual reconciliation is required',
        );
      }
      if (!evidence.receiptId || evidence.status !== 'accepted') {
        throw new CollaborationReconciliationError(
          'UNKNOWN_EXTERNAL_RECEIPT',
          'The Evidence result is unknown; manual reconciliation is required',
        );
      }
      snapshot = await runCommitEvidence(
        this.createCtx(),
        snapshot.runId,
        item.id,
        attempt.attemptId,
        attempt.leaseEpoch,
        evidence,
      );
    }
    const completed = ops.item(snapshot, input.workItemId);
    const completedAttempt = ops.attempt(completed, input.attemptId);
    return {
      status: recovered ? 'recovered' : 'accepted',
      snapshot,
      workItemRevision: completed.revision,
      evidenceRevision:
        completedAttempt.evidenceReceipt?.revision ?? completed.revision,
    };
  }

  private transition(
    runId: string,
    status: CollaborationRunStatus,
    allowed: readonly CollaborationRunStatus[],
  ): Promise<CollaborationRunSnapshot> {
    return runTransition(this.createCtx(), runId, status, allowed);
  }

  private async advance(runId: string, workItemId: string, attemptId: string): Promise<CollaborationRunSnapshot> {
    let active = this.observers.get(runId);
    if (!active) {
      active = { observer: new RunObserver(this.dataRoot, this.hostId, () => this.readRun(runId)), users: 0 };
      this.observers.set(runId, active);
      active.observer.start();
    }
    active.users += 1;
    try {
      return await runAdvanceLedger(this.createCtx(), runId, workItemId, attemptId);
    } finally {
      active.users -= 1;
      if (active.users === 0) {
        await active.observer.stop();
        if (this.observers.get(runId) === active) this.observers.delete(runId);
      }
    }
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

export { FileCollaborationMutationLock } from './contract-execution-lock';
export {
  CollaborationReconciliationError,
  CollaborationMutationConflictError,
  CollaborationWorkItemHandoffError,
} from './contract-execution-shared';
export type {
  AcceptedExternalOutputInput,
  AcceptedExternalOutputResult,
  AttemptStatus,
  CollaborationExecutionDependencies,
  CollaborationExecutionPort,
  CollaborationMutationLockPort,
  CollaborationRunSnapshot,
  CollaborationRunStatus,
  CollaborationRunTerminalStatus,
  CollaborationWorkItem,
  EvidenceReceipt,
  EvidenceSubmissionInput,
  HitlDecision,
  HitlOpenInput,
  HitlTrigger,
  ListWorkItemHandoffCandidatesInput,
  OutcomeCommitInput,
  OutcomeReceipt,
  ResolveWorkItemHitlInput,
  SolutionTaskBinding,
  StartCollaborationRunInput,
  VerifierExecutionInput,
  VerifierResult,
  WorkItemAttempt,
  WorkItemExecutionRequest,
  WorkItemExecutionStage,
  WorkItemHandoffCandidate,
  WorkItemHandoffInput,
  WorkItemHandoffReceipt,
  WorkItemHandoffResult,
  WorkItemHitlPort,
  WorkItemHitlRequest,
  WorkItemOutcomePort,
  WorkItemReadinessInput,
  WorkItemReadinessPort,
  WorkItemReadinessReceipt,
  WorkItemReadinessResult,
  WorkItemStageClaim,
  WorkItemStatus,
  WorkItemUsage,
  WorkItemVerifierPort,
  WorkItemWorkerPort,
  WorkerExecutionInput,
  WorkerReceipt,
  WorkItemEvidenceSink,
} from './contract-execution-types';
