// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationMutationConflictError, FileCollaborationMutationLock } from '../contract-execution';
import { findStandaloneBoardRun } from '../standalone-board';
import { StandaloneBoardHost, StandaloneItemCapacity, type StandaloneBoardHostOptions } from '../standalone-board-host';
import type { StandaloneItemCompletionProof } from '../standalone-execution-supervision';
import { itemOutputDirectory } from '../standalone-item-files';
import type { InspectStandaloneItemRecovery, StandaloneItemRecoveryTicket } from '../standalone-item-recovery';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { installAgent, toolName } from './standalone-batch-fixture';
import { collect, fixture, root, sha, userId } from './standalone-item-fixture';

type Worker = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['worker']>>;
const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const entry = (ledger: StandaloneRunLedger, i = 0) => rows(ledger)[i]!.workerAttempts!.at(-1)!;
const stop = (ledger: StandaloneRunLedger) => ({
  definitionId: ledger.scope.definitionId, runId: ledger.runId, operationId: 'stop', expectedRunRevision: ledger.revision,
});
function inspect(ledger: StandaloneRunLedger, operationId: string, i = 0) {
  const row = rows(ledger)[i]!;
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: row.workItemId, itemId: row.itemId,
    attemptId: entry(ledger, i).attemptId, expectedItemRevision: row.revision, operationId,
  };
}

const hosts = new Set<StandaloneBoardHost>();
afterEach(() => {
  for (const host of hosts) host.close();
  hosts.clear();
  vi.useRealTimers();
});

async function setup(count = 2, limit = 1) {
  const f = await fixture(count, limit);
  const contracts = new SolutionExecutionContractStore(root);
  const target = { definitionId: f.materialized.scope.definitionId, runId: f.materialized.runId };
  const startup = { ...target, operationId: 'restart' };
  const pool = new StandaloneItemCapacity(limit);
  const errors = vi.fn();
  const journal = new Map<string, StandaloneItemCompletionProof>();
  const workers: Worker[] = [];
  const disk = () => readFile(path.join(f.artifacts, '../ledger.json'), 'utf8');
  const current = () => f.store.inspectStandaloneRun(target.definitionId, target.runId);
  const record = vi.fn(async (proof: StandaloneItemCompletionProof) => {
    journal.set(proof.attempt.claimOperationId, structuredClone(proof));
  });
  const lookup = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
    journal.get(attempt.claimOperationId) ?? { state: 'unknown' as const, ownerId, attempt });
  const dependencies: StandaloneBoardHostOptions['dependencies'] = {
    standaloneBatchHost: {
      userId, toolName, authorize: async scope => ({
        scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs: f.listInputs,
      }),
    },
    standaloneItemHost: f.host,
    inspectStandaloneItemRecovery: lookup,
  };
  function create(options: Partial<StandaloneBoardHostOptions> = {}, configure?: (worker: Worker, i: number) => void) {
    const host = new StandaloneBoardHost({
      load: input => contracts.load(input), verifyIntegrity: async value => contracts.verifyIntegrity(value),
    }, {
      root, capabilities: { supportsForEach: true }, dependencies, capacity: pool, onError: errors,
      recordItemCompletion: record, ports: {
        resolveIdentity: f.ports.resolveIdentity!, worker: { execute: async () => { throw new Error('不应启动汇总'); } },
      },
      ...options,
    });
    hosts.add(host);
    const original = host.store.claimStandaloneItems.bind(host.store);
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementation(async input => {
      const grant = await original(input);
      for (const claim of grant.claims) {
        const worker = await f.worker(claim);
        const i = rows(grant.ledger).findIndex(row => row.itemId === claim.itemId);
        workers.push(worker);
        configure?.(worker, i);
      }
      return grant;
    });
    return host;
  }
  const claim = (ledger: StandaloneRunLedger) => ({
    ...target, workItemId: ledger.workItems[1]!.id, expectedRunRevision: ledger.revision,
    expectedWorkItemRevision: ledger.workItems[1]!.revision,
  });
  return { ...f, create, dependencies, target, startup, pool, errors, journal, record, lookup, workers, current, disk, claim };
}

