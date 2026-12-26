/** Run as a fresh Node process. A serialized receipt may replay only a trusted ledger submission. */
import { once } from 'node:events';
import { CollaborationExecutionStore, FileCollaborationMutationLock } from '../contract-execution';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';

type Submit = Parameters<CollaborationExecutionStore['submitStandaloneDelivery']>[0];
type Decision = Parameters<CollaborationExecutionStore['decideStandaloneDelivery']>[0];

process.once('message', async ({ root, submit, decision }: { root: string; submit: Submit; decision: Decision }) => {
  try {
    const contracts = new SolutionExecutionContractStore(root);
    const lock = new FileCollaborationMutationLock(root);
    let count = 0;
    const store = new CollaborationExecutionStore({
      load: input => contracts.load(input),
      verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
    }, root, { mutationLock: {
      async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
        // Make both processes finish verification before either is allowed to race for the file lock.
        if (++count <= 2) {
          process.send?.('waiting');
          await once(process, 'message');
        }
        return lock.withLock(key, operation);
      },
    }, standaloneBatchHost: {
      userId: 'default', toolName: 'prepare_drawings', authorize: async () => { throw new Error('不应重新扫描'); },
    } });
    await store.submitStandaloneDelivery(submit);
    const ledger = await store.decideStandaloneDelivery(decision);
    process.send?.({ pid: process.pid, ledger });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    process.disconnect();
  }
});
process.send?.('ready');
