import { mkdir, realpath } from 'node:fs/promises';
import { boardRequestId, type AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { getDataRoot } from '@originos/core/lib/paths';
import type { DesktopBatchOptions } from './collaboration-standalone-batch-ipc';
import { canProtectCompletions } from './collaboration-standalone-recovery';
import { validAgentDirectory } from './flow-batch-assets';
import { createFlowBatchTools, flowManifestToolName } from './flow-batch-tools';
import { createFlowBatchInputs, type FlowBatchInputOptions } from './local-batch-inputs';

const itemTool = 'flow_item_session_v1';
const desktopCapacity = 8;
type LocalBatchStartup = Pick<FlowBatchInputOptions, 'root' | 'storage' | 'confirmDirectory'>;

// Core validates the graph, published version, Agent registry and per-node concurrency. A dispatcher
// must be a normal Worker, since a forEach parent never starts a dispatch session of its own.
function permitsBatch({ deliveries }: AgentCollaborationDefinition) {
  const sources = new Set(deliveries.filter(d => d.execution?.mode !== 'forEach').map(d => d.id));
  return deliveries.every(d => validAgentDirectory(d.agentId) && (d.execution?.mode !== 'forEach'
    || d.dependsOn.length === 1 && sources.has(d.dependsOn[0]!)));
}

/** Main process only. No Agent, input directory or draft is opened while installing the host. */
export async function createLocalBatchHost(
  { root, storage, confirmDirectory }: LocalBatchStartup,
): Promise<DesktopBatchOptions | undefined> {
  const current = () => root === getDataRoot();
  if (!current() || !await canProtectCompletions(storage)) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (await realpath(root) !== root) return;
  const { StandaloneItemCapacity, readManagedItemSessionResult } =
    await import('@originos/core/modules/collaboration-runtime/facade');
  if (!current()) return;
  const inputs = createFlowBatchInputs({
    root, storage, confirmDirectory, sessionTool: itemTool, dispatchTool: flowManifestToolName,
  });
  const { standaloneBatchHost, standaloneItemHost, worker, resolveIdentity } = createFlowBatchTools({
    root, itemTool, current, authorizeBatch: inputs.authorizeBatch, authorizeItem: inputs.authorizeItem,
    readManagedItemSessionResult,
  });
  return {
    root, capacity: new StandaloneItemCapacity(desktopCapacity),
    capabilities: { supportsForEach: true, permitsBatch: definition => current() && permitsBatch(definition) },
    authorizeRun(target) {
      if (!current()) return false;
      if ('action' in target) return target.action === 'capabilities';
      // The IPC verifies the exact index and frozen binding. File access rechecks both on every use.
      try {
        return collaborationIdPattern.test(target.definitionId)
          && target.runId === 'run-board-' + boardRequestId(target.runId.slice('run-board-'.length));
      } catch { return false; }
    },
    dependencies: { standaloneBatchHost, standaloneItemHost },
    sessionReader: standaloneItemHost.readSessionResult,
    ports: { worker, resolveIdentity },
    onError: (_target, error) => console.warn('[CollaborationService] 批量执行异常', error instanceof Error ? error.name : 'Error'),
  };
}
