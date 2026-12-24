/** 持锁写入一半后通过 IPC 等待放行，父进程可确定地在临界区内发起竞争。 */
import { once } from 'node:events';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { FileCollaborationMutationLock } from '../contract-execution-lock';

process.once('message', async ({ root, key }: { root: string; key: string }) => {
  try {
    await new FileCollaborationMutationLock(root).withLock(key, async () => {
      const ledger = path.join(root, 'ledger.json');
      await writeFile(ledger, '{"revision":');
      const resume = once(process, 'message');
      process.send?.('writing');
      const [action] = await resume;
      if (action === 'fail') {
        throw new Error('write failed');
      }
      await appendFile(ledger, '1}');
    });
    process.send?.('released');
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    process.disconnect();
  }
});
