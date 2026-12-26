// @vitest-environment node
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  checkStandaloneBatchCollection, standaloneBatchCollection, type StandaloneBatchCollectionAccess,
} from '../standalone-batch-collection';
import type { StandaloneBatchScope } from '../standalone-batch-manifest';
import { summarizeStandaloneBatch } from '../standalone-batch-stage';
import { itemOutputDirectory } from '../standalone-item-files';
import { collect, fixture, root, sha, userId } from './standalone-item-fixture';

async function setup(parallelReview = false) {
  const f = await fixture(2, 4, parallelReview);
  const store = f.restart({ hostId: 'owner', standaloneItemHost: f.host });
  const { runId, scope: { definitionId }, workItems } = f.materialized;
  const run = { definitionId, runId };
  const parent = workItems[1]!;
  const workItemId = parent.id;
  const { ports, claims } = await store.claimStandaloneItems({
    ...run, workItemId, expectedRunRevision: f.materialized.revision, expectedWorkItemRevision: parent.revision,
  });
  const inspect = () => store.inspectStandaloneRun(definitionId, runId);
  // The manifest order must survive reverse completion and identical output names.
  for (const claim of [...claims].reverse()) {
    const worker = await f.worker(claim);
    const result = await worker.run({ ...ports, resolveIdentity: f.ports.resolveIdentity });
    await store.submitStandaloneItemResult(claim, result);
  }
  const ledger = await inspect();
  const rows = ledger.workItems[1]!.batch!.items;
  const submission = (index: number) => rows[index]!.workerAttempts!.at(-1)!.submission!;
  const output = async (index: number, file: number) => {
    const { receipt } = submission(index);
    return path.join(await itemOutputDirectory(root, receipt.source), receipt.outputs[file]!.ref);
  };
  const batchHost = {
    userId, toolName: f.host.toolName,
    authorize: vi.fn(async (scope: StandaloneBatchScope) => ({
      scope, input: parent.batch!.source.input, batchId: parent.batch!.batchId, listInputs: f.listInputs,
    })),
  };
  const access: StandaloneBatchCollectionAccess = { dataRoot: root, workItemId, batchHost, itemAccess: f.host, inspect };
  const collection = standaloneBatchCollection(ledger, workItemId)!;
  const check = () => checkStandaloneBatchCollection(access, collection);
  const stop = () => store.cancelStandaloneBatch({ ...run, operationId: 'stop', expectedRunRevision: ledger.revision });
  const disk = () => readFile(path.join(f.artifacts, '../ledger.json'), 'utf8');
  f.authorize.mockClear();
  return { ...f, store, run, workItemId, ledger, submission, output, access, collection, check, stop, disk, inspect };
}

