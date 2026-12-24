import { createHash } from 'node:crypto';
import {
  getPublishedAgentCollaboration, normalizeBoardRequest, prepareBoardRunBinding, readBoardRequestIndex,
  readAgentCollaborationRunBinding, type BoardAgents, type BoardLaunchRequest, type CollaborationExecutionCapabilities,
} from '../../../lib/features/agent-collaboration';
import { getDataRoot } from '../../../lib/paths';
import type { CollaborationExecutionStore } from './contract-execution';
import { FileCollaborationMutationLock } from './contract-execution-lock';
import { executeStandaloneWorkItem, type StandaloneRunExecutionPorts } from './standalone-run-executor';
import { assertStandaloneExecutionSupported, type StandaloneRunLedger } from './standalone-work-item-plan';

/** Accept one board message without waiting for any model call. */
export async function launchStandaloneBoardRun(
  store: CollaborationExecutionStore, request: BoardLaunchRequest, root = getDataRoot(), agents?: BoardAgents,
  capabilities?: CollaborationExecutionCapabilities,
): Promise<{ ledger: StandaloneRunLedger; replayed: boolean }> {
  const input = normalizeBoardRequest(request);
  // Reject before even opening the launch lock. Binding creation/recovery rechecks under lock.
  const published = await getPublishedAgentCollaboration(input.definitionId, input.version, root);
  if (published) assertStandaloneExecutionSupported(published.deliveries, capabilities);
  return new FileCollaborationMutationLock(root).withLock(`launch-${input.requestId}`, async () => {
    const { binding, replayed } = await prepareBoardRunBinding(input, root, agents, capabilities);
    const ledger = await store.createStandaloneRunLedger(binding.scope.definitionId, binding.runId, capabilities);
    return { ledger, replayed };
  });
}

/** Interrupted initialization is resumed only by resubmitting the same request, never by reading it. */
export async function findStandaloneBoardRun(
  store: CollaborationExecutionStore, requestId: string, root = getDataRoot(),
): Promise<StandaloneRunLedger | null> {
  const index = await readBoardRequestIndex(requestId, root);
  if (!index || !await readAgentCollaborationRunBinding(index.definitionId, index.runId, root)) return null;
  try { return await store.inspectStandaloneRun(index.definitionId, index.runId); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Drive only unattempted, ready work. Failure, rework and lease recovery require explicit intervention. */
export async function advanceStandaloneBoardRun(
  store: CollaborationExecutionStore, input: { definitionId: string; runId: string },
  root = getDataRoot(), ports?: StandaloneRunExecutionPorts, shutdown = store.standaloneShutdown,
): Promise<StandaloneRunLedger> {
  const { definitionId, runId } = input;
  while (true) {
    const { binding, ledger } = await store.inspectStandaloneRunForExecution(definitionId, runId);
    if (!binding.boardRequest) throw new Error('仅看板发起的任务支持自动推进');
    if (shutdown?.aborted || ledger.stopRequestedAt !== undefined) return ledger;
    const done = new Set(ledger.workItems.filter((item) => item.status === 'completed').map((item) => item.id));
    const ready = ledger.workItems.find((item) => item.execution?.mode !== 'forEach'
      && item.status === 'pending' && item.dependsOn.every((id) => done.has(id)));
    if (!ready) return ledger;
    const operationId = `advance-${createHash('sha256').update(JSON.stringify([runId, ready.id, ready.revision])).digest('hex')}`;
    try {
      const after = await executeStandaloneWorkItem(store, {
        definitionId, runId, workItemId: ready.id, operationId, pendingRevision: ready.revision,
      }, root, ports, shutdown);
      if (shutdown?.aborted) return after;
      if (after.revision === ledger.revision) throw new Error('协作任务未推进，请核对执行记录');
    } catch (error) {
      const current = await store.inspectStandaloneRun(definitionId, runId);
      if (shutdown?.aborted && error === shutdown.reason) return current;
      // A failed delivery is recorded as revision. Continue other independent branches.
      if (current.revision === ledger.revision) throw error;
    }
  }
}
