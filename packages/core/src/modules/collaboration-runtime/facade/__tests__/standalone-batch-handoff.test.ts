// @vitest-environment node
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { FileCollaborationMutationLock, type CollaborationMutationLockPort } from '../contract-execution';
import {
  buildStandaloneWorkerPrompt, originOSStandaloneWorker, standaloneWorkerSessionId, type StandaloneWorkerRequest,
} from '../standalone-agent-worker';
import { readStandaloneDeliverables, readStandaloneDeliverableFile } from '../index';
import { standaloneBatchCollection } from '../standalone-batch-collection';
import { writeStandaloneSummary } from '../standalone-batch-files';
import { standaloneBatchDecisionPayloadHash } from '../standalone-batch-handoff';
import type { StandaloneBatchUpstream } from '../standalone-batch-upstream';
import { StandaloneBoardHost, type StandaloneBoardHostOptions } from '../standalone-board-host';
import { advanceStandaloneBoardRun } from '../standalone-board';
import { itemOutputDirectory } from '../standalone-item-files';
import { appendItemChanges, confirmItemSession, itemClaimOperation } from '../standalone-item-ledger';
import { executeStandaloneWorkItem } from '../standalone-run-executor';
import type { StandaloneBatchItemAttempt, StandaloneRunLedger } from '../standalone-work-item-plan';
import { readSupervisorTaskBoard } from '../task-board-projection';
import { installAgent, toolName } from './standalone-batch-fixture';
import { collect, fixture, root, sha, userId } from './standalone-item-fixture';

const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;

async function setup(count = 2, review?: 'parent' | 'sibling' | 'html') {
  const f = await fixture(count, 4, false, review);
  const { runId, scope: { definitionId } } = f.materialized;
  const target = { definitionId, runId };
  const parent = f.materialized.workItems[1]!;
  const workItemId = parent.id;
  const report = f.materialized.workItems.at(-1)!;
  const file = path.join(f.artifacts, '../ledger.json');
  const manifest = path.join(f.artifacts, parent.artifactPath!);
  const inspect = () => f.store.inspectStandaloneRun(definitionId, runId);
  const board = async () => (await readSupervisorTaskBoard(root, undefined, target)).standaloneRuns![0]!.tasks;
  const disk = () => readFile(file, 'utf8');
  const deps = { hostId: 'owner', standaloneItemHost: f.host };
  const store = f.restart(deps);
  const errors = vi.fn();
  const contracts = new SolutionExecutionContractStore(root);
  const summarize = async (request: StandaloneWorkerRequest) => {
    const sessionId = standaloneWorkerSessionId(request);
    await request.onSessionStarted!(sessionId);
    await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), '已完成汇总');
    return { sessionId, evidenceText: '已完成汇总' };
  };
  const execute = vi.fn(summarize);
  const ports = { resolveIdentity: f.ports.resolveIdentity!, worker: { execute } };
  const create = (options: Partial<StandaloneBoardHostOptions> = {}) => new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, {
    root, capabilities: { supportsForEach: true }, ports, onError: errors,
    dependencies: { ...deps, standaloneBatchHost: {
      userId, toolName, authorize: async scope => ({
        scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs: f.listInputs,
      }),
    } },
    ...options,
  });
  const advance = (owner = store) => advanceStandaloneBoardRun(owner, target, root, ports);
  const submitAll = async () => {
    const grant = await store.claimStandaloneItems({
      ...target, workItemId, expectedRunRevision: f.materialized.revision, expectedWorkItemRevision: parent.revision,
    });
    for (const claim of [...grant.claims].reverse()) {
      const worker = await f.worker(claim);
      const result = await worker.run({ ...grant.ports, resolveIdentity: ports.resolveIdentity });
      await store.submitStandaloneItemResult(claim, result);
    }
    return inspect();
  };
  const withLock = (wait: () => Promise<void>) => {
    const lock = new FileCollaborationMutationLock(root);
    const mutationLock: CollaborationMutationLockPort = {
      async withLock(id, mutate) {
        await wait();
        return lock.withLock(id, mutate);
      },
    };
    return f.restart({ ...deps, mutationLock });
  };
  const output = async (ledger: StandaloneRunLedger) => {
    const receipt = rows(ledger)[0]!.workerAttempts!.at(-1)!.submission!.receipt;
    return path.join(await itemOutputDirectory(root, receipt.source), receipt.outputs[0]!.ref);
  };
  const approval = (ledger: StandaloneRunLedger) => ({
    ...target, workItemId, operationId: 'approve-' + ledger.revision, decision: 'approve' as const, approverName: '审核员',
    payloadHash: standaloneBatchDecisionPayloadHash({ decision: 'approve' }, ledger.workItems[1]!.workerReceipt!.evidenceHash),
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: ledger.workItems[1]!.revision,
  });
  return { ...f, target, workItemId, report, manifest, file, inspect, disk, board, store, execute, summarize, errors,
    create, advance, submitAll, withLock, output, approval, ports, itemPorts: f.ports };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

