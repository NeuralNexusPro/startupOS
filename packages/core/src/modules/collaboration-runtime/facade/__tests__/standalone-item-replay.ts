/** New process, no registered runtime, live tool capability or directory scan. */
import { createHash } from 'node:crypto';
import { isCapturedStandaloneItemReceipt } from '../standalone-agent-worker';
import { readStandaloneItemArtifact, type StandaloneItemGrant } from '../standalone-item-tool';
import type { StandaloneItemAttempt } from '../standalone-item-receipt';

interface ReadCommand {
  root: string;
  grant: StandaloneItemGrant;
  attempt: StandaloneItemAttempt;
  evidenceHash: string;
  receipt: unknown;
  ref: string;
}

process.once('message', async ({ root, grant, attempt, evidenceHash, receipt, ref }: ReadCommand) => {
  try {
    const host = {
      userId: attempt.userId, toolName: attempt.toolName,
      authorize: async () => grant,
    };
    const digest = await readStandaloneItemArtifact(root, host, receipt, attempt, evidenceHash, ref, async data => {
      const sha = createHash('sha256');
      for await (const part of data) sha.update(part);
      return sha.digest('hex');
    });
    process.send?.({ digest, captured: isCapturedStandaloneItemReceipt(receipt) });
  } catch (error) {
    process.send?.({ error: String(error) });
  } finally {
    process.disconnect();
  }
});
