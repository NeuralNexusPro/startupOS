// @vitest-environment node
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  CollaborationExecutionStore, isStandaloneBatchCandidateQuery, isStandaloneBatchProgressQuery,
  readStandaloneBatchCandidate, readStandaloneBatchProgress, readSupervisorTaskBoard,
  type StandaloneBatchCandidateQuery, type StandaloneBatchObserverScope, type StandaloneBatchProgress,
  type StandaloneBatchProgressAccess, type StandaloneBatchProgressCursor, type StandaloneBatchWorkbench,
  type StandaloneRunLedger,
} from '../index';
import { checkStandaloneBatchCollection, standaloneBatchCollection } from '../standalone-batch-collection';
import { advanceStandaloneBoardRun } from '../standalone-board';
import { appendItemChanges, confirmItemSession, itemClaimOperation } from '../standalone-item-ledger';
import { collect, definitionId, fixture, root, sha, userId } from './standalone-item-fixture';

const unavailable = { status: 'unavailable' };
const hostId = 'scheduler';
const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const cursorOf = ({ batchKey, revision }: StandaloneBatchProgress): StandaloneBatchProgressCursor => ({ batchKey, revision });

async function setup(count = 20) {
  const f = await fixture(count);
  const { runId, workItems } = f.materialized;
  const run = { definitionId, runId };
  const target = { ...run, workItemId: workItems[1]!.id, observerWorkItemId: workItems[2]!.id };
  const scope = { ...target, userId, definitionVersion: 1, agentId: 'reporter', agentType: 'assistant' as const };
  const registration: StandaloneBatchWorkbench = { scope, pageId: 'report', capability: 'batch-progress' };
  const authorizeWorkbench = vi.fn(async (_scope: StandaloneBatchObserverScope): Promise<StandaloneBatchWorkbench | null> =>
    registration);
  const access: StandaloneBatchProgressAccess = { ...run, userId, authorizeWorkbench };
  const store = f.restart({ hostId, standaloneItemHost: f.host });
  const file = path.join(f.artifacts, '../ledger.json');
  const inspect = () => store.inspectStandaloneRun(definitionId, runId);
  const read = async (cursor?: StandaloneBatchProgressCursor) => {
    const view = await readStandaloneBatchProgress(access, { ...target, cursor });
    if (view.status !== 'available') throw new Error('工作台应可读取批次');
    return view;
  };
  const claim = (ledger: StandaloneRunLedger, hostCapacity: number) => store.claimStandaloneItems({
    ...run, workItemId: target.workItemId, expectedRunRevision: ledger.revision,
    expectedWorkItemRevision: ledger.workItems[1]!.revision, hostCapacity,
  });
  const submit = async (reservation: Awaited<ReturnType<typeof claim>>, index: number) => {
    const worker = await f.worker(reservation.claims[index]!);
    const result = await worker.run({ ...reservation.ports, resolveIdentity: f.ports.resolveIdentity });
    return store.submitStandaloneItemResult(worker.claim, result);
  };
  function select(view: StandaloneBatchProgress, index: number, output = 0): StandaloneBatchCandidateQuery {
    const row = view.items[index]!;
    return {
      ...target, batchKey: view.batchKey, itemRevision: row.revision,
      itemId: row.itemId, attemptId: row.attemptId!, ref: row.artifactRefs[output]!,
    };
  }
  return { ...f, run, target, registration, authorizeWorkbench, access, store, file, inspect, read, claim, submit, select };
}

async function diskSnapshot() {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.filter(entry => entry.isFile()).map(async entry => {
    const file = path.join(entry.parentPath, entry.name);
    return [file, sha(await readFile(file))];
  })));
}

function expectPublic(view: StandaloneBatchProgress) {
  const text = JSON.stringify(view);
  expect(text).not.toContain(root);
  expect(text).not.toMatch(/acb-[0-9a-f]{32}|PRIVATE|grant-1|drawing-|sessionId|userId|workerAttempts|lease|ownerId/i);
  expect(text).not.toMatch(/inputRef|toolCallId|sourceKey|manifestDigest|evidence|"version":/i);
}

