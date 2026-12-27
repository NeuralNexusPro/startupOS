// @vitest-environment node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import {
  CollaborationMutationConflictError, FileCollaborationMutationLock, StandaloneBoardHost, StandaloneItemCapacity,
  StandaloneItemResumeAccessError, isStandaloneItemHistoryQuery, isStandaloneItemResumeRequest,
  readStandaloneBatchProgress, readStandaloneItemHistory, readStandaloneWorkerSession, readSupervisorTaskBoard,
  type StandaloneItemHost, type StandaloneItemResumeRequest, type StandaloneItemToolParameters,
  type StandaloneRunLedger, type StandaloneWorkerRequest,
} from '../index';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';
import { toolName } from './standalone-batch-fixture';
import { bytes, collect, fixture, root, sha, userId } from './standalone-item-fixture';

const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const failed = { status: 'failed', reason: '导入失败', stopped: true } as const;
const waiting = { status: 'needs_input', reason: '缺少尺寸', stopped: true } as const;
const note = '直径为 38 mm';
const reference = 'authorized-dimensions';
const attachment = Buffer.from('width=38');

function target(ledger: StandaloneRunLedger, index = 0) {
  const row = rows(ledger)[index]!;
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: row.workItemId, itemId: row.itemId,
  };
}

function command(ledger: StandaloneRunLedger, index = 0, operationId = 'resume-1') {
  const row = rows(ledger)[index]!;
  return {
    ...target(ledger, index), operationId, attemptId: row.workerAttempts!.at(-1)!.attemptId,
    expectedItemRevision: row.revision,
  };
}

