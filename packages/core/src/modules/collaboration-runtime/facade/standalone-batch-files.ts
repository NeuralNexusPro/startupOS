import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { checkSubmittedDelivery, getAgentCollaborationRunDirectory, type DeliveryCheckResult } from '../../../lib/features/agent-collaboration';
import { batchWorkerReceipt, type BatchDelivery } from './standalone-batch-ledger';
import { standaloneBatchEvidence } from './standalone-batch-manifest';
import { standaloneItemEvidenceRef, type StandaloneItemReceipt } from './standalone-item-receipt';

/** Contents are checked outside the ledger lock. Recheck identity/version before committing. */
type BatchFileCheck = () => Promise<void>;

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('分发清单交付路径或文件内容已变更');
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Start at the trusted data root. Never traverse even an in-tree directory symlink. */
async function directory(root: string, relative: string, create: boolean): Promise<string> {
  let current = root;
  for (const part of relative.split(path.sep)) {
    check(part && part !== '.' && part !== '..');
    current = path.join(current, part);
    if (create) {
      try { await fs.mkdir(current); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    check((await fs.lstat(current)).isDirectory() && await fs.realpath(current) === current);
  }
  return current;
}

async function writeOnce(target: string, content: string): Promise<void> {
  const temporary = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
  await fs.writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try {
    try { await fs.link(temporary, target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  } finally {
    await fs.unlink(temporary);
  }
}

async function verifyFile(target: string, content: string, create: boolean, exclusive = false): Promise<BatchFileCheck> {
  if (create) await writeOnce(target, content);
  check((await fs.lstat(target)).isFile());
  const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const version = await handle.stat({ bigint: true });
    check(version.isFile() && (!exclusive || version.nlink === 1n) && version.size === BigInt(Buffer.byteLength(content))
      && (await handle.readFile()).equals(Buffer.from(content)));
    const recheck = async (): Promise<void> => {
      check(await fs.realpath(target) === target && sameFile(version, await fs.lstat(target, { bigint: true })));
    };
    await recheck();
    return recheck;
  } finally {
    await handle.close();
  }
}

/** A short, write-once evidence artifact. A file by itself never registers a submission. */
export async function checkItemEvidenceFile(
  dataRoot: string, receipt: StandaloneItemReceipt, evidenceText: string, create = false,
): Promise<void> {
  try {
    const { definitionId, runId } = receipt.source;
    const base = await fs.realpath(dataRoot);
    const run = getAgentCollaborationRunDirectory(definitionId, runId, base);
    const root = await directory(base, path.relative(base, path.join(run, 'artifacts')), false);
    await directory(root, 'evidence', false);
    await verifyFile(path.join(root, standaloneItemEvidenceRef(receipt)), evidenceText, create, true);
  } catch {
    throw new Error('逐项交付证据缺失、越界或已变更');
  }
}

export interface CheckedBatchDelivery {
  readonly result: DeliveryCheckResult;
  readonly recheck: BatchFileCheck;
  /** Publish only this attempt, exclusively, at the frozen artifactPath. */
  readonly publish: () => Promise<DeliveryCheckResult>;
}

export async function checkBatchFiles(
  dataRoot: string, definitionId: string, delivery: BatchDelivery, create = false,
): Promise<CheckedBatchDelivery> {
  const { item, receipt } = delivery;
  const { runId, sessionId } = receipt.source;
  try {
    const base = await fs.realpath(dataRoot);
    const run = getAgentCollaborationRunDirectory(definitionId, runId, base);
    const root = await directory(base, path.relative(base, path.join(run, 'artifacts')), create);
    await directory(root, 'evidence', create);
    const evidence = path.join(root, batchWorkerReceipt(receipt).evidenceRef);
    const checks = [await verifyFile(evidence, standaloneBatchEvidence(receipt), create)];
    const recheck = async (): Promise<void> => { for (const validate of checks) await validate(); };
    const expected = item.requiresHitl ? 'pending_hitl' : 'accepted';
    const gate = async (location: string): Promise<DeliveryCheckResult> => {
      const result = await checkSubmittedDelivery(item, location);
      check(result.status === expected);
      return result;
    };
    if (!item.criteria.some(c => c.check === 'artifact_exists')) {
      return { result: await gate(root), recheck, publish: () => gate(root) };
    }
    // A rejected attempt must leave the contractual destination free for its successor.
    const relative = item.artifactPath;
    check(relative && !relative.includes('\\') && !relative.includes(':')
      && !relative.split('/').some(part => !part || part === '.' || part === '..')
      && !/^\.batch(?:\/|$)/i.test(relative) && relative.toLowerCase() !== batchWorkerReceipt(receipt).evidenceRef);
    const committed = !create && item.status === 'completed';
    const location = committed ? root : await directory(root, path.join('.batch', sessionId), create);
    const parent = path.dirname(relative);
    if (parent !== '.') await directory(location, parent, create);
    const manifest = path.join(location, relative);
    checks.push(await verifyFile(manifest, JSON.stringify(receipt), create));
    const result = await gate(location);
    const publish = async (): Promise<DeliveryCheckResult> => {
      if (parent !== '.') await directory(root, parent, true);
      const target = path.join(root, relative);
      await recheck();
      const version = await fs.lstat(manifest, { bigint: true });
      // Link the verified bytes; a crash after linking can only resume with the same inode.
      try { await fs.link(manifest, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
          || !sameFile(await fs.lstat(manifest, { bigint: true }), await fs.lstat(target, { bigint: true }))) {
          throw new Error('分发清单交付路径已被占用');
        }
      }
      const published = await fs.lstat(target, { bigint: true });
      // link() changes ctime, but must never change the file identity, length or content version.
      check(await fs.realpath(target) === target && published.isFile() && published.ino === version.ino
        && published.dev === version.dev && published.size === version.size && published.mtimeNs === version.mtimeNs);
      return gate(root);
    };
    return { result, recheck, publish };
  } catch {
    // A missing artifact is corruption, never a missing ledger or an invitation to recreate it.
    throw new Error('分发清单交付证据缺失、越界或已变更');
  }
}