describe('ACB.10-C3 / C6 整批证据与文件授权', () => {
  it('按清单顺序绑定当前所有文件，重启和无关审批后轮次、集合和摘要不变', async () => {
    const f = await setup(true);
    const { manifest, evidenceText, evidenceHash } = f.collection;
    expect(manifest).toMatchObject({ ...f.run, workItemId: f.workItemId, definitionVersion: 1, schemaVersion: 1 });
    expect(manifest.items).toEqual([0, 1].map(index => {
      const { receipt } = f.submission(index);
      return {
        ordinal: index + 1, itemId: receipt.source.itemId, itemRevision: 2, attemptId: receipt.source.attemptId,
        evidenceHash: receipt.evidenceHash, artifacts: receipt.outputs.map(({ ref, bytes, digest }) => ({ ref, bytes, digest })),
      };
    }));
    expect(evidenceText).toContain(sha(JSON.stringify(manifest)));
    expect(evidenceHash).toBe(sha(evidenceText));
    expect(JSON.stringify(f.collection)).not.toMatch(/acb-[a-f0-9]{32}|drawing-|grant-|sessionId|PRIVATE|01\.glb|inputRef/);
    const before = await f.disk();
    const checked = await f.check();
    expect(await f.disk()).toBe(before);
    expect(f.listInputs).toHaveBeenCalledOnce();
    const stage = summarizeStandaloneBatch(f.ledger, f.workItemId)?.stage;
    expect(stage).toEqual({ roundId: manifest.roundId, stopped: false, issues: [] });
    const review = f.ledger.workItems[2]!;
    await f.store.decideStandaloneDelivery({
      ...f.run, workItemId: review.id, operationId: 'approve', payloadHash: 'review', approverName: '审核员',
      decision: 'approve', expectedRunRevision: f.ledger.revision, expectedWorkItemRevision: review.revision,
    });
    const latest = await f.restart().inspectStandaloneRun(f.run.definitionId, f.run.runId);
    expect(latest.revision).toBe(f.ledger.revision + 1);
    expect(summarizeStandaloneBatch(latest, f.workItemId)?.stage).toEqual(stage);
    expect(standaloneBatchCollection(latest, f.workItemId)).toEqual(f.collection);
    await checked.recheck(latest);
    expect(f.authorize.mock.calls.map(([scope]) => scope.itemId)).toEqual(
      Array.from({ length: 3 }, () => manifest.items.map(item => item.itemId)).flat(),
    );
  });

  it('在文件授权前拒绝跨运行、跨项、缺件、伪造摘要和对话正文', async () => {
    const a = await setup();
    const b = await setup();
    const { manifest } = a.collection;
    expect(manifest.roundId).not.toBe(b.collection.manifest.roundId);
    const [first, second] = manifest.items;
    expect(first!.artifacts[0]!.digest).toBe(b.collection.manifest.items[0]!.artifacts[0]!.digest);
    await expect(checkStandaloneBatchCollection({
      ...a.access, workItemId: a.ledger.workItems[2]!.id,
    }, a.collection)).rejects.toThrow('集合');
    for (const invalid of [
      b.collection, { ...a.collection, evidenceHash: sha('伪造') }, { ...a.collection, evidenceText: '全部完成' },
      ...[[first!], [second!, first!], [{ ...first!, artifacts: second!.artifacts }, second!],
        [{ ...first!, artifacts: first!.artifacts.slice(1) }, second!],
        [{ ...first!, artifacts: b.collection.manifest.items[0]!.artifacts }, second!],
      ].map(items => ({ ...a.collection, manifest: { ...manifest, items } })),
    ]) {
      await expect(checkStandaloneBatchCollection(a.access, invalid)).rejects.toThrow('集合');
    }
    expect(a.authorize).not.toHaveBeenCalled();
    expect(a.access.batchHost.authorize).not.toHaveBeenCalled();
    expect(b.authorize).not.toHaveBeenCalled();
  });

  it.each(['missing', 'corrupt', 'replaced', 'input', 'evidence'] as const)(
    '任一文件失效即拒绝整批和锁内复核，其他行仍能单独读取，账本不变 (%s)', async fault => {
      const f = await setup();
      const checked = await f.check();
      const before = await f.disk();
      const target = await f.output(1, 1);
      switch (fault) {
        case 'missing': await rm(target); break;
        case 'corrupt': await writeFile(target, Buffer.alloc((await readFile(target)).length)); break;
        case 'replaced': {
          const same = await readFile(target);
          await rm(target);
          await writeFile(target, same);
          break;
        }
        case 'input': await writeFile(path.join(f.inputRoot, f.names[1]!), f.inputs[1]!); break;
        case 'evidence': await writeFile(path.join(f.artifacts, f.submission(1).evidenceRef), '伪造证据'); break;
      }
      const current = await f.inspect();
      await expect(checked.recheck(current)).rejects.toThrow();
      await expect(f.check()).rejects.toThrow();
      const { itemId, attemptId, artifacts } = f.collection.manifest.items[0]!;
      const locator = { ...f.run, workItemId: f.workItemId, itemId, attemptId };
      expect(sha(await f.store.readStandaloneItemFile(locator, artifacts[0]!.ref, collect))).toBe(artifacts[0]!.digest);
      expect(await f.disk()).toBe(before);
    },
  );

  it('交接前重新核对分发授权与每份原始输入，拒绝撤权和错误主体', async () => {
    const f = await setup();
    const access = f.access;
    const revoked = { ...access.batchHost, authorize: async () => null };
    await expect(checkStandaloneBatchCollection({ ...access, batchHost: revoked }, f.collection)).rejects.toThrow();
    await expect(checkStandaloneBatchCollection({
      ...access, itemAccess: { ...f.host, userId: 'other' },
    }, f.collection)).rejects.toThrow();
    expect(f.authorize).not.toHaveBeenCalled();
    const checked = await f.check();
    f.authorize.mockRejectedValue(new Error(root));
    await expect(checked.recheck(f.ledger)).rejects.toThrow('授权已失效');
    await expect(f.check()).rejects.toThrow('未获授权');
  });

  it('文件核验期间停止时拒绝交付，旧集合无法重放，已登记的产物仍可见', async () => {
    const f = await setup();
    const checked = await f.check();
    const authorize = f.authorize.getMockImplementation()!;
    f.authorize.mockImplementationOnce(async scope => {
      await f.stop();
      return authorize(scope);
    });
    await expect(f.check()).rejects.toThrow('集合');
    const stopped = await f.inspect();
    expect(summarizeStandaloneBatch(stopped, f.workItemId)).toMatchObject({
      counts: { submitted: 2 }, stage: { stopped: true, issues: [] },
    });
    expect(standaloneBatchCollection(stopped, f.workItemId)).toBeUndefined();
    await expect(checked.recheck(stopped)).rejects.toThrow('集合');
    await expect(f.check()).rejects.toThrow('集合');
  });
});