function blockTool() {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  return {
    entered: started.promise, release: finish.resolve,
    install(worker: Worker) {
      worker.execute.mockImplementationOnce(async (id, raw) => {
        started.resolve();
        await finish.promise;
        return worker.runTool(id, raw);
      });
    },
  };
}

describe('ACB.11-C3 活跃尝试由宿主按租期自动续租', () => {
  it('300 秒租期跨越 37.5 分钟，另一宿主不能补位，短暂冲突只重试原心跳', async () => {
    const f = await setup(1);
    const gate = blockTool();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const host = f.create({}, gate.install);
    const second = f.create();
    const renew = vi.spyOn(host.store, 'renewStandaloneItemLease')
      .mockRejectedValueOnce(new CollaborationMutationConflictError('短暂冲突'));
    await host.advance(f.target);
    await gate.entered;
    try {
      const before = await f.current();
      expect(Date.parse(entry(before).leaseExpiresAt) - Date.parse(entry(before).claimedAt)).toBe(300_000);
      for (let n = 1; n <= 15; n++) {
        await vi.advanceTimersByTimeAsync(150_000);
        expect(renew).toHaveBeenCalledTimes(n + 1);
        const renewed = await renew.mock.results.at(-1)!.value as StandaloneRunLedger;
        expect(entry(renewed).renewals).toHaveLength(n);
        expect(entry(renewed).attemptId).toBe(entry(before).attemptId);
        expect(renewed.revision).toBe(before.revision);
        expect(Date.parse(entry(renewed).leaseExpiresAt) - Date.now()).toBe(300_000);
        if (n === 13) {
          expect((await second.store.claimStandaloneItems(f.claim(renewed))).claims).toEqual([]);
          expect(await second.recover(f.startup)).toEqual(renewed);
          expect(f.lookup).not.toHaveBeenCalled();
        }
        expect(f.pool.available).toBe(0);
      }
      expect(renew.mock.calls[0]).toEqual(renew.mock.calls[1]);
    } finally { gate.release(); }
    await host.drain();
    const done = await f.current();
    expect(done.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(f.workers[0]!.execute).toHaveBeenCalledOnce();
    expect(f.record).toHaveBeenCalledOnce();
    expect(f.pool.available).toBe(1);
    expect(f.errors).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(renew).toHaveBeenCalledTimes(16);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('续租在途时取消，已撤销的心跳不能复活或安排下一次续租', async () => {
    const f = await setup();
    const gate = blockTool();
    const resume = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const host = f.create({ requestItemStop: async () => undefined }, gate.install);
    const renew = host.store.renewStandaloneItemLease.bind(host.store);
    const calls = vi.spyOn(host.store, 'renewStandaloneItemLease').mockImplementationOnce(async request => {
      await resume.promise;
      return renew(request);
    });
    await host.advance(f.target);
    await gate.entered;
    try {
      await vi.advanceTimersByTimeAsync(150_000);
      expect(calls).toHaveBeenCalledOnce();
      const after = await host.cancel(stop(await f.current()));
      resume.resolve();
      await expect(calls.mock.results[0]!.value).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(await f.current()).toEqual(after);
    } finally {
      resume.resolve();
      gate.release();
    }
    await host.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.pool.available).toBe(0);
    expect(rows(await f.current())[0]!.status).toBe('unknown');
  });

  it('自定义租期内关停清除监督，已启动工具仍可在原租约内落账', async () => {
    const f = await setup();
    const gate = blockTool();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const host = f.create({ dependencies: { ...f.dependencies, claimTtlMs: 10_000 } }, gate.install);
    const renew = vi.spyOn(host.store, 'renewStandaloneItemLease');
    await host.advance(f.target);
    await gate.entered;
    try {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(renew).toHaveBeenCalledOnce();
      await renew.mock.results[0]!.value;
      host.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(renew).toHaveBeenCalledOnce();
    } finally { gate.release(); }
    await host.drain();
    expect(rows(await f.current()).map(row => row.status)).toEqual(['submitted', 'pending']);
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.pool.available).toBe(1);
  });
});

describe('ACB.11-C4/C5 原派发、会话和文件回执核对', () => {
  it('认领后停机且未派发，重启无证明时持续占位，明确证明后只续排一次', async () => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = f.create();
    const reserve = host.store.claimStandaloneItems.bind(host.store);
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementationOnce(async input => {
      const grant = await reserve(input);
      host.close();
      return grant;
    });
    await host.advance(f.target);
    await host.drain();
    const claimed = await f.current();
    expect(entry(claimed).confirmedAt).toBeUndefined();
    expect(f.pool.available).toBe(0);
    vi.setSystemTime(Date.now() + 300_000);
    const fresh = new StandaloneItemCapacity(1);
    const next = f.create({ capacity: fresh });
    const unknown = await next.recover(f.startup);
    expect(rows(unknown)[0]!.status).toBe('unknown');
    expect(fresh.available).toBe(0);
    const bytes = await f.disk();
    expect(await next.recover(f.startup)).toEqual(unknown);
    await next.advance(f.target);
    await next.drain();
    expect(f.lookup).toHaveBeenCalledOnce();
    expect(await f.disk()).toBe(bytes);
    expect(f.workers[0]!.session.prompt).not.toHaveBeenCalled();
    expect(f.workers[0]!.execute).not.toHaveBeenCalled();
    const proved = f.create({ capacity: fresh, dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        ({ attempt, ownerId, state: 'not_dispatched', proofDigest: sha('dispatch never issued') }),
    } });
    const request = inspect(unknown, 'check-never');
    const resolved = await proved.reconcile(request);
    expect(rows(resolved.ledger)[0]!.status).toBe('pending');
    expect((await proved.reconcile(request)).replayed).toBe(true);
    expect(fresh.available).toBe(1);
    expect(f.workers[0]!.session.prompt).not.toHaveBeenCalled();
    expect(f.workers[0]!.execute).not.toHaveBeenCalled();
    await proved.advance(f.target);
    await proved.drain();
    const done = await f.current();
    expect(rows(done)[0]!.workerAttempts).toHaveLength(2);
    expect(rows(done).map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(f.workers.filter(worker => worker.execute.mock.calls.length)).toHaveLength(2);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(fresh.available).toBe(1);
  });

  it.each(['before', 'after'])('真实工具返回，账本写入 %s 中断，重启两次只提交一份候选', async phase => {
    const f = await setup(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = f.create();
    const submit = first.store.submitStandaloneItemResult.bind(first.store);
    vi.spyOn(first.store, 'submitStandaloneItemResult').mockImplementationOnce(async (claim, result) => {
      if (phase === 'after') await submit(claim, result);
      throw new Error('模拟服务中断');
    });
    await first.advance(f.target);
    await first.drain();
    first.close();
    const before = await f.current();
    const proof = f.journal.get(entry(before).claimOperationId)!;
    expect(proof.attempt).toEqual(f.workers[0]!.attempt);
    expect(proof.receipt.outputs).toHaveLength(2);
    expect(f.pool.available).toBe(phase === 'before' ? 0 : 1);
    vi.setSystemTime(Date.now() + 300_000);
    const recovered = await f.create().recover(f.startup);
    const bytes = await f.disk();
    expect(await f.create().recover(f.startup)).toEqual(recovered);
    expect(await f.disk()).toBe(bytes);
    expect(entry(recovered).submission?.receipt).toEqual(proof.receipt);
    expect(f.lookup).toHaveBeenCalledTimes(phase === 'before' ? 1 : 0);
    expect(recovered.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(f.workers[0]!.execute).toHaveBeenCalledOnce();
    expect(f.pool.available).toBe(1);
    expect(f.errors).toHaveBeenCalledOnce();
  });

  it.each(['owner', 'attempt', 'tool', 'session', 'file', 'digest'])('缺失或错误的 %s 证据保留名额', async fault => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = f.create();
    vi.spyOn(first.store, 'submitStandaloneItemResult').mockRejectedValueOnce(new Error('写入中断'));
    await first.advance(f.target);
    await first.drain();
    first.close();
    vi.setSystemTime(Date.now() + 300_000);
    const ledger = await f.current();
    const proof = f.journal.get(entry(ledger).claimOperationId)!;
    if (fault === 'file') {
      const file = proof.receipt.outputs[0]!;
      await writeFile(path.join(await itemOutputDirectory(root, proof.receipt.source), file.ref), '覆盖');
    }
    if (fault === 'session') {
      const history = await import('../../../../lib/features/agent/history');
      vi.spyOn(history, 'readWorkerHistory').mockResolvedValue(null);
    }
    const read: InspectStandaloneItemRecovery = async () => ({
      ...proof,
      ...(fault === 'owner' ? { ownerId: 'another' } : {}),
      ...(fault === 'attempt' ? { attempt: { ...proof.attempt, attemptId: 'other' } } : {}),
      ...(fault === 'digest' ? { evidenceHash: sha('different') } : {}),
      ...(fault === 'tool' ? { receipt: {
        ...proof.receipt, source: { ...proof.receipt.source, toolCallId: 'forged' },
      } } : {}),
    });
    const next = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: read } });
    const result = await next.recover(f.startup);
    expect(rows(result)[0]!.status).toBe(fault === 'session' ? 'unknown' : 'running');
    expect(entry(result).submission).toBeUndefined();
    expect(f.pool.available).toBe(0);
    expect((await next.store.claimStandaloneItems(f.claim(result))).claims).toEqual([]);
    expect(f.workers).toHaveLength(1);
  });

  it('工具返回后首次复查文件已被替换，不将核验失败当成退出回执', async () => {
    const f = await setup();
    const first = f.create({}, worker => {
      worker.execute.mockImplementationOnce(async (id, raw) => {
        const result = await worker.runTool(id, raw);
        const { source, outputs } = result.details;
        await writeFile(path.join(await itemOutputDirectory(root, source), outputs[0]!.ref), '覆盖');
        return result;
      });
    });
    await first.advance(f.target);
    await first.drain();
    const lost = await f.current();
    expect(rows(lost).map(row => row.status)).toEqual(['unknown', 'pending']);
    expect(entry(lost).issue?.stopped).toBe(false);
    expect(f.pool.available).toBe(0);
    expect(f.record).not.toHaveBeenCalled();
    expect(f.workers).toHaveLength(1);
  });

  it('会话回复、工具抛错或进程消失均不证明退出，GET 零写入，拒绝旧版本和自带凭据', async () => {
    const f = await setup();
    const first = f.create({}, worker => {
      worker.execute.mockRejectedValueOnce(new Error('外部建模已成功'));
    });
    await first.advance(f.target);
    await first.drain();
    const lost = await f.current();
    expect(rows(lost)[0]!.status).toBe('unknown');
    expect(f.pool.available).toBe(0);
    first.close();
    const next = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: undefined } });
    const bytes = await f.disk();
    const request = inspect(lost, 'probe');
    for (let i = 0; i < 2; i++) {
      expect(await findStandaloneBoardRun(next.store, lost.runId.slice('run-board-'.length), root)).toEqual(lost);
      await expect(next.reconcile({ ...request, expectedItemRevision: 0 })).rejects.toThrow();
      await expect(next.reconcile({ ...request, attemptId: 'foreign' })).rejects.toThrow();
      const forged = { ...request, ownerId: 'owner', state: 'exited', proofDigest: sha('forged') };
      await expect(next.reconcile(forged)).rejects.toThrow();
    }
    expect(await f.disk()).toBe(bytes);
    const held = await next.reconcile(request);
    expect((await next.reconcile(request)).replayed).toBe(true);
    expect(held.observation.state).toBe('unknown');
    expect(f.pool.available).toBe(0);
    const trusted = f.create({ dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        ({ attempt, ownerId, state: 'exited', proofDigest: sha('external journal: exited without files') }),
    } });
    const exit = inspect(held.ledger, 'exit');
    const results = await Promise.all([trusted.reconcile(exit), trusted.reconcile(exit)]);
    expect(results.map(r => r.replayed).sort()).toEqual([false, true]);
    expect(rows(await f.current())[0]!.status).toBe('failed');
    expect(f.pool.available).toBe(1);
    expect(f.workers).toHaveLength(1);
  });
});