async function setup(count = 1, review?: 'parent') {
  const f = await fixture(count, 4, false, review);
  const { runId, scope: { definitionId } } = f.materialized;
  const run = { definitionId, runId };
  const access = { ...run, userId };
  const file = path.join(f.artifacts, '../ledger.json');
  const disk = () => readFile(file, 'utf8');
  const inspect = () => f.store.inspectStandaloneRun(definitionId, runId);
  const history = (index = 0) => readStandaloneItemHistory(access, target(f.materialized, index));
  const board = async () => (await readSupervisorTaskBoard(root, undefined, run)).standaloneRuns![0]!.tasks[1]!.standalone!.items!;
  const extra = path.join(f.inputRoot, 'dimensions.txt');
  await writeFile(extra, attachment);
  const authorizeSupplement = vi.fn<Parameters<NonNullable<StandaloneItemHost['authorizeSupplement']>>,
    ReturnType<NonNullable<StandaloneItemHost['authorizeSupplement']>>>(async scope =>
    scope.runId === runId && scope.reference === reference ? {
      scope, inputRoot: f.inputRoot, relativePath: 'dimensions.txt', inputBytes: attachment.length, digest: sha(attachment),
    } : null);
  const host = { ...f.host, authorizeSupplement };
  const restart = (deps: Parameters<typeof f.restart>[0] = {}) =>
    f.restart({ standaloneItemHost: host, ...deps });
  const store = restart();
  const claim = (ledger = f.materialized) => store.claimStandaloneItems({
    ...run, workItemId: ledger.workItems[1]!.id, expectedRunRevision: ledger.revision,
    expectedWorkItemRevision: ledger.workItems[1]!.revision,
  });
  const report = async (issue: typeof failed | typeof waiting = waiting) => {
    const grant = await claim();
    return store.recordStandaloneItemIssue(grant.claims[0]!, issue);
  };
  return { ...f, run, access, file, disk, inspect, history, board, extra, authorizeSupplement, host, restart, store, claim, report };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function deliver(params: StandaloneItemToolParameters) {
  const primary = await collect(params.readInput());
  const extra = params.readSupplement ? await collect(params.readSupplement()) : Buffer.alloc(0);
  const data = Buffer.concat([primary, extra, Buffer.from(params.source.supplement?.note ?? '')]);
  const outputs = await Promise.all(['glb', 'step'].map(ext => params.writeOutput('model.' + ext, bytes(data))));
  return { content: [], details: { source: params.source, input: params.input, outputs } };
}

function controlled(f: Setup) {
  const contracts = new SolutionExecutionContractStore(root);
  const errors = vi.fn();
  const calls: StandaloneItemToolParameters[] = [];
  const prompts: string[] = [];
  const firstWave = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const execute = vi.fn(async (request: StandaloneWorkerRequest) => {
    const sessionId = standaloneWorkerSessionId(request);
    await request.onSessionStarted!(sessionId);
    const collection = request.upstreamArtifacts[0]!.collection!;
    const third = collection.manifest.items[2]!;
    const file = third.artifacts[0]!;
    const output = await collection.readFile(third.itemId, file.ref, collect);
    await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), output);
    return { sessionId, evidenceText: '已汇总' };
  });
  function create(capacity = new StandaloneItemCapacity(4)) {
    const service = new StandaloneBoardHost({
      load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
    }, {
      root, capabilities: { supportsForEach: true }, capacity, onError: errors,
      dependencies: {
        standaloneItemHost: f.host,
        standaloneBatchHost: {
          userId, toolName, authorize: async scope => ({
            scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs: f.listInputs,
          }),
        },
      },
      ports: { resolveIdentity: f.ports.resolveIdentity!, worker: { execute } },
    });
    // Install only a controlled Pi tool after the scheduler really won the claim.
    const claim = service.store.claimStandaloneItems.bind(service.store);
    vi.spyOn(service.store, 'claimStandaloneItems').mockImplementation(async request => {
      const grant = await claim(request);
      for (const token of grant.claims) {
        const worker = await f.worker(token);
        worker.execute.mockImplementationOnce(async (_call, raw) => {
          const params = raw as StandaloneItemToolParameters;
          calls.push(params);
          prompts.push(worker.session.prompt.mock.calls[0]![0]);
          peak = Math.max(peak, ++active);
          if (active === Math.min(4, f.inputs.length)) firstWave.resolve();
          try {
            await firstWave.promise;
            const i = rows(f.materialized).findIndex(row => row.itemId === token.itemId);
            if (token.itemRevision === 1 && (i === 2 || i === 6)) {
              await collect(params.readInput());
              return { content: [], details: { source: params.source, issue: i === 2 ? waiting : failed } };
            }
            return await deliver(params);
          } finally { active--; }
        });
      }
      return grant;
    });
    return service;
  }
  return { create, calls, prompts, execute, errors, peak: () => peak };
}

