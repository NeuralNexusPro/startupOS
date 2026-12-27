import { isDeepStrictEqual } from 'node:util';

import { boardRequestId, isPathCollection, readBoardRequestIndex } from '@originos/core/lib/features/agent-collaboration';

import type { DesktopProofStorage } from './collaboration-standalone-recovery';
import type {
  StandaloneBatchReceipt, StandaloneBatchScope, StandaloneItemScope, StandaloneRunLedger, StandaloneWorkItemState,
} from '@originos/core/modules/collaboration-runtime/facade';

export interface FlowBatchDirectoryInfo {
  readonly definitionId: string;
  readonly definitionVersion: number;
  readonly runId: string;
  readonly dispatchDeliveryId: string;
  readonly dispatchAgentId: string;
  readonly itemAgentIds: readonly string[];
  readonly extensions: readonly string[];
  /** Number of subdirectory levels below the named directory. */
  readonly maxDepth: number;
  readonly maxInputs: number;
  readonly maxEntries: number;
  readonly maxFileBytes: number;
}

export interface FlowBatchInputOptions {
  root: string;
  storage: DesktopProofStorage;
  sessionTool: string;
  dispatchTool: string;
  confirmDirectory(directory: string, info: FlowBatchDirectoryInfo): Promise<boolean>;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('批次输入与执行来源不一致');
}

/** A path dispatch never obtains a live manifest tool. Only its recorded host capture
 * can be replayed, even when the request text also looks like a local directory. */
function checkedTemplate(
  dispatch: StandaloneWorkItemState, scope: StandaloneBatchScope, receipt?: StandaloneBatchReceipt,
  parent?: StandaloneWorkItemState,
): string | undefined {
  const call = `paths-${scope.sessionId}`;
  if (!isPathCollection(dispatch.artifactPath)) {
    check(!receipt?.source.input.ref.startsWith('paths-') && scope.toolCallId !== call);
    return;
  }
  check(receipt && receipt.source.input.kind === 'directory' && receipt.source.input.ref.startsWith('paths-')
    && scope.toolCallId === call);
  const { input: _input, ...owner } = receipt.source;
  check(isDeepStrictEqual(scope, parent ? receipt.source : owner));
  if (parent) {
    check(dispatch.status === 'completed' && parent.dependsOn.length === 1 && parent.dependsOn[0] === dispatch.id
      && parent.batch?.submissionId === dispatch.machineReceipt?.operationId && parent.batch?.manifestDigest === receipt.manifestDigest);
  }
  return dispatch.artifactPath;
}

function checkItem(ledger: StandaloneRunLedger, parent: StandaloneWorkItemState, scope: StandaloneItemScope,
  purpose: 'execute' | 'submit' | 'read', sessionTool: string) {
  const batch = parent.batch;
  const row = batch?.items.find(item => item.itemId === scope.itemId);
  const entry = purpose === 'read'
    ? row?.workerAttempts?.find(attempt => attempt.attemptId === scope.attemptId)
    : row?.workerAttempts?.at(-1);
  check(parent.execution?.mode === 'forEach' && batch && row && entry?.confirmedAt
    && batch.batchId === scope.batchId && batch.manifestDigest === scope.manifestDigest
    && batch.source.input.kind === scope.input.kind && batch.source.input.ref === scope.input.ref
    && row.inputRef === scope.inputRef && row.sourceKey === scope.sourceKey && row.digest === scope.digest
    && entry.assignedAgentId === scope.assignedAgentId && entry.itemRevision === scope.itemRevision
    && entry.attemptId === scope.attemptId && entry.claimOperationId === scope.claimOperationId
    && entry.expectedSessionId === scope.sessionId && entry.toolName === sessionTool && scope.toolName === sessionTool
    && entry.executionMode === 'agent-session-v1' && scope.executionMode === entry.executionMode);
  if (entry.submission) {
    // Read a historical submission or recheck an idempotent replay only with the original receipt.
    check(purpose !== 'execute' && isDeepStrictEqual(scope, entry.submission.receipt.source));
  } else {
    check(entry === row.workerAttempts?.at(-1));
    if (purpose === 'execute') {
      check(!ledger.stopRequestedAt && row.status === 'running' && Date.parse(entry.leaseExpiresAt) > Date.now());
    }
    // Recovery can still inspect an unknown outcome. Core fences promotion under the ledger lock.
    if (purpose === 'submit') check(row.status === 'running' || row.status === 'unknown');
  }
  return batch.source;
}

