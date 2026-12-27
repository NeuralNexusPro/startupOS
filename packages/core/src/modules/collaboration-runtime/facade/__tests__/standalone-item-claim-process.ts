import { once } from 'node:events';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore, FileCollaborationMutationLock } from '../contract-execution';
import type { StandaloneItemClaimRequest } from '../standalone-item-claims';

type Request = { root: string; input: StandaloneItemClaimRequest; hold: boolean };

process.once('message', async ({ root, input, hold }: Request) => {
  try {
    const contracts = new SolutionExecutionContractStore(root);
    const lock = new FileCollaborationMutationLock(root, 125, 5);
    const store = new CollaborationExecutionStore({
      load: query => contracts.load(query), verifyIntegrity: async value => contracts.verifyIntegrity(value),
    }, root, {
      hostId: `process-${process.pid}`,
      mutationLock: {
        withLock: (key, mutate) => lock.withLock(key, async () => {
          if (hold) {
            const release = once(process, 'message');
            process.send?.('locked');
            await release;
          }
          return mutate();
        }),
      },
      standaloneBatchHost: {
        userId: 'default', toolName: 'prepare_drawings',
        authorize: async scope => ({
          scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings',
          listInputs: async () => { throw new Error('不得重新扫描'); },
        }),
      },
      standaloneItemHost: {
        userId: 'default', toolName: 'model', authorize: async () => null, isIsolatedTool: () => false,
      },
    });
    const result = await store.claimStandaloneItems(input);
    process.send?.({ pid: process.pid, claims: result.claims, revision: result.ledger.revision });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    process.disconnect();
  }
});
