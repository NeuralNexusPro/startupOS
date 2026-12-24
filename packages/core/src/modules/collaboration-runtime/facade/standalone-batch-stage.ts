import { createHash } from 'node:crypto';

import type { StandaloneBatchItem, StandaloneRunLedger } from './standalone-work-item-plan';

export type StandaloneBatchProgressCounts = Readonly<Record<'total' | StandaloneBatchItem['status'], number>>;

/** Public metadata only. Counts on the same snapshot cover the entire batch, even on an empty delta. */
export interface StandaloneBatchStage {
  readonly roundId: string;
  readonly stopped: boolean;
  readonly issues: readonly {
    readonly itemId: string;
    readonly ordinal: number;
    readonly status: 'needs_input' | 'failed' | 'canceled';
  }[];
}

/** Use only after replay has verified the manifest order, attempts, exit proofs and submission hashes. */
export function summarizeStandaloneBatch(
  ledger: StandaloneRunLedger, workItemId: string,
): { counts: StandaloneBatchProgressCounts; stage?: StandaloneBatchStage } | undefined {
  const parent = ledger.workItems.find(item => item.id === workItemId);
  const batch = parent?.batch;
  if (parent?.execution?.mode !== 'forEach' || !batch?.items.length) return;
  const counts = {
    total: batch.items.length, pending: 0, running: 0, submitted: 0, needs_input: 0, failed: 0, unknown: 0, canceled: 0,
  };
  for (const row of batch.items) counts[row.status]++;
  // Neither lease expiry nor a request to stop proves the last execution exited.
  if (counts.pending || counts.running || counts.unknown) return { counts };

  // No cursor, page identity, timestamps, approval state or unrelated operation revisions.
  const digest = createHash('sha256').update(JSON.stringify([
    ledger.scope.definitionId, ledger.definitionVersion, ledger.runId, workItemId, batch.manifestDigest, batch.submissionId,
  ]));
  const issues: StandaloneBatchStage['issues'][number][] = [];
  for (const row of batch.items) {
    const { itemId, ordinal, status } = row;
    const attempt = row.workerAttempts?.at(-1);
    if (status === 'failed' || status === 'needs_input' || status === 'canceled') {
      issues.push({ itemId, ordinal, status });
    }
    digest.update(JSON.stringify([itemId, attempt?.attemptId, status, attempt?.submission?.receipt.evidenceHash]));
  }
  return {
    counts,
    stage: { roundId: digest.digest('hex'), stopped: ledger.stopRequestedAt !== undefined || counts.canceled > 0, issues },
  };
}