describe('ACB.11-C1/C2/C7 单项回队，按冻结上限自动完成集合验收', () => {
  it('20 项 18/1/1 后重启，仅补第 3 项和重试第 7 项，峰值 4、22 次建模、一次正式汇总、零审批', async () => {
    const f = await setup(20);
    const sim = controlled(f);
    const first = sim.create();
    await first.advance(f.run);
    await first.drain();
    first.close();
    expect(sim.errors).not.toHaveBeenCalled();
    const original = await f.inspect();
    const progress = async () => readStandaloneBatchProgress({
      ...f.access, authorizeWorkbench: async scope => ({ scope, pageId: 'report', capability: 'batch-progress' }),
    }, { ...f.run, workItemId: original.workItems[1]!.id, observerWorkItemId: original.workItems[2]!.id });
    expect(await progress()).toMatchObject({
      counts: { submitted: 18, needs_input: 1, failed: 1 },
      stage: { issues: [{ ordinal: 3, status: 'needs_input' }, { ordinal: 7, status: 'failed' }] },
    });
    expect(sim.calls).toHaveLength(20);
    expect(sim.execute).not.toHaveBeenCalled();
    expect((await f.board())[2]).toMatchObject({ status: 'needs_input', resumeAction: 'supplementItem' });
    const supply = { ...command(original, 2), action: 'supplementItem' as const, note, reference };
    const retry = { ...command(original, 6, 'retry-7'), action: 'retryItem' as const };
    const pool = new StandaloneItemCapacity(0);
    const second = sim.create(pool);
    await second.recover({ ...f.run, operationId: 'recover' });
    const receipts = await Promise.all([second.resumeItem(f.access, supply), second.resumeItem(f.access, supply)]);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0]).toMatchObject({ status: 'queued', itemRevision: 3, revision: original.revision + 1 });
    await second.drain();
    const queued = await f.inspect();
    expect(rows(queued)).toEqual(rows(original).map((row, index) => index !== 2 ? row : {
      ...row, status: 'pending', revision: row.revision + 1,
    }));
    const queuedView = await progress();
    expect(queuedView.status).toBe('available');
    if (queuedView.status !== 'available') throw new Error('读取进度失败');
    expect(queuedView.stage).toBeUndefined();
    expect(queuedView.items[2]).not.toHaveProperty('issue');
    expect(queuedView.items[2]).not.toHaveProperty('attemptId');
    expect((await f.board())[2]).toMatchObject({ status: 'pending', previousAttemptIds: [supply.attemptId] });
    expect(sim.calls).toHaveLength(20);
    await expect(second.resumeItem(f.access, { ...supply, note: '改用 39 mm' })).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    pool.setLimit(4);
    await second.drain();
    expect(sim.errors).not.toHaveBeenCalled();
    const nineteen = await f.inspect();
    expect(rows(nineteen).filter(row => row.status === 'submitted')).toHaveLength(19);
    expect(rows(nineteen).filter((_, i) => i !== 2)).toEqual(rows(original).filter((_, i) => i !== 2));
    expect(sim.execute).not.toHaveBeenCalled();
    expect(sim.prompts.at(-1)).toContain(note);
    expect(sim.prompts.at(-1)).not.toContain(reference);
    expect(sim.calls[20]!.source).toMatchObject({
      itemId: supply.itemId, inputRef: 'drawing-2', digest: sha(f.inputs[2]!),
      supplement: { note, reference, digest: sha(attachment) },
    });
    const contender = sim.create(pool);
    const competing = await Promise.allSettled([
      second.resumeItem(f.access, retry), contender.resumeItem(f.access, { ...retry, operationId: 'other-window' }),
    ]);
    expect(competing.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(competing.find(result => result.status === 'rejected')).toMatchObject({
      reason: expect.any(CollaborationMutationConflictError),
    });
    await Promise.all([second.drain(), contender.drain()]);
    expect(sim.errors).not.toHaveBeenCalled();
    const done = await f.inspect();
    expect(done.status).toBe('completed');
    expect(rows(done).every(row => row.status === 'submitted')).toBe(true);
    for (const [i, row] of rows(done).entries()) {
      const before = rows(original)[i]!;
      if (i !== 2 && i !== 6) { expect(row).toEqual(before); continue; }
      expect(row).toMatchObject({ ordinal: before.ordinal, itemId: before.itemId, inputRef: before.inputRef, digest: before.digest });
      expect(row.workerAttempts).toHaveLength(2);
      expect(row.workerAttempts![0]).toEqual(before.workerAttempts![0]);
      const history = await f.history(i);
      expect(history).toMatchObject({
        status: 'available', itemStatus: 'submitted', attempts: [
          { attemptId: before.workerAttempts![0]!.attemptId, confirmed: true, reason: i === 2 ? '缺少尺寸' : '导入失败' },
          { attemptId: row.workerAttempts![1]!.attemptId, confirmed: true, evidenceHash: row.workerAttempts![1]!.submission!.receipt.evidenceHash },
        ],
      });
      expect(JSON.stringify(history)).not.toMatch(/acb-[a-f0-9]{32}|grant-1|authorized-dimensions|38 mm|sessionId|ownerId|toolCallId/);
      for (const attempt of row.workerAttempts!) {
        const locator = { ...target(done, i), attemptId: attempt.attemptId };
        expect(await readStandaloneWorkerSession(f.access, locator)).toMatchObject({ status: 'available' });
        if (attempt.submission) expect(await second.store.readStandaloneItemResult(locator)).toMatchObject({ status: 'available' });
      }
    }
    expect(await readFile(path.join(f.artifacts, done.workItems[2]!.artifactPath!)))
      .toEqual(Buffer.concat([f.inputs[2]!, attachment, Buffer.from(note)]));
    expect(sim.calls).toHaveLength(22);
    expect(new Set(sim.calls.map(call => call.source.sessionId)).size).toBe(22);
    expect(sim.peak()).toBe(4);
    expect(sim.execute).toHaveBeenCalledOnce();
    expect(done.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    expect(done.operations.filter(op => op.kind === 'decision')).toHaveLength(0);
    expect(done.workItems.some(item => item.status === 'waiting_hitl' || item.approvalReceipt)).toBe(false);
    expect(f.listInputs).toHaveBeenCalledOnce();
    const disk = await f.disk();
    expect(await contender.resumeItem(f.access, supply)).toEqual(receipts[0]);
    await contender.drain();
    expect(await f.disk()).toBe(disk);
    expect(sim.execute).toHaveBeenCalledOnce();
    second.close();
    contender.close();
  });
});

