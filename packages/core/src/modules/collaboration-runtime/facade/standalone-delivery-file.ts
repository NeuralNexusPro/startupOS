import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

import { getAgentCollaborationRunDirectory, isDeliveryArtifactPath } from '../../../lib/features/agent-collaboration';
import type { StandaloneRunLedger, StandaloneRunOperation, StandaloneWorkItemState } from './standalone-work-item-plan';

type Receipt = NonNullable<StandaloneRunOperation['artifact']>;
type Identity = Omit<Receipt, 'evidenceHash'>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const changed = '交付文件缺失、越界或已变更';

function check(value: unknown): asserts value {
  if (!value) throw new Error(changed);
}

export function deliveryEvidenceRef(deliveryId: string, operationId: string): string {
  return path.join('evidence', deliveryId + '-' + sha(operationId).slice(0, 24) + '.md');
}

/** Generated HTML never doubles as Agent Markdown, including old reports stored as text evidence. */
export function deliverySummary(
  item: Pick<StandaloneWorkItemState, 'artifactPath' | 'artifactDisplay'>, text: string, artifact?: Identity,
): string {
  const privateLocation = /acb-[a-f0-9]{32}|file:\/\/|[a-z]:[\\/]|(?:^|[\s"'=:：])\/[\w.~-]+\//i;
  if (/<!doctype\s+html\b|<html\b/i.test(text)
    || /\.html?$/i.test(item.artifactPath ?? '') && (/<[^>]+>|```html/i.test(text) || privateLocation.test(text))) {
    return '网页内容请在交付物中查看。';
  }
  if (artifact && (item.artifactDisplay || /\.html?$/i.test(item.artifactPath ?? ''))
    && (!text.trim() || sha(text) === artifact.digest)) {
    return '文件内容请在交付物中查看。';
  }
  return text;
}

async function location(root: string, ledger: StandaloneRunLedger, relative: string) {
  const base = await fs.realpath(root);
  const run = getAgentCollaborationRunDirectory(ledger.scope.definitionId, ledger.runId, base);
  return path.join(run, 'artifacts', relative);
}

function identity(target: string, stat: BigIntStats): string {
  check(stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER));
  return sha(JSON.stringify([target, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String)));
}

/** Metadata reads check the pinned inode without reading the body. Never follow path aliases. */
async function checkVersion(target: string, expected: Identity) {
  const stat = await fs.lstat(target, { bigint: true });
  check(await fs.realpath(target) === target && stat.size === BigInt(expected.bytes)
    && identity(target, stat) === expected.version);
}

/** Hash only the opened file, using a bounded buffer. Retain bytes only for an authorized read. */
async function inspect(target: string, expected?: Identity, retain = false, signal?: AbortSignal, maxBytes = Number.MAX_SAFE_INTEGER) {
  check(constants.O_NOFOLLOW && (await fs.lstat(target)).isFile() && await fs.realpath(target) === target);
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const version = identity(target, stat);
    const bytes = Number(stat.size);
    check(bytes <= maxBytes && (!expected || expected.version === version && expected.bytes === bytes));
    check(!retain || expected);
    const data = retain ? new Uint8Array(bytes) : undefined;
    const buffer = Buffer.alloc(Math.min(bytes, 128 * 1024));
    const hash = createHash('sha256');
    for (let offset = 0; offset < bytes;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
      check(bytesRead);
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      data?.set(chunk, offset);
      offset += bytesRead;
    }
    const digest = hash.digest('hex');
    check(!expected || digest === expected.digest);
    const file = { bytes, digest, version };
    const recheck = async () => {
      try { await checkVersion(target, file); }
      catch { throw new Error(changed); }
    };
    await recheck();
    return { file, data, recheck };
  } finally {
    await handle.close();
  }
}

export async function captureDeliveryFile(root: string, ledger: StandaloneRunLedger, item: StandaloneWorkItemState) {
  try {
    check(item.artifactPath && isDeliveryArtifactPath(item.artifactPath));
    return await inspect(await location(root, ledger, item.artifactPath));
  } catch (error) {
    // The existing delivery gate decides whether an absent file requires rework.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(changed);
  }
}

/** Resolve only the current accepted or pending submission. A legacy text hash cannot attest to a file. */
export function currentDeliveryFile(ledger: StandaloneRunLedger, item: StandaloneWorkItemState) {
  const machine = item.machineReceipt;
  const evidence = item.workerReceipt;
  const op = ledger.operations.find(entry => entry.operationId === machine?.operationId);
  const artifact = op?.artifact;
  if (!artifact) {
    // Pre-display contracts may contain just a text receipt. Do not silently downgrade a new file review.
    check(!item.artifactDisplay || !item.criteria.some(c => c.check === 'artifact_exists') || item.batch || op?.batchReceipt);
    return;
  }
  check(item.artifactPath && isDeliveryArtifactPath(item.artifactPath) && machine && evidence
    && op.kind === 'submit' && op.workItemId === item.id && !op.batchReceipt
    && op.recordedAt === machine.checkedAt && evidence.evidenceHash === artifact.evidenceHash
    && /^[a-f0-9]{64}$/.test(artifact.digest) && /^[a-f0-9]{64}$/.test(artifact.version)
    && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0
    && (evidence.evidenceRef === deliveryEvidenceRef(item.deliveryId, op.operationId)
      || evidence.evidenceRef === item.artifactPath && evidence.evidenceHash === artifact.digest));
  const operations = ledger.operations.filter(entry => entry.workItemId === item.id && entry.kind !== 'batch-stop');
  const last = operations.at(-1);
  if (item.requiresHitl) {
    check(machine.status === 'pending_hitl' && item.approverName);
    if (item.status === 'waiting_hitl') check(last === op && !item.approvalReceipt);
    else check(item.status === 'completed' && operations.at(-2) === op && last?.kind === 'decision'
      && item.approvalReceipt?.decision === 'approve' && item.approvalReceipt.operationId === last.operationId
      && item.approvalReceipt.approverName === item.approverName);
  } else check(item.status === 'completed' && machine.status === 'accepted' && last === op && !item.approvalReceipt);
  return artifact;
}

export async function deliveryFileVersion(root: string, ledger: StandaloneRunLedger, item: StandaloneWorkItemState) {
  const artifact = currentDeliveryFile(ledger, item);
  if (!artifact) return;
  await checkVersion(await location(root, ledger, item.artifactPath!), artifact);
  return artifact;
}

/** Run before approval or byte release. Evidence and the file are verified independently. */
export async function verifyDeliveryFile(
  root: string, ledger: StandaloneRunLedger, item: StandaloneWorkItemState, retain = false, signal?: AbortSignal,
) {
  try {
    const expected = currentDeliveryFile(ledger, item);
    check(expected);
    const { evidenceRef } = item.workerReceipt!;
    const file = await inspect(await location(root, ledger, item.artifactPath!), expected, retain, signal);
    const evidence = evidenceRef === item.artifactPath ? undefined
      : await inspect(await location(root, ledger, evidenceRef), undefined, false, signal, 400_000);
    check(!evidence || evidence.file.digest === expected.evidenceHash);
    return {
      data: file.data,
      async recheck() {
        await evidence?.recheck();
        await file.recheck();
      },
    };
  } catch { throw new Error(changed); }
}