describe('ACB.11-C6 先停止派发，后锁外中止，退出前持续占位', () => {
  it('分发节点等待授权时取消，只请求停止原会话，不创建批次或子项', async () => {
    const f = await setup();
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const list = f.listInputs.getMockImplementation()!;
    f.listInputs.mockImplementationOnce(async () => {
      waiting.resolve();
      await resume.promise;
      return list();
    });
    const abort = vi.fn();
    const host = f.create({ ports: {
      worker: { execute: async () => { throw new Error('普通执行不可用'); } },
      resolveIdentity: async item => {
        const sessionId = item.workerAttempts!.at(-1)!.expectedSessionId;
        const worker = await installAgent(sessionId);
        Object.assign(worker.session, { abort });
        const { agentManager } = await import('../../../../lib/features/agent/server');
        vi.spyOn(agentManager, 'getStats').mockReturnValue({
          totalAgents: 1, sessions: [{ sessionId, projectId: item.assignedAgentId,
            createdAt: Date.now(), lastAccessedAt: Date.now(), isWindowBound: false }],
        });
        return f.ports.resolveIdentity!(item);
      },
    } });
    const { definitionId } = f.target;
    const { ledger } = await host.launch({ definitionId, version: 1, requestId: randomUUID(), message: '另一批图纸' },
      ['dispatcher', 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const })));
    const current = () => host.store.inspectStandaloneRun(definitionId, ledger.runId);
    await waiting.promise;
    try {
      await host.cancel(stop(await current()));
      expect(abort).toHaveBeenCalledOnce();
    } finally { resume.resolve(); }
    await host.drain();
    expect((await current()).operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'batch-stop']);
    expect(f.workers).toHaveLength(0);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('会话已创建但确认尚未写入，外部未派发证明与原会话矛盾时继续占位', async () => {
    const f = await setup();
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const host = f.create({ dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        ({ attempt, ownerId, state: 'not_dispatched', proofDigest: sha('contradictory report') }),
    } });
    const reserve = host.store.claimStandaloneItems.bind(host.store);
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementationOnce(async input => {
      const grant = await reserve(input);
      const confirm = grant.ports.confirmSession;
      grant.ports.confirmSession = async (claim, session) => {
        waiting.resolve();
        await resume.promise;
        return confirm(claim, session);
      };
      return grant;
    });
    await host.advance(f.target);
    await waiting.promise;
    try {
      const before = await f.current();
      expect(entry(before).confirmedAt).toBeUndefined();
      expect(rows(await host.cancel(stop(before)))[0]!.status).toBe('unknown');
    } finally { resume.resolve(); }
    await host.drain();
    expect(f.workers[0]!.session.prompt).not.toHaveBeenCalled();
    expect(f.pool.available).toBe(0);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('第 2 项落账至补位之间取消，拒绝停止和迟到成功都不晋升，保留原文件', async () => {
    const f = await setup(3, 2);
    const running = blockTool();
    const committed = Promise.withResolvers<StandaloneRunLedger>();
    const acknowledge = Promise.withResolvers<void>();
    const stopping = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const lock = new FileCollaborationMutationLock(root);
    const fences: string[] = [];
    const requestItemStop = vi.fn(async (ticket: StandaloneItemRecoveryTicket) => {
      await lock.withLock(f.target.runId, async () => {
        const persisted = await f.current();
        if (ticket.stopRequestedAt && ticket.stopRequestedAt === persisted.stopRequestedAt) {
          fences.push(ticket.attempt.attemptId);
        }
      });
      stopping.resolve();
      await stopped.promise;
      throw new Error('外部进程拒绝停止');
    });
    const host = f.create({ requestItemStop }, (worker, i) => {
      if (i === 0) running.install(worker);
      else worker.execute.mockImplementationOnce(async (id, raw) => {
        await running.entered;
        return worker.runTool(id, raw);
      });
    });
    const submit = host.store.submitStandaloneItemResult.bind(host.store);
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockImplementationOnce(async (claim, result) => {
      const ledger = await submit(claim, result);
      committed.resolve(ledger);
      await acknowledge.promise;
      return ledger;
    });
    await host.advance(f.target);
    const before = await committed.promise;
    const request = stop(before);
    await expect(host.cancel({ ...request, expectedRunRevision: 0 })).rejects.toThrow();
    expect(requestItemStop).not.toHaveBeenCalled();
    const cancel = host.cancel(request);
    try {
      await Promise.race([stopping.promise, cancel]);
      expect(fences).toEqual([entry(before).attemptId]);
      const during = await f.current();
      expect(during.operations.at(-1)?.kind).toBe('batch-stop');
      expect(during.stopRequestedAt).toBeTruthy();
      acknowledge.resolve();
      await host.advance(f.target);
      const again = host.cancel(request);
      stopped.resolve();
      const [after, duplicate] = await Promise.all([cancel, again]);
      expect(after).toEqual(duplicate);
      expect(await host.cancel(request)).toEqual(after);
      expect(requestItemStop).toHaveBeenCalledOnce();
      expect(rows(after).map(row => row.status)).toEqual(['unknown', 'submitted', 'pending']);
      expect(f.pool.available).toBe(1);
    } finally {
      stopped.resolve();
      acknowledge.resolve();
      running.release();
    }
    await host.drain();
    const late = await f.current();
    expect(rows(late).map(row => row.status)).toEqual(['unknown', 'submitted', 'pending']);
    expect(entry(late).submission).toBeUndefined();
    expect(f.workers).toHaveLength(2);
    expect(f.workers[0]!.execute).toHaveBeenCalledOnce();
    expect(host.store.claimStandaloneItems).toHaveBeenCalledOnce();
    expect(f.pool.available).toBe(1);
    const { operationId: _op, expectedItemRevision: _revision, ...query } = inspect(late, 'unused', 1);
    const file = entry(before, 1).submission!.receipt.outputs[0]!;
    expect(sha(await host.store.readStandaloneItemFile(query, file.ref, collect))).toBe(file.digest);
    const next = f.create({ dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ ownerId, attempt }) =>
        ({ ownerId, attempt, state: 'exited', proofDigest: sha('external process confirmed stopped') }),
    } });
    const confirmation = inspect(late, 'verify-stop');
    const { ledger } = await next.reconcile(confirmation);
    expect(rows(ledger)[0]!.status).toBe('canceled');
    expect((await next.reconcile(confirmation)).replayed).toBe(true);
    expect(await next.cancel(request)).toEqual(ledger);
    expect(ledger.operations.filter(op => op.kind === 'batch-stop')).toHaveLength(1);
    expect(ledger.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(f.pool.available).toBe(2);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it.each(['identity', 'prepared'])('在 %s 等待窗口由另一个宿主取消，禁止继续派发', async phase => {
    const f = await setup();
    const pause = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const suspended = async () => {
      pause.resolve();
      await resume.promise;
    };
    if (phase === 'prepared') {
      // Suspend in Pi after the final asynchronous claim check, before the synchronous tool guard.
      const server = await import('../../../../lib/features/agent/server');
      const capture = server.captureAgentToolReceipt;
      vi.spyOn(server, 'captureAgentToolReceipt').mockImplementationOnce((agent, options) => capture(agent, {
        ...options,
        async prepare(id, signal) {
          const invocation = await options.prepare(id, signal);
          await suspended();
          return invocation;
        },
      }));
    }
    const first = f.create({ ports: {
      worker: { execute: async () => { throw new Error('禁止汇总'); } },
      resolveIdentity: async item => {
        if (phase === 'identity') await suspended();
        return f.ports.resolveIdentity!(item);
      },
    } });
    const requestItemStop = vi.fn(async () => undefined);
    const second = f.create({ requestItemStop });
    await first.advance(f.target);
    await pause.promise;
    try {
      const pending = await second.cancel(stop(await f.current()));
      expect(rows(pending)[0]!.status).toBe('unknown');
      expect(requestItemStop).toHaveBeenCalledOnce();
      expect(f.pool.available).toBe(0);
    } finally { resume.resolve(); }
    await first.drain();
    expect(f.workers[0]!.execute).not.toHaveBeenCalled();
    expect(f.workers[0]!.session.prompt).toHaveBeenCalledTimes(phase === 'prepared' ? 1 : 0);
    expect(f.pool.available).toBe(0);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('只中止已确认归属的原会话，忙碌中的会话与退出报告矛盾时保留占位', async () => {
    const f = await setup();
    const running = blockTool();
    const host = f.create({ dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async ({ ownerId, attempt }) =>
        ({ ownerId, attempt, state: 'exited', proofDigest: sha('reported exit') }),
    } }, running.install);
    await host.advance(f.target);
    await running.entered;
    const worker = f.workers[0]!;
    const { agentManager } = await import('../../../../lib/features/agent/server');
    const abort = vi.fn();
    Object.assign(worker.session, { abort });
    vi.spyOn(agentManager, 'getStats').mockReturnValue({
      totalAgents: 1, sessions: [{
        sessionId: worker.sessionId, projectId: worker.attempt.assignedAgentId,
        createdAt: Date.now(), lastAccessedAt: Date.now(), isWindowBound: false,
      }],
    });
    try {
      const stopped = await host.cancel(stop(await f.current()));
      expect(abort).toHaveBeenCalledOnce();
      expect(rows(stopped)[0]!.status).toBe('unknown');
      expect(f.pool.available).toBe(0);
    } finally { running.release(); }
    await host.drain();
    const confirmed = await host.reconcile(inspect(await f.current(), 'verified'));
    expect(rows(confirmed.ledger)[0]!.status).toBe('canceled');
    expect(abort).toHaveBeenCalledOnce();
    expect(f.pool.available).toBe(1);
  });

  it('真实回执已留存后取消，核实结束仅释放一次，延后写入不产生候选', async () => {
    const f = await setup();
    const captured = Promise.withResolvers<void>();
    const submit = Promise.withResolvers<void>();
    const host = f.create({
      recordItemCompletion: async proof => {
        await f.record(proof);
        captured.resolve();
        await submit.promise;
      },
    });
    await host.advance(f.target);
    await captured.promise;
    try {
      const before = await f.current();
      const after = await host.cancel(stop(before));
      expect(rows(after).map(row => row.status)).toEqual(['canceled', 'pending']);
      expect(after.operations.at(-1)?.reconciliation?.observation.state).toBe('completed');
      expect(f.pool.available).toBe(1);
    } finally { submit.resolve(); }
    await host.drain();
    const final = await f.current();
    expect(final.operations.filter(op => op.kind === 'item-submit')).toEqual([]);
    expect(entry(final).submission).toBeUndefined();
    expect(f.pool.available).toBe(1);
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.workers).toHaveLength(1);
  });
});
