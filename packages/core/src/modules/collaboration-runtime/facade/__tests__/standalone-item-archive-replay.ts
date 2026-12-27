/** No live Worker, directory scan, session ID or serialized tool result in the new process. */
import { createHash } from 'node:crypto';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import type { StandaloneItemLocator } from '../standalone-item-receipt';
import type { StandaloneItemGrant } from '../standalone-item-tool';

type Command = Omit<StandaloneItemGrant, 'scope'> & {
  root: string; query: StandaloneItemLocator; ref: string; userId: string; toolName: string;
};

process.once('message', async ({ root, query, ref, userId, toolName, ...grant }: Command) => {
  try {
    const contracts = new SolutionExecutionContractStore(root);
    const reader = new CollaborationExecutionStore({
      load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
    }, root, { standaloneItemAccess: {
      userId, toolName, authorize: async (scope, purpose) => purpose === 'read' && scope.itemId === query.itemId
        && scope.runId === query.runId && scope.attemptId === query.attemptId ? { ...grant, scope } : null,
    } });
    const view = await reader.readStandaloneItemResult(query);
    if (view.status !== 'available') throw new Error('回看失效');
    const digest = await reader.readStandaloneItemFile(query, ref, async data => {
      const sha = createHash('sha256');
      for await (const part of data) sha.update(part);
      return sha.digest('hex');
    });
    process.send?.({ digest, count: view.artifacts.length, current: view.current });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    process.disconnect();
  }
});