async function openReader(root: string) {
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  const contracts = new SolutionExecutionContractStore(root);
  const store = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root);
  return { root, store };
}

/** Reuse only the read-only Core service. Each authorization needs a fresh verified snapshot. */
export function createFlowBatchReader() {
  let reader: ReturnType<typeof openReader> | undefined;
  return async (
    root: string, definitionId: string, runId: string, target?: Pick<StandaloneItemScope, 'workItemId' | 'itemId'>,
  ) => {
    const current = await (reader ??= openReader(root));
    check(current.root === root);
    return target
      ? current.store.inspectStandaloneItemWithBinding({ ...target, definitionId, runId }, 'current')
      : current.store.inspectStandaloneRunWithBinding(definitionId, runId, 'current');
  };
}

/** Query only the exact request. The public Core reader verifies the index digest, published plan,
 * ledger operations and manifest evidence without acquiring the mutation lock or dispatching a Worker. */
export async function resolveFlowBatchSource(
  root: string, options: FlowBatchInputOptions & { readFlow: ReturnType<typeof createFlowBatchReader> },
  scope: StandaloneBatchScope | StandaloneItemScope,
  purpose?: 'execute' | 'submit' | 'read',
) {
  const { runId, userId, workItemId, assignedAgentId } = scope;
  const prefix = 'run-board-';
  check(userId === 'default' && runId.startsWith(prefix) && options.sessionTool);
  const requestId = boardRequestId(runId.slice(prefix.length));
  const index = await readBoardRequestIndex(requestId, root);
  check(index?.runId === runId && (!('definitionId' in scope) || scope.definitionId === index.definitionId));
  if (purpose) check('itemId' in scope && scope.definitionId === index.definitionId);
  const target = purpose && 'itemId' in scope ? { workItemId, itemId: scope.itemId } : undefined;
  const { binding, ledger } = await options.readFlow(root, index.definitionId, runId, target);
  check(binding.boardRequest?.requestId === requestId && binding.definitionVersion === index.version);
  const step = ledger.workItems.find(item => item.id === workItemId);
  check(step && step.assignedAgentId === assignedAgentId);
  const dispatchScope = purpose && 'itemId' in scope
    ? checkItem(ledger, step, scope, purpose, options.sessionTool) : scope;
  const dispatch = ledger.workItems.find(item => item.id === dispatchScope.workItemId);
  const attempt = dispatch?.workerAttempts?.at(-1);
  const owner = ledger.operations.find(op => op.operationId === dispatchScope.claimOperationId)?.batchOwner;
  check(dispatch && dispatch.execution?.mode !== 'forEach' && dispatch.assignedAgentId === dispatchScope.assignedAgentId
    && attempt?.confirmedAt && !attempt.failureReason && attempt.expectedSessionId === dispatchScope.sessionId
    && attempt.attemptId === dispatchScope.attemptId && attempt.claimOperationId === dispatchScope.claimOperationId
    && owner?.userId === userId && owner.toolName === dispatchScope.toolName
    && options.dispatchTool === owner.toolName);
  const parents = ledger.workItems.filter(item => item.execution?.mode === 'forEach');
  const receivers = parents.filter(item => item.dependsOn.length === 1 && item.dependsOn[0] === dispatch.id);
  check(receivers.length);
  const receipt = ledger.operations.find(op => op.operationId === dispatch.machineReceipt?.operationId)?.batchReceipt;
  const template = checkedTemplate(dispatch, dispatchScope, receipt, purpose ? step : undefined);
  if (template) {
    // A different reader must not take over existing child attempts after a restart.
    for (const receiver of receivers) {
      for (const row of receiver.batch?.items ?? []) {
        check(row.workerAttempts?.every(entry =>
          entry.executionMode === 'agent-session-v1' && entry.toolName === options.sessionTool) !== false);
      }
    }
  }
  if (receipt) {
    check(receipt.source.toolCallId === dispatchScope.toolCallId);
  } else {
    check(!purpose && !ledger.stopRequestedAt && dispatch.status === 'running'
      && dispatch.leaseExpiresAt && Date.parse(dispatch.leaseExpiresAt) > Date.now());
  }
  return {
    binding, message: binding.boardRequest.message, dispatchScope, dispatchDeliveryId: dispatch.deliveryId, template,
    multipleSources: parents.some(item => item.dependsOn[0] !== dispatch.id),
    itemAgentIds: [...new Set(receivers.map(item => item.assignedAgentId))], receipt,
  };
}
