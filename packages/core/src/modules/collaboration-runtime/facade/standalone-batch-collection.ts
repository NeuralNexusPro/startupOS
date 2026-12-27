import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { checkItemEvidenceFile } from './standalone-batch-files';
import type { StandaloneBatchHost } from './standalone-batch-manifest';
import { summarizeStandaloneBatch } from './standalone-batch-stage';
import { authorizeBatchRoot } from './standalone-item-claims';
import { claimOf } from './standalone-item-ledger';
import { standaloneItemAttempt } from './standalone-item-receipt';
import { checkStandaloneItemFiles, type StandaloneItemAccess } from './standalone-item-tool';
import type { StandaloneRunLedger } from './standalone-work-item-plan';

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Derive the exact parent evidence for replay from an inspected ledger. The manifest contains
 * opaque locators only. A complete submission still needs live file checks and the delivery gate.
 */
export function standaloneBatchCollection(ledger: StandaloneRunLedger, workItemId: string) {
  const batch = ledger.workItems.find(item => item.id === workItemId)?.batch;
  const summary = summarizeStandaloneBatch(ledger, workItemId);
  if (!batch || !summary?.stage || summary.stage.stopped || summary.counts.submitted !== batch.items.length) return;

  const items = batch.items.map(row => {
    const attempt = row.workerAttempts?.at(-1);
    const receipt = attempt?.submission?.receipt;
    check(attempt?.confirmedAt && receipt?.outputs.length);
    return {
      itemId: row.itemId, ordinal: row.ordinal, itemRevision: row.revision, attemptId: attempt.attemptId,
      evidenceHash: receipt.evidenceHash, artifacts: receipt.outputs.map(({ ref, bytes, digest }) => ({ ref, bytes, digest })),
    };
  });
  const manifest = {
    schemaVersion: 1 as const, definitionId: ledger.scope.definitionId, definitionVersion: ledger.definitionVersion,
    runId: ledger.runId, workItemId, roundId: summary.stage.roundId, items,
  };
  const evidenceText = `整批已提交 ${items.length} 项。\n集合摘要 ${hash(JSON.stringify(manifest))}`;
  return { manifest, evidenceText, evidenceHash: hash(evidenceText) };
}

export type StandaloneBatchCollection = NonNullable<ReturnType<typeof standaloneBatchCollection>>;

/** The execution host binds the run and parent independently of the manifest being checked. */
export interface StandaloneBatchCollectionAccess {
  readonly dataRoot: string;
  readonly workItemId: string;
  readonly batchHost: StandaloneBatchHost;
  readonly itemAccess: StandaloneItemAccess;
  /** Fresh, verified ledger for this run, including the frozen plan and batch history. */
  inspect(): Promise<StandaloneRunLedger>;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('整批交付集合缺失、已停止或已变更');
}

/**
 * Verify all groups outside the mutation lock, one at a time with bounded streaming reads.
 * Before committing or claiming, call recheck with the latest replayed ledger inside the lock.
 * Consumers must still read individual files through the authorized item file port.
 */
export async function checkStandaloneBatchCollection(
  access: StandaloneBatchCollectionAccess, expected: StandaloneBatchCollection,
) {
  const { dataRoot, workItemId, batchHost, itemAccess } = access;
  const ledger = await access.inspect();
  const collection = standaloneBatchCollection(ledger, workItemId);
  const batch = ledger.workItems.find(item => item.id === workItemId)?.batch;
  check(batch && collection && isDeepStrictEqual(collection, expected));
  await authorizeBatchRoot(batchHost, batch);
  const checks: Array<() => Promise<void>> = [];
  for (const row of batch.items) {
    const entry = row.workerAttempts?.at(-1);
    check(entry?.submission);
    const { receipt, evidenceText } = entry.submission;
    const attempt = standaloneItemAttempt(ledger, claimOf(ledger, row, entry),
      entry.expectedSessionId, entry.toolName, row.ordinal);
    const files = await checkStandaloneItemFiles(dataRoot, itemAccess, receipt, attempt, receipt.evidenceHash, 'read');
    checks.push(async () => {
      await files.recheck();
      await checkItemEvidenceFile(dataRoot, files.receipt, evidenceText);
    });
  }
  const verifyFiles = async () => {
    await authorizeBatchRoot(batchHost, batch);
    for (const verify of checks) await verify();
  };
  const verifyCurrent = (current: StandaloneRunLedger) => {
    check(isDeepStrictEqual(standaloneBatchCollection(current, workItemId), collection)
      && isDeepStrictEqual(expected, collection));
  };
  await verifyFiles();
  // A replacement, cancellation or loss of authority can race the streaming reads.
  verifyCurrent(await access.inspect());
  return {
    async recheck(current: StandaloneRunLedger) {
      verifyCurrent(current);
      await verifyFiles();
    },
  };
}