describe('ACB.10-C5 仅机器检查的自动交接', () => {
  it('无窗口，20 项最后一项落账后才自动交接，读取真实文件，重启和反复导出不重跑', async () => {
    const f = await setup(20);
    const host = f.create();
    const claim = host.store.claimStandaloneItems.bind(host.store);
    const release = Promise.withResolvers<void>();
    const others = Promise.withResolvers<void>();
    let done = 0;
    let started = 0;
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementation(async request => {
      const grant = await claim(request);
      for (const token of grant.claims) {
        const worker = await f.worker(token);
        if (started++ === 0) worker.execute.mockImplementationOnce(async (callId, parameters) => {
          await release.promise;
          return worker.runTool(callId, parameters);
        });
      }
      return grant;
    });
    const submit = host.store.submitStandaloneItemResult.bind(host.store);
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockImplementation(async (...args) => {
      const result = await submit(...args);
      if (++done === 19) others.resolve();
      return result;
    });
    let checked = false;
    f.execute.mockImplementationOnce(async request => {
      const upstream = request.upstreamArtifacts[0]!;
      expect(upstream.evidence).toBeUndefined();
      expect(upstream.path).toBeUndefined();
      const collection = upstream.collection!;
      expect(collection.manifest.items).toHaveLength(20);
      const [row, other] = collection.manifest.items;
      const file = row!.artifacts[0]!;
      expect(buildStandaloneWorkerPrompt(request)).not.toMatch(/PRIVATE_CONTENT|file-[a-f0-9]{64}|acb-[a-f0-9]{32}/);
      expect(sha(await collection.readFile(row!.itemId, file.ref, collect))).toBe(file.digest);
      await expect(collection.readFile(other!.itemId, file.ref, collect)).rejects.toThrow();
      checked = true;
      return f.summarize(request);
    });
    await host.advance(f.target);
    try {
      await Promise.race([others.promise, host.drain()]);
      expect(done).toBe(19);
      expect(f.execute).not.toHaveBeenCalled();
    } finally { release.resolve(); }
    await host.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(checked).toBe(true);
    const ledger = await f.inspect();
    expect(ledger.status).toBe('completed');
    expect(ledger.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    expect(ledger.operations.some(op => op.kind === 'decision')).toBe(false);
    const parent = ledger.workItems[1]!;
    expect(parent.workerAttempts).toBeUndefined();
    expect(parent.claimOperationId).toBeUndefined();
    expect(parent.workerReceipt?.sessionId).toBeUndefined();
    expect(parent.machineReceipt?.status).toBe('accepted');
    const expected = standaloneBatchCollection(ledger, parent.id)!;
    expect(JSON.parse(await readFile(f.manifest, 'utf8'))).toEqual(expected.manifest);
    expect(await f.store.readStandaloneEvidence(f.target.definitionId, ledger.runId, parent.id)).toBe(expected.evidenceText);
    const original = await f.disk();
    const entry = expected.manifest.items[1]!;
    const { itemId, attemptId, artifacts } = entry;
    const expired = f.execute.mock.calls[0]![0].upstreamArtifacts[0]!.collection!;
    await expect(expired.readFile(itemId, artifacts[0]!.ref, collect)).rejects.toThrow();
    host.close();
    const next = f.create();
    await next.recover({ ...f.target, operationId: 'restart' });
    for (let i = 0; i < 3; i++) {
      await next.advance(f.target);
      expect((await f.board()).some(task => task.acceptance)).toBe(false);
      expect(sha(await next.store.readStandaloneItemFile({
        ...f.target, workItemId: parent.id, itemId, attemptId,
      }, artifacts[0]!.ref, collect))).toBe(artifacts[0]!.digest);
    }
    await next.drain();
    expect(await f.disk()).toBe(original);
    expect(started).toBe(20);
    expect(f.execute).toHaveBeenCalledOnce();
    next.close();
  });

  it('两个独立 Node 宿主均在集合写入和正式认领时竞争相同版本，只有一个启动', async () => {
    const f = await setup();
    await f.submitAll();
    const children = [0, 1].map(() => fork(path.join(__dirname, 'standalone-batch-handoff-process.ts'), {
      execArgv: ['--import', 'tsx'], cwd: path.resolve(__dirname, '../../../../..'),
    }));
    const send = (message: object | string) => Promise.all(children.map(async child => {
      const next = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
      child.send(message);
      return (await next)[0] as unknown;
    }));
    try {
      expect(await send({ root, ...f.target, inputRoot: f.inputRoot,
        files: f.names.map((name, index) => ({ name, bytes: f.inputs[index]!.length })),
      })).toEqual([1, 1]);
      expect(await send('publish')).toEqual([2, 2]);
      const replies = await send('claim');
      expect(replies).toEqual([expect.objectContaining({ errors: [] }), expect.objectContaining({ errors: [] })]);
      const ledger = await f.inspect();
      expect(ledger.status).toBe('completed');
      const attempts = ledger.workItems[2]!.workerAttempts!;
      expect(attempts).toHaveLength(1);
      expect(replies.flatMap(reply => (reply as { calls: string[] }).calls)).toEqual([attempts[0]!.expectedSessionId]);
      expect(ledger.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    } finally { for (const child of children) child.kill(); }
  });

  it.each(['ok', 'html', 'revoked', 'extra', 'empty', 'long', 'text'] as const)(
    '受信汇总工具通过 Pi 唯一回执与集合复核后发布，结果 %s', async mode => {
      const f = await setup(1, mode === 'html' ? 'html' : undefined);
      await f.submitAll();
      const report = mode === 'html' ? '<!doctype html><html><body>已核对全部</body></html>' : '# 汇总\n已核对全部交付文件。\n';
      const file = path.join(f.artifacts, f.report.artifactPath!);
      let pi: Awaited<ReturnType<typeof installAgent>> | undefined;
      let input: StandaloneBatchUpstream | undefined;
      const execute = vi.fn(async (_id: string, raw: unknown) => {
        const params = raw as { mode: string; collections: StandaloneBatchUpstream[] };
        expect(params).toEqual({ mode: 'collection-report-v1', collections: [input] });
        const collection = params.collections[0]!;
        const row = collection.manifest.items[0]!;
        const artifact = row.artifacts[0]!;
        expect(sha(await collection.readFile(row.itemId, artifact.ref, collect))).toBe(artifact.digest);
        if (mode === 'revoked') f.authorize.mockRejectedValue(new Error('已撤权'));
        const details = mode === 'extra' ? { report, path: file }
          : { report: mode === 'empty' ? '  ' : mode === 'long' ? 'x'.repeat(100_001) : report };
        return { content: [{ type: 'text' as const, text: 'PRIVATE_CONTENT' }], details };
      });
      f.execute.mockImplementationOnce(async request => {
        pi = await installAgent(standaloneWorkerSessionId(request), mode === 'text' ? 'text' : 'normal');
        input = request.upstreamArtifacts[0]!.collection;
        return originOSStandaloneWorker.execute({ ...request, summaryTool: { ...pi.tools[0]!, execute } });
      });
      const result = await f.advance();
      expect(pi!.seen.length).toBeGreaterThan(0);
      for (const tools of pi!.seen) expect(tools).toEqual([toolName]);
      expect(pi!.execute).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(mode === 'text' ? 0 : 1);
      expect(pi!.session.getTools()).toEqual(pi!.tools);
      expect(JSON.stringify(pi!.pi.state.messages)).not.toMatch(/PRIVATE_CONTENT|file-[a-f0-9]{64}|已核对全部|read_batch_collection/);
      await expect(input!.recheck()).rejects.toThrow();
      if (mode === 'html') {
        expect(result.status).toBe('completed');
        const access = { ...f.target, userId, authorize: async () => true };
        const query = { ...f.target, workItemId: f.report.id };
        expect(await readFile(file, 'utf8')).toBe(report);
        expect((await f.board()).at(-1)?.output).not.toContain('<html>');
        const view = await readStandaloneDeliverables(access, query);
        if (view.status !== 'available') throw new Error('缺少汇总交付');
        const read = await readStandaloneDeliverableFile(access, { ...query, ref: view.files[0]!.ref, purpose: 'preview' });
        expect(read.status === 'available' && Buffer.from(read.bytes).toString()).toBe(report);
        expect(f.execute).toHaveBeenCalledTimes(1);
      } else if (mode === 'ok') {
        expect(result.status).toBe('completed');
        expect(await readFile(file, 'utf8')).toBe(report);
        expect(await f.store.readStandaloneEvidence(f.target.definitionId, result.runId, f.report.id)).toBe(report);
      } else {
        expect(result.workItems[2]!.status).toBe('revision');
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    });

  it('汇总报告拒绝逃逸、保留目录、目录和文件链接、覆盖及发布前撤权', async () => {
    const dir = await mkdtemp(path.join(root, 'report-'));
    const artifacts = path.join(dir, 'artifacts');
    const outside = path.join(dir, 'outside');
    await mkdir(artifacts);
    await mkdir(outside);
    const old = path.join(artifacts, 'existing.md');
    await writeFile(old, '原报告');
    await symlink(outside, path.join(artifacts, 'folder'));
    await symlink(path.join(outside, 'new.md'), path.join(artifacts, 'file'));
    await link(old, path.join(artifacts, 'hard'));
    const authorized = async () => {};
    for (const invalid of [undefined, '', '../x', '/x', 'a/./b', 'a//b', 'C:/x', 'a\\b', 'a/..', '.items/x',
      '.batch/x', 'evidence/x', 'folder/new.md', 'file', 'hard', 'existing.md']) {
      await expect(writeStandaloneSummary(artifacts, invalid, '新报告', authorized)).rejects.toThrow('汇总报告');
    }
    await expect(writeStandaloneSummary(path.join(artifacts, 'folder'), 'new.md', '新报告', authorized)).rejects.toThrow();
    const revoke = vi.fn(authorized).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('已撤权'));
    await expect(writeStandaloneSummary(artifacts, 'new.md', '新报告', revoke)).rejects.toThrow();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(await readdir(outside)).toEqual([]);
    expect((await readdir(artifacts)).sort()).toEqual(['existing.md', 'file', 'folder', 'hard']);
    expect(await readFile(old, 'utf8')).toBe('原报告');
  });

  it('默认 Pi Worker 在会话内调用受限集合工具，结束后撤销工具', async () => {
    const f = await setup();
    await f.submitAll();
    let pi: Awaited<ReturnType<typeof installAgent>> | undefined;
    f.execute.mockImplementationOnce(async request => {
      pi = await installAgent(standaloneWorkerSessionId(request), 'normal', {
        name: 'read_batch_collection', arguments: { workItemId: f.workItemId, offset: 0 },
      });
      const result = await originOSStandaloneWorker.execute(request);
      await writeFile(path.join(f.artifacts, request.item.artifactPath!), result.evidenceText);
      return result;
    });
    const ledger = await f.advance();
    expect(ledger.status).toBe('completed');
    expect(pi!.seen[0]).toContain('read_batch_collection');
    const messages = JSON.stringify(pi!.pi.state.messages);
    expect(messages).toContain(standaloneBatchCollection(ledger, f.workItemId)!.manifest.items[1]!.artifacts[1]!.ref);
    expect(messages).not.toContain('PRIVATE_CONTENT');
    expect(pi!.session.getTools()).toEqual(pi!.tools);
  });
});

describe('ACB.10-C7 仅重试汇总', () => {
  it('失败后不能靠查询、恢复、直接认领或 advance 重跑，双宿主仅接纳一次指定重试', async () => {
    const f = await setup();
    const before = await f.submitAll();
    f.execute.mockRejectedValueOnce(new Error('汇总失败'));
    const failed = await f.advance();
    const report = failed.workItems[2]!;
    expect(report.status).toBe('revision');
    expect(report.failureReason).toBe('汇总失败');
    expect(rows(failed)).toEqual(rows(before));
    const retry = {
      ...f.target, operationId: 'retry-only-report', workItemId: report.id,
      expectedRunRevision: failed.revision, expectedWorkItemRevision: report.revision,
    };
    await expect(executeStandaloneWorkItem(f.store, retry, root, f.ports)).rejects.toThrow('显式重试');
    const a = f.create();
    const b = f.create();
    const disk = await f.disk();
    await f.board();
    await a.recover({ ...f.target, operationId: 'recover' });
    await Promise.all([a.advance(f.target), b.advance(f.target), f.advance()]);
    await Promise.all([a.drain(), b.drain()]);
    expect(await f.disk()).toBe(disk);
    expect(f.execute).toHaveBeenCalledOnce();
    await expect(a.retrySummary({ ...retry, workItemId: f.workItemId })).rejects.toThrow();
    await expect(a.retrySummary({ ...retry, expectedRunRevision: failed.revision - 1 })).rejects.toThrow();
    await Promise.all([a.retrySummary(retry), b.retrySummary(retry)]);
    const done = await f.inspect();
    expect(done.status).toBe('completed');
    expect(await a.retrySummary(retry)).toEqual(done);
    await expect(b.retrySummary({ ...retry, operationId: 'new' })).rejects.toThrow();
    await expect(b.retrySummary({ ...retry, expectedRunRevision: done.revision })).rejects.toThrow();
    expect(done.workItems.slice(0, 2)).toEqual(failed.workItems.slice(0, 2));
    expect(done.workItems[2]!.workerAttempts).toHaveLength(2);
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(f.errors).not.toHaveBeenCalled();
    a.close();
    b.close();
  });

  it('汇总本身缺少约定产物仍由原机器检查要求返工', async () => {
    const f = await setup();
    await f.submitAll();
    f.execute.mockImplementationOnce(async request => ({
      sessionId: standaloneWorkerSessionId(request), evidenceText: '已完成',
    }));
    const failed = await f.advance();
    expect(failed.workItems[2]).toMatchObject({ status: 'revision', machineReceipt: { status: 'rework' } });
    expect(await f.advance()).toEqual(failed);
    expect(f.execute).toHaveBeenCalledOnce();
  });
});

// As in ACB.8's archive fixture, emulate only the scheduler granting a new generation.
// Neither a synthetic tool receipt nor a production "retry successful item" command is used.
async function replaceReviewedRow(f: Fixture, waiting: StandaloneRunLedger) {
  const row = rows(waiting)[0]!;
  const worker = await f.worker(0, 2, 'normal', row.revision + 1);
  const { attempt, claim, sessionId } = worker;
  const owner = { ownerId: 'owner', toolName };
  const reservation: StandaloneBatchItemAttempt = {
    ...owner, itemId: claim.itemId, attemptId: claim.attemptId, claimOperationId: claim.claimOperationId,
    itemRevision: claim.itemRevision, assignedAgentId: attempt.assignedAgentId, expectedSessionId: sessionId,
    claimedAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const next = appendItemChanges(waiting, waiting.workItems[1]!, rows(waiting).map(item => item !== row ? item : {
    ...item, status: 'running', revision: claim.itemRevision, workerAttempts: [...item.workerAttempts!, reservation],
  }), [itemClaimOperation(attempt, reservation)]);
  await writeFile(f.file, JSON.stringify(next));
  const result = await worker.run({
    ...f.itemPorts,
    async confirmSession(token, id) {
      await f.itemPorts.confirmSession(token, id);
      await writeFile(f.file, JSON.stringify(confirmItemSession(await f.inspect(), token, owner, new Date(), id)));
    },
  });
  await f.store.submitStandaloneItemResult(claim, result);
}

describe('ACB.10-C8 只审批打开时的集合快照', () => {
  it('A 待审时发生真实新提交 B，拒绝旧版本及摘要，复核 B 后仅交接一次', async () => {
    const f = await setup(2, 'parent');
    await f.submitAll();
    const a = await f.advance();
    const tasks = await f.board();
    const snapshot = tasks[1]!;
    expect(tasks.filter(task => task.acceptance)).toHaveLength(1);
    expect(snapshot.status).toBe('waiting_hitl');
    expect(snapshot.executionSession).toBeUndefined();
    expect(snapshot.standalone!.evidenceHash).toBe(a.workItems[1]!.workerReceipt!.evidenceHash);
    await expect(readFile(f.manifest)).rejects.toMatchObject({ code: 'ENOENT' });
    const row = standaloneBatchCollection(a, f.workItemId)!.manifest.items[0]!;
    const query = { ...f.target, workItemId: f.workItemId, itemId: row.itemId, attemptId: row.attemptId };
    expect(sha(await f.store.readStandaloneItemFile(query, row.artifacts[0]!.ref, collect))).toBe(row.artifacts[0]!.digest);
    expect(await f.advance()).toEqual(a);
    await replaceReviewedRow(f, a);
    const b = await f.advance();
    const updated = (await f.board())[1]!;
    expect(snapshot.standalone!.evidenceHash).not.toBe(updated.standalone!.evidenceHash);
    expect(updated.status).toBe('waiting_hitl');
    expect(snapshot.standalone!.workItemRevision).toBe(a.workItems[1]!.revision);
    await expect(f.store.decideStandaloneDelivery(f.approval(a))).rejects.toThrow('版本');
    await expect(f.store.decideStandaloneDelivery({
      ...f.approval(b), payloadHash: f.approval(a).payloadHash,
    })).rejects.toThrow('证据');
    await expect(f.store.decideStandaloneDelivery({ ...f.approval(b), approverName: '其他人' })).rejects.toThrow();
    expect(f.execute).not.toHaveBeenCalled();
    const approved = await f.store.decideStandaloneDelivery(f.approval(b));
    expect(approved.workItems[1]!.approvalReceipt?.decision).toBe('approve');
    expect(JSON.parse(await readFile(f.manifest, 'utf8'))).toEqual(standaloneBatchCollection(b, f.workItemId)!.manifest);
    await Promise.all([f.advance(), f.advance(f.restart({ standaloneItemHost: f.host }))]);
    expect((await f.inspect()).status).toBe('completed');
    expect((await f.store.decideStandaloneDelivery(f.approval(b))).status).toBe('completed');
    expect(f.execute).toHaveBeenCalledOnce();
  });

  it('审批在锁外核验后文件被替换，锁内拒绝决定，其他产物仍可查', async () => {
    const f = await setup(2, 'parent');
    const before = await f.submitAll();
    const waiting = await f.advance();
    const output = await f.output(before);
    const slow = f.withLock(async () => writeFile(output, await readFile(output)));
    await expect(slow.decideStandaloneDelivery(f.approval(waiting))).rejects.toThrow();
    expect(await f.inspect()).toEqual(waiting);
    expect((await f.board())[1]!.standalone!.items).toHaveLength(2);
    expect(f.execute).not.toHaveBeenCalled();
  });
});

describe('ACB.10-C5/C6 交接竞争和失效证据', () => {
  it.each(['missing', 'tamper', 'occupied', 'symlink', 'revoked', 'stop'] as const)(
    '父交付核验与加锁之间发生 %s，不能交接或覆盖文件', async fault => {
      const f = await setup();
      const before = await f.submitAll();
      const output = await f.output(before);
      const slow = f.withLock(async () => {
        switch (fault) {
          case 'missing': await rm(output); break;
          case 'tamper': await writeFile(output, Buffer.alloc((await readFile(output)).length)); break;
          case 'occupied': await writeFile(f.manifest, '保留原文件'); break;
          case 'symlink': await symlink(output, f.manifest); break;
          case 'revoked': f.authorize.mockRejectedValue(new Error('已撤权')); break;
          case 'stop': await f.store.cancelStandaloneBatch({
            ...f.target, operationId: 'stop', expectedRunRevision: before.revision,
          }); break;
        }
      });
      if (fault === 'stop') expect((await f.advance(slow)).stopRequestedAt).toBeTruthy();
      else await expect(f.advance(slow)).rejects.toThrow();
      if (fault === 'occupied') expect(await readFile(f.manifest, 'utf8')).toBe('保留原文件');
      expect((await f.inspect()).workItems).toEqual(before.workItems);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );

  it.each(['manifest', 'replaced', 'file', 'stop'] as const)('父验收落账后，汇总认领回锁时发现 %s 则拒绝派发', async fault => {
    const f = await setup();
    const before = await f.submitAll();
    const { ledger } = await f.store.finalizeStandaloneBatch({ ...f.target, workItemId: f.workItemId });
    const output = await f.output(before);
    const slow = f.withLock(async () => {
      if (fault === 'file') await rm(output);
      if (fault === 'manifest') await writeFile(f.manifest, '{}');
      if (fault === 'replaced') {
        const data = await readFile(f.manifest);
        await rm(f.manifest);
        await writeFile(f.manifest, data);
      }
      if (fault === 'stop') await f.store.cancelStandaloneBatch({
        ...f.target, operationId: 'stop', expectedRunRevision: ledger.revision,
      });
    });
    if (fault === 'stop') expect((await f.advance(slow)).stopRequestedAt).toBeTruthy();
    else await expect(f.advance(slow)).rejects.toThrow();
    expect((await f.inspect()).workItems[2]).toEqual(f.report);
    expect(f.execute).not.toHaveBeenCalled();
    expect((await f.board())[1]!.standalone!.items).toHaveLength(2);
  });

  it('旧账本允许回看已被替代但没有退出证明的认领，当前项已提交也不自动放行', async () => {
    const f = await setup(1);
    const grant = await f.store.claimStandaloneItems({
      ...f.target, workItemId: f.workItemId, expectedRunRevision: f.materialized.revision,
      expectedWorkItemRevision: f.materialized.workItems[1]!.revision,
    });
    await replaceReviewedRow(f, grant.ledger);
    const current = await f.inspect();
    expect(rows(current)[0]!.status).toBe('submitted');
    expect(rows(current)[0]!.workerAttempts).toHaveLength(2);
    expect(await f.advance()).toEqual(current);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('汇总认领后进程退出，过期租约、恢复、显式重试和重复推进都不重派未决执行', async () => {
    const f = await setup();
    await f.submitAll();
    const host = f.create({ ports: { ...f.ports, resolveIdentity: async item => {
      host.close();
      return f.ports.resolveIdentity(item);
    } } });
    await host.advance(f.target);
    await host.drain();
    const ledger = await f.inspect();
    expect(ledger.workItems[2]!.status).toBe('running');
    const restart = f.restart({ standaloneItemHost: f.host, clock: () => new Date(Date.now() + 600_000) });
    const request = { ...f.target, workItemId: f.report.id, operationId: 'other',
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: ledger.workItems[2]!.revision };
    await expect(restart.claimStandaloneWorkItem({ ...request, payloadHash: 'other' })).rejects.toThrow();
    const next = f.create();
    await next.recover({ ...f.target, operationId: 'restart' });
    await expect(next.retrySummary(request)).rejects.toThrow();
    expect(await f.advance(restart)).toEqual(ledger);
    expect(f.execute).not.toHaveBeenCalled();
    next.close();
  });

  it('正式执行时取消，停止后端口不能读取，迟到的交付不能提交', async () => {
    const f = await setup();
    await f.submitAll();
    const stopping = f.create();
    let fenced = false;
    f.execute.mockImplementationOnce(async request => {
      const input = request.upstreamArtifacts[0]!.collection!;
      const file = input.manifest.items[0]!;
      const result = await f.summarize(request);
      await stopping.cancel({ ...f.target, operationId: 'stop', expectedRunRevision: (await f.inspect()).revision });
      await expect(input.readFile(file.itemId, file.artifacts[0]!.ref, collect)).rejects.toThrow();
      fenced = true;
      return result;
    });
    const ledger = await f.advance();
    expect(fenced).toBe(true);
    expect(ledger.operations.at(-1)!.kind).toBe('batch-stop');
    expect(ledger.workItems[2]!.machineReceipt).toBeUndefined();
    expect(await f.advance()).toEqual(ledger);
    expect(f.execute).toHaveBeenCalledOnce();
    stopping.close();
  });

  it('重放拒绝伪造的父会话、证据、审批与下游交接代次', async () => {
    const f = await setup(2, 'parent');
    await f.submitAll();
    await f.store.decideStandaloneDelivery(f.approval(await f.advance()));
    const ledger = await f.advance();
    const [source, parent, report] = ledger.workItems;
    const cases = [
      ...[
        { workerReceipt: { ...parent!.workerReceipt, sessionId: 'fake' } },
        { workerReceipt: { ...parent!.workerReceipt, evidenceHash: sha('fake') } },
        { approvalReceipt: { ...parent!.approvalReceipt, approverName: '其他人' } },
        { machineReceipt: { ...parent!.machineReceipt, status: 'accepted' } },
        { claimOperationId: 'fake' },
      ].map(patch => ({ workItems: [source, { ...parent, ...patch }, report] })),
      { status: 'running', workItems: [source, parent, { ...report, status: 'revision' }] },
      { operations: ledger.operations.map(op => op.handoffOutcome ? { ...op, handoffOutcome: 'revision' } : op) },
      ...['collection', 'decision', 'claim'].map(kind => ({
        operations: ledger.operations.map(op => op.kind !== kind || op.workItemId === source!.id ? op :
          kind === 'claim' ? { ...op, handoffHash: sha('other') } : { ...op, payloadHash: sha('other') }),
      })),
    ];
    for (const patch of cases) {
      await writeFile(f.file, JSON.stringify({ ...ledger, ...patch }));
      await expect(f.inspect()).rejects.toThrow();
    }
    expect(f.execute).toHaveBeenCalledOnce();
  });
});

it('ACB.10-C5 还依赖普通审批时先等待，审批后复核其产物，不将模型回复拼入汇总提示', async () => {
  const f = await setup(1, 'sibling');
  await f.submitAll();
  const waiting = await f.advance();
  expect(waiting.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'waiting_hitl', 'pending']);
  const review = waiting.workItems[2]!;
  const approved = await f.store.decideStandaloneDelivery({
    ...f.target, workItemId: review.id, operationId: 'approve-review', approverName: '审核员',
    expectedRunRevision: waiting.revision, expectedWorkItemRevision: review.revision, decision: 'approve', payloadHash: 'review',
  });
  const output = path.join(f.artifacts, review.artifactPath!);
  const bytes = await readFile(output);
  await rm(output);
  await expect(f.advance()).rejects.toThrow('失效');
  expect(await f.inspect()).toEqual(approved);
  expect(f.execute).not.toHaveBeenCalled();
  await writeFile(output, bytes);
  expect((await f.advance()).status).toBe('completed');
  const request = f.execute.mock.calls[0]![0];
  expect(request.upstreamArtifacts).toHaveLength(2);
  expect(buildStandaloneWorkerPrompt(request)).not.toContain('清单核对');
});