describe('ACB.11-C1/C2 受信资料、操作号和原始输入', () => {
  it.each(['note', 'reference'] as const)('只提供 %s，未派发恢复、正式提交和人工验收均绑定当次资料', async kind => {
    const f = await setup(1, 'parent');
    const original = await f.report();
    const request = { ...command(original), action: 'supplementItem' as const, ...(kind === 'note' ? { note } : { reference }) };
    const accepted = await f.store.resumeStandaloneItem(f.access, request);
    const grant = await f.claim(accepted.ledger);
    const first = grant.claims[0]!;
    const recovered = await f.restart({
      clock: () => new Date(Date.now() + 600_000),
      inspectStandaloneItemRecovery: async ({ ownerId, attempt }) => ({
        ownerId, attempt, state: 'not_dispatched', proofDigest: sha('no dispatch'),
      }),
    }).reconcileStandaloneItem({ claim: first, operationId: 'recover', expectedItemRevision: first.itemRevision });
    const current = await f.claim(recovered.ledger);
    const worker = await f.worker(current.claims[0]!);
    worker.execute.mockImplementationOnce((_call, raw) => deliver(raw as StandaloneItemToolParameters));
    const result = await worker.run({ ...current.ports, resolveIdentity: f.ports.resolveIdentity });
    expect(result.receipt.source.supplement).toEqual(kind === 'note' ? { note } : { reference, digest: sha(attachment) });
    const submitted = await f.store.submitStandaloneItemResult(current.claims[0]!, result);
    const parent = submitted.workItems[1]!;
    const final = await f.store.finalizeStandaloneBatch({ ...f.run, workItemId: parent.id });
    expect(final.ledger.workItems[1]!.status).toBe('waiting_hitl');
    expect(final.ledger.workItems[2]!.status).toBe('pending');
    const before = await f.disk();
    await expect(f.store.resumeStandaloneItem(f.access, {
      ...command(final.ledger, 0, 'forbidden'), action: 'retryItem',
    })).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    expect(await f.disk()).toBe(before);
    expect(await f.history()).toMatchObject({ attempts: [
      { status: 'needs_input', resumedBy: 'supplementItem' }, { status: 'not_dispatched' }, { status: 'submitted' },
    ] });
  });

  it('重复失败仍携带已核验的补充说明；并发同号只排队一次，旧成功永远不能提交', async () => {
    const f = await setup();
    const original = await f.report();
    const next = await f.store.resumeStandaloneItem(f.access, { ...command(original), action: 'supplementItem', note });
    const grant = await f.claim(next.ledger);
    const first = await f.worker(grant.claims[0]!);
    first.execute.mockImplementationOnce((_call, raw) => deliver(raw as StandaloneItemToolParameters));
    const stale = await first.run({ ...grant.ports, resolveIdentity: f.ports.resolveIdentity });
    const issue = await f.store.recordStandaloneItemIssue(first.claim, failed);
    const request = { ...command(issue, 0, 'retry-2'), action: 'retryItem' as const };
    const receipts = await Promise.all([f.store, f.restart()].map(store => store.resumeStandaloneItem(f.access, request)));
    expect(receipts.map(result => result.replayed).sort()).toEqual([false, true]);
    expect(receipts[0]!.receipt).toEqual(receipts[1]!.receipt);
    await expect(f.store.submitStandaloneItemResult(first.claim, stale)).rejects.toThrow();
    const newGrant = await f.claim(await f.inspect());
    expect(newGrant.claims).toHaveLength(1);
    const second = await f.worker(newGrant.claims[0]!);
    second.execute.mockImplementationOnce((_call, raw) => deliver(raw as StandaloneItemToolParameters));
    const success = await second.run({ ...newGrant.ports, resolveIdentity: f.ports.resolveIdentity });
    expect(success.receipt.source.supplement).toEqual({ note });
    expect(success.sessionId).not.toBe(stale.sessionId);
    expect(success.receipt.outputs[0]!.ref).not.toBe(stale.receipt.outputs[0]!.ref);
    await f.store.submitStandaloneItemResult(second.claim, success);
    const before = await f.disk();
    await expect(f.store.submitStandaloneItemResult(first.claim, stale)).rejects.toThrow();
    await expect(f.store.renewStandaloneItemLease({ claim: first.claim, operationId: 'late' })).rejects.toThrow();
    expect((await f.restart().resumeStandaloneItem(f.access, request)).receipt).toEqual(receipts[0]!.receipt);
    expect(await f.disk()).toBe(before);
    expect(rows(await f.inspect())[0]!.workerAttempts?.at(-1)?.submission?.receipt).toEqual(success.receipt);
  });

  it('拒绝替图、空说明、伪造凭据、同号异载荷、错误问题类型与跨项命令', async () => {
    const f = await setup(2);
    const grant = await f.claim();
    await f.store.recordStandaloneItemIssue(grant.claims[0]!, waiting);
    const snapshot = await f.store.recordStandaloneItemIssue(grant.claims[1]!, failed);
    const request = { ...command(snapshot), action: 'supplementItem' as const, note };
    const old = await f.disk();
    expect(isStandaloneItemResumeRequest(request)).toBe(true);
    for (const patch of [
      { note: '' }, { note: ' \n\t ' }, { note: '\u200b' }, { note: 'a'.repeat(4001) }, { note: '/private/image' },
      { note: 'token=xyz' }, { reference: '../drawing' }, { reference: 'https://server/ref' },
      { userId }, { inputRef: 'new-drawing' }, { digest: sha('new-drawing') }, { action: 'retryItem' },
      { sessionId: 'session' }, { ownerId: 'owner' }, { operationId: '' }, { expectedItemRevision: 0.2 },
    ]) {
      const bad = { ...request, ...patch };
      expect(isStandaloneItemResumeRequest(bad)).toBe(false);
      await expect(f.store.resumeStandaloneItem(f.access, bad as StandaloneItemResumeRequest)).rejects.toBeInstanceOf(TypeError);
    }
    for (const bad of [
      { ...command(snapshot), action: 'retryItem' as const },
      { ...request, itemId: rows(snapshot)[1]!.itemId },
      { ...request, expectedItemRevision: 1 }, { ...request, attemptId: 'old' },
      { ...request, operationId: grant.claims[0]!.claimOperationId },
      { ...request, ...command(snapshot, 1) },
    ]) await expect(f.store.resumeStandaloneItem(f.access, bad)).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    expect(await f.disk()).toBe(old);
    await f.store.resumeStandaloneItem(f.access, request);
    const queued = await f.disk();
    for (const bad of [
      { ...request, reference }, { ...request, note: '新的回答' }, { ...request, expectedItemRevision: 1 },
      { ...command(snapshot, 1), action: 'retryItem' as const },
    ]) await expect(f.store.resumeStandaloneItem(f.access, bad)).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    expect(await f.disk()).toBe(queued);
  });

  it.each(['primary', 'supplement', 'foreign', 'revoked', 'batch', 'input-grant', 'alias'] as const)(
    '受理前或锁内 %s 失效，保留原问题与原账本', async fault => {
      const f = await setup();
      const ledger = await f.report();
      const request = { ...command(ledger), action: 'supplementItem' as const, reference };
      const old = await f.disk();
      const lock = new FileCollaborationMutationLock(root);
      const store = f.restart({
        mutationLock: {
          async withLock(id, work) {
            if (fault === 'primary') await writeFile(path.join(f.inputRoot, f.names[0]!), '替换图纸');
            if (fault === 'supplement') await writeFile(f.extra, 'width=39');
            if (fault === 'revoked') f.authorizeSupplement.mockResolvedValue(null);
            if (fault === 'input-grant') f.authorize.mockRejectedValue(new Error(root + ' credentials'));
            return lock.withLock(id, work);
          },
        },
        ...(fault === 'batch' ? { standaloneBatchHost: { userId, toolName, authorize: async () => null } } : {}),
      });
      if (fault === 'foreign') f.authorizeSupplement.mockImplementation(async scope => ({
        scope: { ...scope, runId: 'other' }, inputRoot: f.inputRoot, relativePath: 'dimensions.txt',
        inputBytes: attachment.length, digest: sha(attachment),
      }));
      if (fault === 'alias') f.authorizeSupplement.mockImplementation(async scope => ({
        scope, inputRoot: f.inputRoot, relativePath: f.names[0]!, inputBytes: f.inputs[0]!.length, digest: sha(f.inputs[0]!),
      }));
      await expect(store.resumeStandaloneItem(f.access, request)).rejects.toBeInstanceOf(StandaloneItemResumeAccessError);
      expect(await f.disk()).toBe(old);
      expect(await f.history()).toMatchObject({ itemStatus: 'needs_input', attempts: [{ reason: '缺少尺寸' }] });
    },
  );

  it('排队期间撤销补料，获得名额前恢复原问题，不创建尝试或会话，可按新版本补充说明', async () => {
    const f = await setup();
    const original = await f.report();
    const request = { ...command(original), action: 'supplementItem' as const, reference };
    const pool = new StandaloneItemCapacity(0);
    const sim = controlled(f);
    const service = sim.create(pool);
    const accepted = await service.resumeItem(f.access, request);
    await service.drain();
    f.authorizeSupplement.mockResolvedValue(null);
    pool.setLimit(1);
    await service.drain();
    expect(sim.errors).not.toHaveBeenCalled();
    expect(sim.calls).toHaveLength(0);
    expect(pool.available).toBe(1);
    const restored = await f.inspect();
    expect(rows(restored)[0]).toEqual({ ...rows(original)[0], revision: accepted.itemRevision + 1 });
    expect(await f.history()).toMatchObject({ itemStatus: 'needs_input', resumeAction: 'supplementItem',
      attempts: [{ status: 'needs_input', reason: '缺少尺寸' }] });
    expect(await service.resumeItem(f.access, request)).toEqual(accepted);
    await service.drain();
    expect(await f.inspect()).toEqual(restored);
    service.close();
    const replaced = await f.store.resumeStandaloneItem(f.access, {
      ...command(restored, 0, 'replacement'), action: 'supplementItem', note,
    });
    const grant = await f.claim(replaced.ledger);
    const worker = await f.worker(grant.claims[0]!);
    worker.execute.mockImplementationOnce((_call, raw) => deliver(raw as StandaloneItemToolParameters));
    const result = await worker.run({ ...grant.ports, resolveIdentity: f.ports.resolveIdentity });
    expect(result.receipt.source.supplement).toEqual({ note });
    await f.store.submitStandaloneItemResult(worker.claim, result);
    expect(rows(await f.inspect())[0]!.status).toBe('submitted');
  });

  it('工具没有读取额外资料时不得用原图产物冒充本轮补料结果', async () => {
    const f = await setup();
    const snapshot = await f.report();
    const accepted = await f.store.resumeStandaloneItem(f.access, { ...command(snapshot), action: 'supplementItem', reference });
    const grant = await f.claim(accepted.ledger);
    const worker = await f.worker(grant.claims[0]!);
    worker.execute.mockImplementationOnce((_call, raw) => deliver({ ...(raw as StandaloneItemToolParameters), readSupplement: undefined }));
    await expect(worker.run({ ...grant.ports, resolveIdentity: f.ports.resolveIdentity })).rejects.toThrow();
    expect(rows(await f.inspect())[0]!.workerAttempts?.at(-1)?.submission).toBeUndefined();
  });

  it('提交前撤销资料授权不能晋升', async () => {
    const f = await setup();
    const snapshot = await f.report();
    const accepted = await f.store.resumeStandaloneItem(f.access, { ...command(snapshot), action: 'supplementItem', reference });
    const grant = await f.claim(accepted.ledger);
    const worker = await f.worker(grant.claims[0]!);
    worker.execute.mockImplementationOnce((_call, raw) => deliver(raw as StandaloneItemToolParameters));
    const result = await worker.run({ ...grant.ports, resolveIdentity: f.ports.resolveIdentity });
    const old = await f.disk();
    f.authorizeSupplement.mockResolvedValue(null);
    await expect(f.store.submitStandaloneItemResult(worker.claim, result)).rejects.toThrow();
    expect(await f.disk()).toBe(old);
    expect(rows(await f.inspect())[0]!.status).toBe('running');
  });
});