// ACB.11 owns the retry command. Stage its next claim in the fixture only, with the same
// replayable operations and actual Pi confirmation and submission used by the scheduler.
async function replaceSecond(f: Awaited<ReturnType<typeof setup>>) {
  const ledger = await f.inspect();
  const row = rows(ledger)[1]!;
  const worker = await f.worker(1, 2, 'normal', row.revision + 1);
  const { claim, attempt, sessionId } = worker;
  const owner = { ownerId: hostId, toolName: f.host.toolName };
  const entry = {
    ...owner, attemptId: claim.attemptId, claimOperationId: claim.claimOperationId, itemId: row.itemId,
    assignedAgentId: attempt.assignedAgentId, expectedSessionId: sessionId, itemRevision: claim.itemRevision,
    claimedAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const items = rows(ledger).map(item => item !== row ? item : {
    ...row, revision: claim.itemRevision, status: 'running' as const, workerAttempts: [...row.workerAttempts!, entry],
  });
  const reserved = appendItemChanges(ledger, ledger.workItems[1]!, items, [itemClaimOperation(attempt, entry)]);
  await writeFile(f.file, JSON.stringify(reserved));
  return async () => {
    const result = await worker.run({
      ...f.ports,
      async confirmSession(actual, session) {
        await f.ports.confirmSession(actual, session);
        const confirmed = confirmItemSession(await f.inspect(), actual, owner, new Date(), session);
        await writeFile(f.file, JSON.stringify(confirmed));
      },
    });
    return f.store.submitStandaloneItemResult(claim, result);
  };
}

describe('ACB.10 授权工作台只读批次投影', () => {
  it('ACB.10-C1 首次派发前返回清单的 20 行，不认领、不启动汇总、不写第二份进度', async () => {
    const f = await setup();
    const { agentManager } = await import('../../../../lib/features/agent/server');
    vi.mocked(agentManager.getOrCreateAgent).mockClear();
    const inspect = vi.spyOn(CollaborationExecutionStore.prototype, 'inspectStandaloneRunWithBinding');
    const claim = vi.spyOn(CollaborationExecutionStore.prototype, 'claimStandaloneItems');
    const claimDelivery = vi.spyOn(CollaborationExecutionStore.prototype, 'claimStandaloneWorkItem');
    const before = await diskSnapshot();
    const full = await f.read();
    expect(inspect).toHaveBeenCalledOnce();
    expect(f.authorizeWorkbench).toHaveBeenCalledWith(f.registration.scope);
    expect(full).toMatchObject({
      ...f.target, pageId: 'report', mode: 'full', revision: 4,
      counts: { total: 20, pending: 20, running: 0, unknown: 0, needs_input: 0, failed: 0, submitted: 0, canceled: 0 },
    });
    expect(new Set(full.items.map(row => row.itemId)).size).toBe(20);
    expect(full.stage).toBeUndefined();
    expect(full.items).toEqual(rows(f.materialized).map(({ itemId, ordinal, displayName }) => ({
      itemId, ordinal, displayName, status: 'pending', revision: 0, reviewState: 'not_ready', artifactRefs: [], artifacts: [],
    })));
    expectPublic(full);
    expect(await f.read(cursorOf(full))).toEqual({ ...full, mode: 'delta', baseRevision: 4, items: [] });
    expect(await f.read()).toEqual(full);
    expect(await diskSnapshot()).toEqual(before);
    expect(await f.inspect()).toEqual(f.materialized);
    expect(claim).not.toHaveBeenCalled();
    expect(claimDelivery).not.toHaveBeenCalled();
    expect(agentManager.getOrCreateAgent).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('ACB.10-C2 仅第 2 行发布两个候选，查询不调用模型或加载文件，按需读取与本项一致', async () => {
    const f = await setup();
    const { claims, ports } = await f.claim(f.materialized, 2);
    const claimed = await f.read();
    const worker = await f.worker(claims[1]!);
    const result = await worker.run({ ...ports, resolveIdentity: f.ports.resolveIdentity });
    expect(await f.read(cursorOf(claimed))).toMatchObject({ mode: 'delta', items: [], revision: claimed.revision + 1 });
    const before = await f.read();
    const submitted = await f.store.submitStandaloneItemResult(worker.claim, result);
    f.authorize.mockClear();
    const delta = await f.read(cursorOf(before));
    expect(delta).toMatchObject({
      mode: 'delta', baseRevision: before.revision, revision: submitted.revision,
      counts: { total: 20, pending: 18, running: 1, submitted: 1, canceled: 0 },
    });
    const full = await f.read();
    expect(delta.counts).toEqual(full.counts);
    expect(delta.items).toEqual([full.items[1]]);
    const row = delta.items[0]!;
    expect(row).toEqual({
      ...before.items[1], status: 'submitted', reviewState: 'candidate', revision: 2,
      artifactRefs: result.receipt.outputs.map(file => file.ref),
      artifacts: result.receipt.outputs.map(({ ref, bytes, displayName, digest }) => ({ ref, bytes, displayName, digest })),
    });
    expect(row.artifacts).toHaveLength(2);
    expect(full.items.filter(item => item.itemId !== row.itemId))
      .toEqual(before.items.filter(item => item.itemId !== row.itemId));
    expectPublic(full);
    expect(f.authorize).not.toHaveBeenCalled();
    const siblingChange = await f.store.recordStandaloneItemIssue(claims[0]!, {
      status: 'needs_input', stopped: true, reason: '缺少尺寸',
    });
    for (const [index, file] of row.artifacts.entries()) {
      const query = f.select(full, 1, index);
      expect(isStandaloneBatchCandidateQuery(query)).toBe(true);
      const current = await readStandaloneBatchCandidate(f.access, query);
      if (current.status !== 'available') throw new Error('当前候选应可定位');
      expect(current.artifact).toEqual(file);
      const data = await f.store.readStandaloneItemFile(current.locator, file.ref, async stream => {
        expect(await readStandaloneBatchCandidate(f.access, query)).toEqual(current);
        return collect(stream);
      });
      expect(sha(data)).toBe(file.digest);
    }
    expect(worker.session.prompt).toHaveBeenCalledOnce();
    expect(worker.dispatch).not.toHaveBeenCalled();
    expect(submitted.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(await f.inspect()).toEqual(siblingChange);
  });

  it('ACB.10-C3 按 4、6、5、6 重放，断档取全量，迟到和重复消息无增量，跨批次游标不复用', async () => {
    const f = await setup();
    const four = await f.read();
    const first = await f.claim(f.materialized, 1);
    const five = await f.read(cursorOf(four));
    const second = await f.claim(first.ledger, 1);
    const six = await f.read(cursorOf(five));
    expect([four, six, five, six].map(view => view.revision)).toEqual([4, 6, 5, 6]);
    expect([five, six].map(view => view.items.map(item => item.ordinal))).toEqual([[1], [2]]);
    let current = four;
    for (const notification of [six, five, six]) {
      const response = await f.read(cursorOf(current));
      if (notification.revision > current.revision) {
        expect(response.mode).toBe('full');
        current = response;
      } else {
        expect(response).toMatchObject({ mode: 'delta', baseRevision: 6, revision: 6, items: [] });
      }
    }
    expect(current).toEqual(await f.read());
    expect(current.counts).toMatchObject({ total: 20, running: 2, pending: 18 });
    expect(current.items).toEqual(rows(second.ledger).map(({ itemId, ordinal, displayName, revision, status, workerAttempts }) => ({
      itemId, ordinal, displayName, revision, status, attemptId: workerAttempts?.at(-1)?.attemptId,
      reviewState: 'not_ready', artifacts: [], artifactRefs: [],
    })));
    expect(await f.read({ batchKey: '0'.repeat(64), revision: 6 })).toEqual(current);
    expect(await f.read({ batchKey: current.batchKey, revision: 7 })).toEqual(current);
    const other = await setup();
    expect(await other.read(cursorOf(four))).toEqual(await other.read());
  });

  it('ACB.10-C3 新尝试替换原行，旧候选在新尝试执行中和提交后均不可选', async () => {
    const f = await setup();
    const { claims, ports } = await f.claim(f.materialized, 2);
    const worker = await f.worker(claims[1]!);
    const result = await worker.run({ ...ports, resolveIdentity: f.ports.resolveIdentity });
    await f.store.submitStandaloneItemResult(worker.claim, result);
    const original = await f.read();
    const old = f.select(original, 1);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.authorizeWorkbench.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return f.registration;
    });
    const pending = readStandaloneBatchCandidate(f.access, old);
    await Promise.race([started.promise, pending]);
    const finish = await replaceSecond(f).finally(() => release.resolve());
    expect(await pending).toEqual(unavailable);
    const running = await f.read(cursorOf(original));
    expect(running.items).toEqual([{
      ...original.items[1], revision: 3, attemptId: 'attempt-1-2', status: 'running',
      artifactRefs: [], artifacts: [], reviewState: 'not_ready',
    }]);
    expect(running.counts).toMatchObject({ submitted: 0, running: 2 });
    expect(await readStandaloneBatchCandidate(f.access, old)).toEqual(unavailable);
    const ledger = await finish();
    const reconnected = await f.read(cursorOf(original));
    expect(reconnected).toEqual(await f.read());
    expect(reconnected.items.map(item => item.itemId)).toEqual(original.items.map(item => item.itemId));
    expect(reconnected.counts).toEqual(original.counts);
    const row = reconnected.items[1]!;
    expect(row).toMatchObject({ revision: 4, attemptId: 'attempt-1-2', status: 'submitted' });
    expect(row.artifactRefs).toEqual(rows(ledger)[1]!.workerAttempts!.at(-1)!.submission!.receipt.outputs.map(o => o.ref));
    expect(row.artifactRefs).not.toContain(old.ref);
    const current = f.select(reconnected, 1);
    expect(await readStandaloneBatchCandidate(f.access, current)).toMatchObject({ status: 'available' });
    for (const invalid of [old, { ...current, ref: old.ref }, { ...current, attemptId: old.attemptId },
      { ...current, itemRevision: old.itemRevision }, { ...current, itemId: reconnected.items[0]!.itemId },
      { ...current, batchKey: '0'.repeat(64) }, { ...current, path: f.inputRoot }]) {
      expect(await readStandaloneBatchCandidate(f.access, invalid)).toEqual(unavailable);
    }
    f.authorizeWorkbench.mockResolvedValue(null);
    expect(await readStandaloneBatchCandidate(f.access, current)).toEqual(unavailable);
  });
});

describe('ACB.10 批次阶段汇总', () => {
  it('ACB.10-C4 18 项产出、1 项缺料、1 项失败，多端并发重建同一轮，普通下游和正式汇总均未执行', async () => {
    const f = await setup();
    let ledger = f.materialized;
    const open = await f.read();
    const reason = 'PRIVATE ' + root + ' acb-' + 'a'.repeat(32);
    for (let group = 0; group < 4; group++) {
      const reservation = await f.claim(ledger, 4);
      for (const index of reservation.claims.keys()) ledger = await f.submit(reservation, index);
    }
    const final = await f.claim(ledger, 4);
    await f.submit(final, 0);
    await f.submit(final, 1);
    await f.store.recordStandaloneItemIssue(final.claims[2]!, { status: 'needs_input', reason, stopped: true });
    const before = await f.read();
    expect(before.stage).toBeUndefined();
    expect(before.counts).toMatchObject({ running: 1, submitted: 18, needs_input: 1 });
    ledger = await f.store.recordStandaloneItemIssue(final.claims[3]!, { status: 'failed', reason, stopped: true });
    const { agentManager } = await import('../../../../lib/features/agent/server');
    vi.mocked(agentManager.getOrCreateAgent).mockClear();
    const claimDelivery = vi.spyOn(CollaborationExecutionStore.prototype, 'claimStandaloneWorkItem');
    const execute = vi.fn(async () => { throw new Error('存在缺口'); });
    f.authorize.mockClear();
    const disk = await diskSnapshot();
    const last = await f.read(cursorOf(before));
    expect(last).toMatchObject({ mode: 'delta', items: [{ ordinal: 20, status: 'failed' }] });
    const full = await f.read(cursorOf(open));
    expect(full.mode).toBe('full');
    expect(full.counts).toEqual({
      total: 20, submitted: 18, needs_input: 1, failed: 1, pending: 0, running: 0, unknown: 0, canceled: 0,
    });
    expect(full.stage).toEqual({
      roundId: expect.stringMatching(/^[a-f0-9]{64}$/), stopped: false,
      issues: [{ ordinal: 19, itemId: full.items[18]!.itemId, status: 'needs_input' },
        { ordinal: 20, itemId: full.items[19]!.itemId, status: 'failed' }],
    });
    expectPublic(full);
    expect(last.stage).toEqual(full.stage);
    const views = await Promise.all([f.read(), f.read(cursorOf(full)), f.read(cursorOf(open)), f.read()]);
    expect(views[1]).toMatchObject({ mode: 'delta', items: [] });
    for (const view of views) {
      expect(view.stage).toEqual(full.stage);
      expect(view.counts).toEqual(full.counts);
    }
    f.authorizeWorkbench.mockResolvedValueOnce({ ...f.registration, pageId: 'another-page' });
    const other = await f.read();
    expect(other.batchKey).not.toBe(full.batchKey);
    expect(other.stage).toEqual(full.stage);
    expect(standaloneBatchCollection(ledger, f.target.workItemId)).toBeUndefined();
    expect(await advanceStandaloneBoardRun(f.store, f.run, root, {
      worker: { execute }, resolveIdentity: f.ports.resolveIdentity!,
    })).toEqual(ledger);
    expect(ledger.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(claimDelivery).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(agentManager.getOrCreateAgent).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(await diskSnapshot()).toEqual(disk);
  });

  it('ACB.10-C3 新尝试期间撤下旧汇总，重连后只有新一轮，旧证据和旧引用均不可用', async () => {
    const f = await setup(2);
    const reservation = await f.claim(f.materialized, 2);
    await f.submit(reservation, 0);
    const original = await f.submit(reservation, 1);
    const full = await f.read();
    const { workItemId } = f.target;
    const previous = standaloneBatchCollection(original, workItemId)!;
    expect(full.stage).toEqual({ roundId: previous.manifest.roundId, stopped: false, issues: [] });
    const access = {
      dataRoot: root, workItemId, inspect: f.inspect, itemAccess: f.host,
      batchHost: {
        userId, toolName: f.host.toolName,
        authorize: vi.fn(async () => null),
      },
    };
    const finish = await replaceSecond(f);
    const running = await f.read(cursorOf(full));
    expect(running.mode).toBe('delta');
    expect(running.stage).toBeUndefined();
    expect(standaloneBatchCollection(await f.inspect(), workItemId)).toBeUndefined();
    const current = await finish();
    const connected = await f.read(cursorOf(full));
    expect(connected).toEqual(await f.read());
    expect(connected.counts).toEqual(full.counts);
    expect(connected.stage?.roundId).not.toBe(full.stage?.roundId);
    const next = standaloneBatchCollection(current, workItemId)!;
    expect(connected.stage?.roundId).toBe(next.manifest.roundId);
    expect(next.evidenceHash).not.toBe(previous.evidenceHash);
    expect(next.manifest.items[0]).toEqual(previous.manifest.items[0]);
    expect(next.manifest.items[1]!.attemptId).toBe(connected.items[1]!.attemptId);
    expect(await readStandaloneBatchCandidate(f.access, f.select(full, 1))).toEqual(unavailable);
    await expect(checkStandaloneBatchCollection(access, previous)).rejects.toThrow('集合');
    expect(access.batchHost.authorize).not.toHaveBeenCalled();
  });

  it('ACB.10-C4 失联和停止未确认时不结束，确认取消后仅保留停止统计', async () => {
    const f = await setup(1);
    const { claims } = await f.claim(f.materialized, 1);
    const claim = claims[0]!;
    const lost = await f.store.recordStandaloneItemIssue(claim, { status: 'unknown', stopped: false, reason: '失联' });
    expect((await f.read()).stage).toBeUndefined();
    const stopped = await f.store.cancelStandaloneBatch({ ...f.run, operationId: 'stop', expectedRunRevision: lost.revision });
    expect((await f.read()).stage).toBeUndefined();
    expect(standaloneBatchCollection(stopped, f.target.workItemId)).toBeUndefined();
    const recovery = f.restart({ standaloneItemHost: f.host, inspectStandaloneItemRecovery: async ({ ownerId, attempt }) =>
      ({ ownerId, attempt, state: 'exited', proofDigest: sha('已确认退出') }) });
    await recovery.reconcileStandaloneItem({ claim, expectedItemRevision: rows(stopped)[0]!.revision, operationId: 'exit' });
    expect((await readSupervisorTaskBoard(root, undefined, f.run)).standaloneRuns![0]).toMatchObject({ unconfirmedItems: 0 });
    expect(await f.read()).toMatchObject({
      counts: { canceled: 1 }, stage: { stopped: true, issues: [{ status: 'canceled', ordinal: 1, itemId: claim.itemId }] },
    });
    expect(standaloneBatchCollection(await f.inspect(), f.target.workItemId)).toBeUndefined();
  });
});

describe('ACB.10 授权失败与原看板兼容', () => {
  it('仅详情返回逐项父任务的冻结类型和取消后仍在执行或失联的总数', async () => {
    const f = await setup(3);
    const { claims } = await f.claim(f.materialized, 2);
    const lost = await f.store.recordStandaloneItemIssue(claims[0]!, { status: 'unknown', stopped: false, reason: '失联' });
    const detail = async () => (await readSupervisorTaskBoard(root, undefined, f.run)).standaloneRuns![0]!;
    expect(await detail()).not.toHaveProperty('unconfirmedItems');
    const stopped = await f.store.cancelStandaloneBatch({ ...f.run, operationId: 'stop', expectedRunRevision: lost.revision });
    const run = await detail();
    expect(run).toMatchObject({ revision: stopped.revision, unconfirmedItems: 2 });
    expect(run.tasks.map(task => task.standalone?.agentType)).toEqual([undefined, stopped.workItems[1]!.agentType, undefined]);
    expect(run.tasks[1]!.standalone).toMatchObject({
      runRevision: stopped.revision, items: [{ status: 'unknown' }, { status: 'running' }, { ordinal: 3 }],
    });
    const list = (await readSupervisorTaskBoard(root)).standaloneRuns!.find(entry => entry.runId === f.run.runId)!;
    expect(list).not.toHaveProperty('unconfirmedItems');
    for (const task of list.tasks) {
      expect(task.standalone).not.toHaveProperty('agentType');
      expect(task.standalone).not.toHaveProperty('items');
    }
  });

  it('拒绝未登记页面、错误主体或运行、非直接下游和伪造授权，合法看板仍可打开', async () => {
    const f = await setup();
    const { access, target, registration, authorizeWorkbench } = f;
    const read = readStandaloneBatchProgress;
    expect(await read(undefined, target)).toEqual(unavailable);
    expect(isStandaloneBatchProgressQuery(target)).toBe(true);
    for (const patch of [{ userId }, { sessionId: 'fake' }, { url: 'https://untrusted.invalid' },
      { pageId: 'report' }, { capability: 'batch-progress' }, { cursor: { batchKey: '0'.repeat(64), revision: -1 } }]) {
      const query = { ...target, ...patch };
      expect(isStandaloneBatchProgressQuery(query)).toBe(false);
      expect(await read(access, query)).toEqual(unavailable);
    }
    for (const patch of [{ userId: ' ' }, { userId: 'other' }, { definitionId: 'other' }, { runId: 'other' }]) {
      expect(await read({ ...access, ...patch }, target)).toEqual(unavailable);
    }
    for (const patch of [{ workItemId: f.materialized.workItems[0]!.id },
      { observerWorkItemId: f.materialized.workItems[0]!.id }, { observerWorkItemId: target.workItemId },
      { observerWorkItemId: 'unknown' }, { definitionId: 'other' }, { runId: 'other' }]) {
      expect(await read(access, { ...target, ...patch })).toEqual(unavailable);
    }
    expect(authorizeWorkbench).not.toHaveBeenCalled();
    for (const patch of [{ agentId: 'modeler' }, { agentType: 'role-agent' as const }, { definitionVersion: 2 },
      { userId: 'other' }, { runId: 'other' }, { observerWorkItemId: target.workItemId }, { workItemId: 'other' }]) {
      authorizeWorkbench.mockResolvedValueOnce({ ...registration, scope: { ...registration.scope, ...patch } });
      expect(await read(access, target)).toEqual(unavailable);
    }
    for (const pageId of ['', 'https://untrusted.invalid', '../report', 'acb-' + 'a'.repeat(32)]) {
      authorizeWorkbench.mockResolvedValueOnce({ ...registration, pageId });
      expect(await read(access, target)).toEqual(unavailable);
    }
    authorizeWorkbench.mockRejectedValueOnce(new Error(root)).mockResolvedValue(null);
    expect(await read(access, target)).toEqual(unavailable);
    expect(await read(access, target)).toEqual(unavailable);
    const board = await readSupervisorTaskBoard(root, undefined, f.run);
    const tasks = board.standaloneRuns![0]!.tasks;
    expect(tasks.map(task => task.status)).toEqual(['completed', 'running', 'planned']);
    expect(tasks[2]!.executionSession).toBeUndefined();
    expect(tasks[1]!.standalone!.items).toEqual(rows(f.materialized).map(({ itemId, ordinal, displayName, digest }) => ({
      itemId, ordinal, displayName, digest, revision: 0, artifactRefs: [],
    })));
    expect(JSON.stringify(board)).not.toMatch(/batchKey|pageId|reviewState/);
    expect(await f.inspect()).toEqual(f.materialized);
  });

  it('篡改冻结边或行记录时在工作台授权前拒绝，读取不修复账本', async () => {
    const f = await setup();
    const ledger = f.materialized;
    const reversed = [...rows(ledger)].reverse();
    for (const workItems of [
      ledger.workItems.map((item, i) => i === 2 ? { ...item, dependsOn: [] } : item),
      ledger.workItems.map(item => item.batch ? { ...item, batch: { ...item.batch, items: reversed } } : item),
    ]) {
      const bytes = JSON.stringify({ ...ledger, workItems });
      await writeFile(f.file, bytes);
      expect(await readStandaloneBatchProgress(f.access, f.target)).toEqual(unavailable);
      expect(await readFile(f.file, 'utf8')).toBe(bytes);
    }
    expect(f.authorizeWorkbench).not.toHaveBeenCalled();
  });

  it('同名文件在不同运行间拒绝混用，切换登记页面后旧定位失效', async () => {
    const prepare = async () => {
      const f = await setup();
      const { claims, ports } = await f.claim(f.materialized, 1);
      const worker = await f.worker(claims[0]!);
      const result = await worker.run({ ...ports, resolveIdentity: f.ports.resolveIdentity });
      await f.store.submitStandaloneItemResult(worker.claim, result);
      const view = await f.read();
      return { ...f, view, query: f.select(view, 0) };
    };
    const a = await prepare();
    const b = await prepare();
    expect(a.view.items[0]!.artifacts[0]!.digest).toBe(b.view.items[0]!.artifacts[0]!.digest);
    expect(a.query.ref).not.toBe(b.query.ref);
    expect(await readStandaloneBatchCandidate(a.access, b.query)).toEqual(unavailable);
    expect(await readStandaloneBatchCandidate(b.access, { ...b.query, ref: a.query.ref })).toEqual(unavailable);
    expect(await readStandaloneBatchCandidate({ ...b.access, userId: 'other' }, b.query)).toEqual(unavailable);
    b.authorizeWorkbench.mockResolvedValue({ ...b.registration, pageId: 'replacement' });
    expect(await readStandaloneBatchCandidate(b.access, b.query)).toEqual(unavailable);
    const changed = await b.read(cursorOf(b.view));
    expect(changed).toMatchObject({ mode: 'full', pageId: 'replacement' });
    expect(changed.batchKey).not.toBe(b.query.batchKey);
  });

  it('失败、待补料、未确认退出分别计数，过滤含路径和会话标识的诊断', async () => {
    const f = await setup();
    const { claims } = await f.claim(f.materialized, 4);
    const reason = 'PRIVATE ' + root + '/issue acb-' + 'b'.repeat(32);
    await f.store.recordStandaloneItemIssue(claims[0]!, { status: 'failed', stopped: true, reason });
    await f.store.recordStandaloneItemIssue(claims[1]!, { status: 'needs_input', stopped: true, reason });
    await f.store.recordStandaloneItemIssue(claims[2]!, { status: 'unknown', stopped: false, reason });
    const full = await f.read();
    expect(full.counts).toEqual({
      total: 20, pending: 16, running: 1, submitted: 0, needs_input: 1, failed: 1, unknown: 1, canceled: 0,
    });
    expect(full.items.slice(0, 3).map(row => row.issue?.status)).toEqual(['failed', 'needs_input', 'unknown']);
    expect(full.items[2]).toMatchObject({ status: 'unknown', reviewState: 'not_ready', issue: { reason: '本项执行状态待核对' } });
    expect(full.items.every(row => !row.artifactRefs.length)).toBe(true);
    expectPublic(full);
  });
});
