import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { FileCollaborationMutationLock } from '../contract-execution';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';
import { StandaloneBoardHost } from '../standalone-board-host';

interface Input {
  root: string; definitionId: string; runId: string; inputRoot: string;
  files: { name: string; bytes: number }[];
}

process.once('message', async ({ root, definitionId, runId, inputRoot, files }: Input) => {
  const contracts = new SolutionExecutionContractStore(root);
  const lock = new FileCollaborationMutationLock(root);
  let barrier = 0;
  const calls: string[] = [];
  const errors: string[] = [];
  const host = new StandaloneBoardHost({
    load: query => contracts.load(query), verifyIntegrity: async value => contracts.verifyIntegrity(value),
  }, {
    root, capabilities: { supportsForEach: true },
    dependencies: {
      mutationLock: {
        async withLock(key, mutate) {
          // Both processes must have finished the same checks before the parent / claim CAS.
          if (++barrier <= 2) {
            const release = once(process, 'message');
            process.send?.(barrier);
            await release;
          }
          return lock.withLock(key, mutate);
        },
      },
      standaloneBatchHost: {
        userId: 'default', toolName: 'prepare_drawings',
        authorize: async scope => ({
          scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings',
          listInputs: async () => { throw new Error('不得重新扫描'); },
        }),
      },
      standaloneItemHost: {
        userId: 'default', toolName: 'prepare_drawings', isIsolatedTool: () => false,
        authorize: async (scope, purpose) => {
          const file = files[Number(scope.inputRef.slice('drawing-'.length))];
          if (scope.runId !== runId || !file || purpose !== 'read') return null;
          return { scope, inputRoot, relativePath: file.name, inputBytes: file.bytes };
        },
      },
    },
    ports: {
      resolveIdentity: async item => ({ entryType: 'agent', entryId: item.assignedAgentId, agentBaseDir: root }),
      worker: { async execute(request) {
        const sessionId = standaloneWorkerSessionId(request);
        calls.push(sessionId);
        await request.onSessionStarted!(sessionId);
        const { manifest } = request.upstreamArtifacts[0]!.collection!;
        await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), manifest.roundId, { flag: 'wx' });
        return { sessionId, evidenceText: manifest.roundId };
      } },
    },
    onError: (_, error) => { errors.push(String(error)); },
  });
  try {
    await host.advance({ definitionId, runId });
    await host.drain();
    process.send?.({ calls, errors });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    host.close();
    process.disconnect();
  }
});