describe('ACB.11-C5 单项命令与只读历史', () => {
  it('运行中、失联、错误主体、跨运行和无能力均不可重发；确认退出后仅原项可重试', async () => {
    const f = await setup();
    const grant = await f.claim();
    const active = grant.claims[0]!;
    const retry = (snapshot: StandaloneRunLedger) => ({ ...command(snapshot), action: 'retryItem' as const });
    await expect(f.store.resumeStandaloneItem(f.access, retry(grant.ledger))).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    const unknown = await f.store.recordStandaloneItemIssue(active, {
      status: 'unknown', stopped: false, reason: root + ' token=secret acb-' + 'a'.repeat(32),
    });
    const old = await f.disk();
    const query = target(unknown);
    expect(isStandaloneItemHistoryQuery(query)).toBe(true);
    expect(isStandaloneItemHistoryQuery({ ...query, sessionId: 'other' })).toBe(false);
    for (const access of [{ ...f.access, userId: 'other' }, { ...f.access, runId: 'other' }, { ...f.access, definitionId: 'other' }]) {
      expect(await readStandaloneItemHistory(access, query)).toEqual({ status: 'unavailable' });
      await expect(f.store.resumeStandaloneItem(access, retry(unknown))).rejects.toBeInstanceOf(StandaloneItemResumeAccessError);
    }
    await expect(f.store.resumeStandaloneItem(f.access, retry(unknown))).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    await expect(f.store.resumeStandaloneItem(f.access, { ...retry(unknown), runId: 'other' })).rejects.toBeInstanceOf(StandaloneItemResumeAccessError);
    const history = await f.history();
    expect(history).toMatchObject({ status: 'available', itemStatus: 'unknown', attempts: [{ status: 'unknown' }] });
    expect(JSON.stringify(history)).not.toMatch(/acb-|token|secret|sessionId|ownerId/);
    expect(JSON.stringify(history)).not.toContain(root);
    expect(history).not.toHaveProperty('resumeAction');
    expect(await f.history()).toEqual(history);
    expect(await f.disk()).toBe(old);
    await expect(f.restart({ standaloneItemHost: undefined }).resumeStandaloneItem(f.access, retry(unknown)))
      .rejects.toBeInstanceOf(StandaloneItemResumeAccessError);
    const observer = f.restart({ inspectStandaloneItemRecovery: async ({ attempt, ownerId }) => ({
      attempt, ownerId, state: 'exited', proofDigest: sha('trusted exit'),
    }) });
    const result = await observer.reconcileStandaloneItem({
      claim: active, expectedItemRevision: rows(unknown)[0]!.revision, operationId: 'confirm-exit',
    });
    expect(await f.history()).toMatchObject({ itemStatus: 'failed', resumeAction: 'retryItem' });
    await expect(f.store.resumeStandaloneItem(f.access, retry(unknown))).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    await expect(f.store.resumeStandaloneItem(f.access, { ...retry(result.ledger), attemptId: 'other' }))
      .rejects.toBeInstanceOf(CollaborationMutationConflictError);
    await expect(f.store.resumeStandaloneItem(f.access, retry(result.ledger))).resolves.toMatchObject({ replayed: false });
    const after = await f.inspect();
    const next = await f.claim(after);
    expect(next.claims).toHaveLength(1);
    expect(next.claims[0]!.attemptId).not.toBe(active.attemptId);
    expect(rows(await f.inspect())[0]!.workerAttempts).toHaveLength(2);
  });

  it('取消在受理锁之前落账，不触发认领；关闭的宿主拒绝受理', async () => {
    const f = await setup();
    const ledger = await f.report(failed);
    const request = { ...command(ledger), action: 'retryItem' as const };
    const lock = new FileCollaborationMutationLock(root);
    const store = f.restart({
      mutationLock: {
        async withLock(id, work) {
          await f.store.cancelStandaloneBatch({ ...f.run, operationId: 'cancel', expectedRunRevision: ledger.revision });
          return lock.withLock(id, work);
        },
      },
    });
    await expect(store.resumeStandaloneItem(f.access, request)).rejects.toBeInstanceOf(CollaborationMutationConflictError);
    expect(await f.history()).toMatchObject({ stopped: true, itemStatus: 'failed' });
    expect(await f.history()).not.toHaveProperty('resumeAction');
    expect(rows(await f.inspect())).toEqual(rows(ledger));
    const sim = controlled(f);
    const service = sim.create();
    service.close();
    await expect(service.resumeItem(f.access, request)).rejects.toThrow('关闭');
    expect(sim.calls).toHaveLength(0);
  });

  it('重放拒绝篡改补料、来源尝试、版本和操作，读取不修复账本', async () => {
    const f = await setup();
    const ledger = await f.report();
    const result = await f.store.resumeStandaloneItem(f.access, { ...command(ledger), action: 'supplementItem', note, reference });
    const operation = result.ledger.operations.at(-1)!;
    const payload = operation.resumption!;
    for (const patch of [
      { resumption: { ...payload, supplement: { ...payload.supplement, note: '替换说明' } } },
      { resumption: { ...payload, expectedItemRevision: 99 } },
      { workerAttemptId: 'other' }, { payloadHash: sha('forged') }, { kind: 'item-issue' },
    ]) {
      const text = JSON.stringify({ ...result.ledger, operations: [...ledger.operations, { ...operation, ...patch }] });
      await writeFile(f.file, text);
      await expect(f.inspect()).rejects.toThrow();
      expect(await f.history()).toEqual({ status: 'unavailable' });
      expect(await f.disk()).toBe(text);
    }
  });
});
