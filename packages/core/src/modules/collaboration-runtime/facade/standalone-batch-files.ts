import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { checkSubmittedDelivery, getAgentCollaborationRunDirectory, type DeliveryCheckResult } from '../../../lib/features/agent-collaboration';
import type { BatchDelivery } from './standalone-batch-ledger';
import { batchWorkerReceipt, standaloneBatchEvidence } from './standalone-batch-manifest';
import type { StandaloneBatchCollection } from './standalone-batch-collection';
import type { StandaloneWorkItemState } from './standalone-work-item-plan';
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

/** Stage only after reauthorization. Publish the verified bytes once, never a pre-existing report. */
export async function writeStandaloneSummary(
  root: string, relative: string | undefined, report: string, recheck: BatchFileCheck,
): Promise<void> {
  await recheck();
  try {
    check(path.isAbsolute(root) && path.resolve(root) === root && root !== path.parse(root).root);
    check(relative && !path.isAbsolute(relative) && !/[\\:\p{Cc}]/u.test(relative)
      && !/^(?:\.items|\.batch|evidence)(?:\/|$)/i.test(relative)
      && !relative.split('/').some(part => !part || part.trim() !== part || part.endsWith('.')));
    const base = path.dirname(root);
    check(await fs.realpath(base) === base);
    await directory(base, path.basename(root), true);
    const target = path.join(root, relative);
    const parent = path.dirname(target);
    if (parent !== root) await directory(root, path.relative(root, parent), true);
    const temporary = path.join(root, `.${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    const checkOwned = async (file: string, links: bigint) => {
      const stat = await handle.stat({ bigint: true });
      check(stat.isFile() && stat.nlink === links && await fs.realpath(file) === file
        && sameFile(stat, await fs.lstat(file, { bigint: true })));
    };
    try {
      let published = false;
      try {
        await checkOwned(temporary, 1n);
        await handle.writeFile(report);
        const verify = await verifyFile(temporary, report, false, true);
        await recheck();
        await verify();
        check(await fs.realpath(parent) === parent && (await fs.lstat(parent)).isDirectory());
        await fs.link(temporary, target);
        published = true;
      } finally {
        await checkOwned(temporary, published ? 2n : 1n);
        await fs.unlink(temporary);
      }
      await checkOwned(target, 1n);
      await verifyFile(target, report, false, true);
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error('汇总报告未获授权、交付路径无效或已被占用');
  }
}

/** Share the same write-once and path checks with single-file deliveries. */
export async function writeStandaloneEvidence(
  dataRoot: string, definitionId: string, runId: string, evidenceRef: string, text: string,
): Promise<void> {
  try {
    const base = await fs.realpath(dataRoot);
    const run = getAgentCollaborationRunDirectory(definitionId, runId, base);
    const folder = await directory(base, path.relative(base, path.join(run, 'artifacts', 'evidence')), true);
    check(path.dirname(evidenceRef) === 'evidence');
    await verifyFile(path.join(folder, path.basename(evidenceRef)), text, true, true);
  } catch {
    throw new Error('交付证据写入失败或路径无效');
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
  return checkFrozenManifest(dataRoot, definitionId, receipt.source.runId, item, {
    evidenceRef: batchWorkerReceipt(receipt).evidenceRef, evidence: standaloneBatchEvidence(receipt),
    folder: receipt.source.sessionId, contents: JSON.stringify(receipt),
  }, create);
}

export function collectionReceipt({ evidenceHash }: StandaloneBatchCollection) {
  return { evidenceHash, evidenceRef: `evidence/collection-${evidenceHash}.md` };
}

export function checkCollectionFiles(
  dataRoot: string, item: StandaloneWorkItemState, collection: StandaloneBatchCollection, create = false,
) {
  const { definitionId, runId } = collection.manifest;
  return checkFrozenManifest(dataRoot, definitionId, runId, item, {
    evidenceRef: collectionReceipt(collection).evidenceRef, evidence: collection.evidenceText,
    folder: `collection-${collection.evidenceHash}`, contents: JSON.stringify(collection.manifest),
  }, create);
}

/** Both types of manifest use the original delivery gate and publish only the verified staged inode. */
async function checkFrozenManifest(
  dataRoot: string, definitionId: string, runId: string, item: StandaloneWorkItemState,
  file: { evidenceRef: string; evidence: string; folder: string; contents: string }, create: boolean,
): Promise<CheckedBatchDelivery> {
  const collection = item.execution?.mode === 'forEach';
  try {
    const base = await fs.realpath(dataRoot);
    const run = getAgentCollaborationRunDirectory(definitionId, runId, base);
    const root = await directory(base, path.relative(base, path.join(run, 'artifacts')), create);
    await directory(root, 'evidence', create);
    const evidence = path.join(root, file.evidenceRef);
    const checks = [await verifyFile(evidence, file.evidence, create, collection)];
    const recheck = async (): Promise<void> => { for (const validate of checks) await validate(); };
    const expected = item.requiresHitl ? 'pending_hitl' : 'accepted';
    const gate = async (location: string): Promise<DeliveryCheckResult> => {
      const result = await checkSubmittedDelivery(item, location);
      check(result.status === expected);
      return result;
    };
    if (!(collection && item.artifactPath) && !item.criteria.some(c => c.check === 'artifact_exists')) {
      return { result: await gate(root), recheck, publish: () => gate(root) };
    }
    // A rejected attempt must leave the contractual destination free for its successor.
    const relative = item.artifactPath;
    check(relative && !relative.includes('\\') && !relative.includes(':')
      && !relative.split('/').some(part => !part || part === '.' || part === '..')
      && !/^\.batch(?:\/|$)/i.test(relative) && relative.toLowerCase() !== file.evidenceRef
      && !(collection && /^\.items(?:\/|$)/i.test(relative)));
    const committed = !create && item.status === 'completed';
    const location = committed ? root : await directory(root, path.join('.batch', file.folder), create);
    const parent = path.dirname(relative);
    if (parent !== '.') await directory(location, parent, create);
    const manifest = path.join(location, relative);
    checks.push(await verifyFile(manifest, file.contents, create));
    if (collection && committed) {
      // A copy with identical bytes is not the inode published by this round.
      const staged = path.join(root, '.batch', file.folder, relative);
      const version = await fs.lstat(manifest, { bigint: true });
      check(version.nlink === 2n && await fs.realpath(staged) === staged
        && sameFile(version, await fs.lstat(staged, { bigint: true })));
    }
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
      check(await fs.realpath(target) === target && published.isFile() && (!collection || published.nlink === 2n)
        && published.ino === version.ino
        && published.dev === version.dev && published.size === version.size && published.mtimeNs === version.mtimeNs);
      return gate(root);
    };
    return { result, recheck, publish };
  } catch {
    // A missing artifact is corruption, never a missing ledger or an invitation to recreate it.
    throw new Error(collection ? '集合清单交付证据缺失、越界或已变更' : '分发清单交付证据缺失、越界或已变更');
  }
}
