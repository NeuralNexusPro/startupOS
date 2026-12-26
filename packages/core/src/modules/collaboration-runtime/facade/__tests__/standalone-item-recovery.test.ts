// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { FileCollaborationMutationLock, type CollaborationMutationLockPort } from '../contract-execution';
import type { StandaloneItemWorkerResult } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, launchStandaloneBoardRun } from '../standalone-board';
import { itemOutputDirectory } from '../standalone-item-files';
import { standaloneItemSessionId, type StandaloneItemClaim } from '../standalone-item-receipt';
import type { InspectStandaloneItemRecovery, StandaloneItemRecoveryTicket } from '../standalone-item-recovery';
import { executeStandaloneBatchItem } from '../standalone-run-executor';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { collect, fixture, root, sha } from './standalone-item-fixture';

const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const active = (ledger: StandaloneRunLedger, index = 0) => rows(ledger)[index]!.workerAttempts!.at(-1)!;
const lost = { status: 'unknown', reason: '停止待确认', stopped: false } as const;
const proofDigest = sha('host dispatch journal');

function request(ledger: StandaloneRunLedger) {
  const parent = ledger.workItems[1]!;
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: parent.id,
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: parent.revision,
  };
}

function command(claim: StandaloneItemClaim, operationId = 'inspect-1', expectedItemRevision = claim.itemRevision) {
  return { claim, operationId, expectedItemRevision };
}

function locator({ definitionId, runId, workItemId, itemId, attemptId }: StandaloneItemClaim) {
  return { definitionId, runId, workItemId, itemId, attemptId };
}

function completed(result: StandaloneItemWorkerResult): InspectStandaloneItemRecovery {
  return async ({ attempt, ownerId }) => ({
    attempt, ownerId, state: 'completed', proofDigest,
    evidenceHash: sha(result.evidenceText), receipt: structuredClone(result.receipt),
  });
}

function observed(state: 'unknown' | 'running' | 'not_dispatched' | 'exited'): InspectStandaloneItemRecovery {
  return async ({ attempt, ownerId }) => state === 'unknown' || state === 'running'
    ? { attempt, ownerId, state } : { attempt, ownerId, state, proofDigest };
}

async function setup(count = 2, limit = 1, parallelReview = false) {
  const f = await fixture(count, limit, parallelReview);
  const { definitionId, runId } = request(f.materialized);
  const start = Date.now();
  let elapsed = 0;
  const clock = () => new Date(start + elapsed);
  const restart = (deps: Parameters<typeof f.restart>[0] = {}, shutdown?: AbortSignal) =>
    f.restart({ hostId: 'owner', standaloneItemHost: f.host, clock, ...deps }, shutdown);
  const recover = (inspectStandaloneItemRecovery: InspectStandaloneItemRecovery, hostId = 'reconciler') =>
    restart({ hostId, inspectStandaloneItemRecovery });
  const store = restart();
  const inspect = () => store.inspectStandaloneRun(definitionId, runId);
  const file = path.join(f.artifacts, '../ledger.json');
  const disk = () => fs.readFile(file, 'utf8');
  const { claims, ports, ledger } = await store.claimStandaloneItems(request(f.materialized));
  const claim = claims[0]!;
  const capture = async (target = claim) => {
    const worker = await f.worker(target);
    const result = await executeStandaloneBatchItem(store, target, { ...ports, resolveIdentity: f.ports.resolveIdentity }, root);
    return { worker, result };
  };
  const stop = (snapshot: StandaloneRunLedger) => ({
    definitionId, runId, expectedRunRevision: snapshot.revision, operationId: 'cancel-1',
  });
  return { ...f, store, restart, inspect, recover, disk, file, capture, claims, ports, ledger, claim, stop,
    resolveIdentity: f.ports.resolveIdentity,
    at: (offset: number) => { elapsed = offset; }, clock };
}

describe('ACB.11-C3 续租不替换认领或业务版本', () => {
  it('模型持续运行 35 分钟，300 秒租期内续租，双宿主竞争仍只占一席并接纳一次', async () => {
    const f = await setup();
    const { claim } = f;
    const worker = await f.worker(claim);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    worker.execute.mockImplementationOnce(async (call, raw) => {
      started.resolve();
      await release.promise;
      return worker.runTool(call, raw);
    });
    const execution = executeStandaloneBatchItem(f.store, claim, { ...f.ports, resolveIdentity: f.resolveIdentity }, root);
    await Promise.race([started.promise, execution]);
    const before = await f.inspect();
    expect(Date.parse(active(before).leaseExpiresAt) - Date.parse(active(before).claimedAt)).toBe(300_000);
    const other = f.restart({ hostId: 'other' });
    try {
      for (let minute = 4; minute <= 32; minute += 4) {
        f.at(minute * 60_000);
        const input = { claim, operationId: 'renew-' + minute };
        const [renewed, competing] = await Promise.all([
          f.store.renewStandaloneItemLease(input), other.claimStandaloneItems(request(before)),
        ]);
        expect(competing.claims).toEqual([]);
        expect(active(renewed).leaseExpiresAt).toBe(new Date(f.clock().getTime() + 300_000).toISOString());
        expect(renewed.revision).toBe(before.revision);
        expect(renewed.operations).toEqual(before.operations);
        expect(renewed.workItems.map(item => item.revision)).toEqual(before.workItems.map(item => item.revision));
        expect(rows(renewed).map(row => row.status)).toEqual(['running', 'pending']);
        expect(rows(renewed)[0]!.revision).toBe(claim.itemRevision);
        f.at(minute * 60_000 + 1);
        expect(await f.store.renewStandaloneItemLease(input)).toEqual(renewed);
        expect(await f.ports.currentClaim(claim)).toEqual({ ...claim, sessionId: worker.sessionId });
      }
      f.at(35 * 60_000);
      expect((await other.claimStandaloneItems(request(await f.inspect()))).claims).toEqual([]);
    } finally { release.resolve(); }
    const result = await execution;
    const done = await f.store.submitStandaloneItemResult(claim, result);
    expect(await f.restart().submitStandaloneItemResult(claim, result)).toEqual(done);
    expect(active(done).renewals).toHaveLength(8);
    expect(done.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(worker.execute).toHaveBeenCalledOnce();
    expect((await other.claimStandaloneItems(request(done))).claims.map(c => c.itemId)).toEqual([rows(done)[1]!.itemId]);
  });

  it('并行待审批任务沿用续租前取得的运行版本与交付版本', async () => {
    const f = await setup(2, 1, true);
    const review = f.ledger.workItems[2]!;
    expect(review.status).toBe('waiting_hitl');
    const approval = {
      definitionId: f.claim.definitionId, runId: f.ledger.runId, workItemId: review.id,
      operationId: 'approve', approverName: '审核员', decision: 'approve' as const, payloadHash: 'review',
      expectedRunRevision: f.ledger.revision, expectedWorkItemRevision: review.revision,
    };
    f.at(120_000);
    const renewed = await f.store.renewStandaloneItemLease({ claim: f.claim, operationId: 'renew' });
    const approved = await f.restart().decideStandaloneDelivery(approval);
    expect(approved.workItems[2]!.status).toBe('completed');
    expect(active(approved)).toEqual(active(renewed));
  });

  it.each(['before-rename', 'during-rename', 'result'] as const)('服务关停和在途写入 %s', async phase => {
    const f = await setup();
    const { result } = await f.capture();
    const shutdown = new AbortController();
    const store = f.restart({}, shutdown.signal);
    const before = await f.inspect();
    const write = fs.writeFile;
    const rename = fs.rename;
    f.at(60_000);
    const writing = vi.spyOn(fs, 'writeFile').mockImplementation(async (target, ...args) => {
      await write(target, ...args);
      if (String(target).startsWith(f.file + '.') && phase !== 'during-rename') shutdown.abort();
    });
    const renaming = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      if (target === f.file && phase === 'during-rename') shutdown.abort();
      await rename(source, target);
    });
    try {
      const pending = phase === 'result' ? store.submitStandaloneItemResult(f.claim, result)
        : store.renewStandaloneItemLease({ claim: f.claim, operationId: 'renew' });
      if (phase === 'before-rename') {
        await expect(pending).rejects.toThrow();
        expect(await f.inspect()).toEqual(before);
      } else {
        const next = await pending;
        expect(await f.inspect()).toEqual(next);
        if (phase === 'result') expect(active(next).submission?.receipt).toEqual(result.receipt);
        else expect(active(next).renewals).toHaveLength(1);
      }
      expect(shutdown.signal.aborted).toBe(true);
      await expect(store.renewStandaloneItemLease({ claim: f.claim, operationId: 'late' })).rejects.toThrow();
    } finally { writing.mockRestore(); renaming.mockRestore(); }
  });

  it('锁外已取得的回执在同项续租后仍有效，拒绝错误持有者、代次、范围和截止时刻的写入', async () => {
    const f = await setup(2, 2);
    const { claim } = f;
    const { result } = await f.capture();
    const input = { claim, operationId: 'renew' };
    f.at(290_000);
    const before = await f.disk();
    for (const change of [{ attemptId: 'other' }, { claimOperationId: 'other' }, { itemRevision: 0 },
      { itemId: f.claims[1]!.itemId }, { runId: 'missing' }, { definitionId: 'missing' }, { workItemId: 'other' }]) {
      await expect(f.store.renewStandaloneItemLease({ ...input, claim: { ...claim, ...change } })).rejects.toThrow();
    }
    await expect(f.restart({ hostId: 'other' }).renewStandaloneItemLease(input)).rejects.toThrow();
    await expect(f.restart({ standaloneItemHost: { ...f.host, toolName: 'another' } })
      .renewStandaloneItemLease(input)).rejects.toThrow();
    await expect(f.recover(observed('exited')).reconcileStandaloneItem(command(claim))).rejects.toThrow();
    expect(await f.disk()).toBe(before);
    await f.store.renewStandaloneItemLease(input);
    f.at(300_000);
    const second = f.claims[1]!;
    await expect(f.store.renewStandaloneItemLease({ claim: second, operationId: 'too-late' })).rejects.toThrow();
    await expect(f.ports.confirmSession(second, standaloneItemSessionId(second))).rejects.toThrow();
    await expect(f.store.recordStandaloneItemIssue(second, lost)).rejects.toThrow();
    expect(rows(await f.store.submitStandaloneItemResult(claim, result))[0]!.status).toBe('submitted');
    f.at(590_000);
    await expect(f.store.submitStandaloneItemResult(claim, result)).rejects.toThrow();
  });

  it.each(['renew', 'submit'] as const)('临时账本写入期间到期，原持有人不得发布 %s', async action => {
    const f = await setup();
    const { result } = await f.capture();
    const before = await f.disk();
    f.at(299_999);
    const write = fs.writeFile;
    const pending = vi.spyOn(fs, 'writeFile').mockImplementation(async (target, ...args) => {
      await write(target, ...args);
      if (String(target).startsWith(f.file + '.')) f.at(300_000);
    });
    try {
      await expect(action === 'submit' ? f.store.submitStandaloneItemResult(f.claim, result)
        : f.store.renewStandaloneItemLease({ claim: f.claim, operationId: 'renew' })).rejects.toThrow('失去当前执行权');
    } finally { pending.mockRestore(); }
    expect(await f.disk()).toBe(before);
    expect(await f.ports.currentClaim(f.claim)).toBeNull();
  });
});

describe('ACB.11-C4 原派发核对与恢复提交', () => {
  it('认领中断，未知保留名额，只有从未派发的证明允许新代次', async () => {
    const f = await setup();
    f.at(300_000);
    const { claim } = f;
    let ledger = f.ledger;
    for (const state of ['unknown', 'not_dispatched'] as const) {
      const input = command(claim, state, rows(ledger)[0]!.revision);
      const first = await f.recover(observed(state)).reconcileStandaloneItem(input);
      ledger = first.ledger;
      const again = vi.fn(observed(state));
      expect(await f.recover(again).reconcileStandaloneItem(input)).toEqual({ ...first, replayed: true });
      expect(again).not.toHaveBeenCalled();
      expect(await f.inspect()).toEqual(ledger);
      expect(rows(ledger)[0]!.status).toBe(state === 'not_dispatched' ? 'pending' : 'unknown');
      if (state !== 'not_dispatched') expect((await f.store.claimStandaloneItems(request(ledger))).claims).toEqual([]);
    }
    const next = await f.store.claimStandaloneItems(request(ledger));
    expect(next.claims[0]!.itemId).toBe(claim.itemId);
    expect(standaloneItemSessionId(next.claims[0]!)).not.toBe(standaloneItemSessionId(claim));
    expect(rows(next.ledger)[0]!.workerAttempts).toHaveLength(2);
    expect(await f.ports.currentClaim(claim)).toBeNull();
    const old = f.recover(observed('exited'));
    await expect(old.reconcileStandaloneItem(command(claim, 'different'))).rejects.toThrow();
    await expect(old.reconcileStandaloneItem(command(next.claims[0]!, 'not_dispatched'))).rejects.toThrow();
    expect((await old.reconcileStandaloneItem(command(claim, 'not_dispatched', 2))).replayed).toBe(true);
    expect(await f.inspect()).toEqual(next.ledger);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('原执行仍在运行，后续未派发证明与历史矛盾，不得释放或重排', async () => {
    const f = await setup();
    f.at(300_000);
    const held = await f.recover(observed('running')).reconcileStandaloneItem(command(f.claim));
    const stale = command(f.claim, 'contradiction', rows(held.ledger)[0]!.revision);
    await expect(f.recover(observed('not_dispatched')).reconcileStandaloneItem(stale)).rejects.toThrow();
    expect(await f.inspect()).toEqual(held.ledger);
    expect((await f.store.claimStandaloneItems(request(held.ledger))).claims).toEqual([]);
  });

  it('工具完成未提交，两个宿主锁外核对同一回执，写后丢失通知再重放只发布一组', async () => {
    const f = await setup();
    const { result, worker } = await f.capture();
    f.at(300_000);
    await expect(f.store.submitStandaloneItemResult(f.claim, result)).rejects.toThrow();
    const input = command(f.claim);
    const both = Promise.withResolvers<void>();
    let count = 0;
    const inspect = vi.fn(async (ticket: StandaloneItemRecoveryTicket) => {
      expect(ticket.attempt).toEqual(worker.attempt);
      expect(ticket.ownerId).toBe('owner');
      expect(ticket.confirmedAt).toBeTruthy();
      if (++count === 2) both.resolve();
      await both.promise;
      return completed(result)(ticket);
    });
    const replies = await Promise.all(['host-1', 'host-2'].map(id => f.recover(inspect, id).reconcileStandaloneItem(input)));
    expect(replies.map(r => r.replayed).sort()).toEqual([false, true]);
    const done = await f.inspect();
    expect(active(done).submission?.receipt).toEqual(result.receipt);
    expect(done.operations.slice(-2).map(op => op.kind)).toEqual(['item-reconcile', 'item-submit']);
    expect(done.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(rows(done)[0]!.status).toBe('submitted');
    const before = await f.disk();
    const restarted = f.recover(inspect, 'host-3');
    expect((await restarted.reconcileStandaloneItem(input)).replayed).toBe(true);
    await expect(restarted.reconcileStandaloneItem({ ...input, operationId: 'new' })).rejects.toThrow();
    await expect(restarted.reconcileStandaloneItem({ ...input, expectedItemRevision: 2 })).rejects.toThrow();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(await f.disk()).toBe(before);
    expect(worker.execute).toHaveBeenCalledOnce();
    expect(await restarted.readStandaloneItemResult(locator(f.claim))).toMatchObject({ status: 'available', current: true });
    expect((await restarted.claimStandaloneItems(request(done))).claims.map(c => c.itemId)).toEqual([rows(done)[1]!.itemId]);
  });

  it.each(['exited', 'completed'] as const)('已报失联后核实 %s，保留旧记录，仅按实际结论释放名额', async state => {
    const f = await setup();
    const { result } = await f.capture();
    const lostLedger = await f.store.recordStandaloneItemIssue(f.claim, lost);
    const first = command(f.claim, 'unknown', rows(lostLedger)[0]!.revision);
    const held = await f.recover(observed('unknown')).reconcileStandaloneItem(first);
    expect((await f.store.claimStandaloneItems(request(held.ledger))).claims).toEqual([]);
    const second = command(f.claim, state, rows(held.ledger)[0]!.revision);
    const host = f.recover(state === 'completed' ? completed(result) : observed(state));
    const { ledger } = await host.reconcileStandaloneItem(second);
    expect(rows(ledger)[0]!.status).toBe(state === 'completed' ? 'submitted' : 'failed');
    expect(active(ledger).interruption).toMatchObject(lost);
    if (state === 'exited') expect(active(ledger).issue).toMatchObject({ stopped: true, status: 'failed' });
    expect((await host.reconcileStandaloneItem(second)).replayed).toBe(true);
    expect((await f.store.claimStandaloneItems(request(ledger))).claims).toHaveLength(1);
  });

  it('拒绝请求自带回执、会话冒用、缺失证明、错误摘要、已启动却声称未派发和文件替换', async () => {
    const f = await setup();
    const { result } = await f.capture();
    f.at(300_000);
    const input = command(f.claim);
    const before = await f.disk();
    await expect(f.store.reconcileStandaloneItem(input)).rejects.toThrow('可信');
    await expect(f.recover(completed(result)).reconcileStandaloneItem({ ...input, ...result })).rejects.toThrow();
    for (const inspect of [
      observed('not_dispatched'),
      async ticket => ({ ...await completed(result)(ticket), ownerId: 'other' }),
      async ticket => ({ ...await completed(result)(ticket), attempt: { ...ticket.attempt, sessionId: 'another' } }),
      async ticket => ({ ...await completed(result)(ticket), evidenceHash: sha('other') }),
      async ticket => ({ ...await observed('exited')(ticket), proofDigest: '' }),
    ] satisfies InspectStandaloneItemRecovery[]) {
      await expect(f.recover(inspect).reconcileStandaloneItem(input)).rejects.toThrow();
    }
    const folder = await itemOutputDirectory(root, result.receipt.source);
    await fs.writeFile(path.join(folder, result.receipt.outputs[0]!.ref), 'replaced');
    await expect(f.recover(completed(result)).reconcileStandaloneItem(input)).rejects.toThrow();
    expect(await f.disk()).toBe(before);
    expect((await f.store.claimStandaloneItems(request(await f.inspect()))).claims).toEqual([]);
  });

  it('在途核对期间另一宿主已核实退出，迟到的旧核对不得晋升候选', async () => {
    const f = await setup();
    const { result } = await f.capture();
    f.at(300_000);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = f.recover(async ticket => {
      entered.resolve();
      await release.promise;
      return completed(result)(ticket);
    });
    const pending = slow.reconcileStandaloneItem(command(f.claim));
    await Promise.race([entered.promise, pending]);
    try {
      await f.recover(observed('exited'), 'other').reconcileStandaloneItem(command(f.claim, 'exit'));
    } finally { release.resolve(); }
    await expect(pending).rejects.toThrow();
    const ledger = await f.inspect();
    expect(rows(ledger)[0]!.status).toBe('failed');
    expect(active(ledger).submission).toBeUndefined();
  });
});

describe('ACB.11-C6 先记录取消，后核实停止', () => {
  it('分发前取消经过重启仍然阻止首个普通 Worker 和清单派发', async () => {
    const f = await setup();
    const { definitionId } = f.claim;
    const agents = ['dispatcher', 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const }));
    const { ledger } = await launchStandaloneBoardRun(f.store, {
      definitionId, requestId: randomUUID(), version: 1, message: '等待取消',
    }, root, agents, { supportsForEach: true });
    const target = { definitionId, runId: ledger.runId };
    const stopped = await f.store.cancelStandaloneBatch({ ...target, expectedRunRevision: 0, operationId: 'early' });
    const restarted = f.restart();
    expect(await advanceStandaloneBoardRun(restarted, target, root)).toEqual(stopped);
    await expect(restarted.claimStandaloneWorkItem({
      ...target, workItemId: ledger.workItems[0]!.id, operationId: 'dispatch', payloadHash: 'dispatch',
      expectedRunRevision: stopped.revision, expectedWorkItemRevision: 0,
    })).rejects.toThrow('停止');
    expect(stopped.operations.map(op => op.kind)).toEqual(['batch-stop']);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('原派发检查等待文件核验时取消，返回前重新检查停止标记', async () => {
    const f = await setup();
    const read = f.store.inspectStandaloneRunWithBinding.bind(f.store);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(f.store, 'inspectStandaloneRunWithBinding').mockImplementationOnce(async (definitionId: string, runId: string) => {
      const snapshot = await read(definitionId, runId);
      entered.resolve();
      await release.promise;
      return snapshot;
    });
    const pending = f.ports.currentClaim(f.claim);
    await Promise.race([pending, entered.promise]);
    try { await f.restart().cancelStandaloneBatch(f.stop(f.ledger)); }
    finally { release.resolve(); }
    expect(await pending).toBeNull();
  });

  it('第 2 项完成后取消，拒绝补位、续租、迟到结果和普通交付，原文件可回读，未停项继续占位', async () => {
    const f = await setup(5, 4);
    const late = await f.capture();
    const second = f.claims[1]!;
    const done = await f.capture(second);
    const ledger = await f.store.submitStandaloneItemResult(second, done.result);
    const cancel = f.stop(ledger);
    await expect(f.store.cancelStandaloneBatch({ ...cancel, expectedRunRevision: 1 })).rejects.toThrow();
    const stopped = await f.store.cancelStandaloneBatch(cancel);
    expect(stopped.stopRequestedAt).toBe(f.clock().toISOString());
    expect(stopped.operations.at(-1)?.kind).toBe('batch-stop');
    expect(stopped.workItems).toEqual(ledger.workItems);
    expect(await f.restart().cancelStandaloneBatch(cancel)).toEqual(stopped);
    expect(await f.restart().cancelStandaloneBatch({ ...cancel, operationId: 'second-stop' })).toEqual(stopped);
    await expect(f.store.cancelStandaloneBatch(f.stop(stopped))).rejects.toThrow();
    await expect(f.store.claimStandaloneItems(request(stopped))).rejects.toThrow();
    await expect(f.store.claimStandaloneWorkItem({ ...request(stopped), workItemId: ledger.workItems[2]!.id,
      expectedWorkItemRevision: 0, operationId: 'report', payloadHash: 'report' })).rejects.toThrow('停止');
    expect(await f.ports.currentClaim(f.claim)).toBeNull();
    await expect(f.ports.confirmSession(f.claims[2]!, standaloneItemSessionId(f.claims[2]!))).rejects.toThrow();
    await expect(f.store.renewStandaloneItemLease({ claim: f.claim, operationId: 'late' })).rejects.toThrow();
    await expect(f.store.submitStandaloneItemResult(f.claim, late.result)).rejects.toThrow();
    await expect(f.store.recordStandaloneItemIssue(f.claim, lost)).rejects.toThrow();
    const pending = await f.recover(observed('running')).reconcileStandaloneItem(command(f.claim));
    expect(rows(pending.ledger).map(r => r.status)).toEqual(['unknown', 'submitted', 'running', 'running', 'pending']);
    const stopProof = command(f.claim, 'confirmed', rows(pending.ledger)[0]!.revision);
    const final = await f.recover(completed(late.result)).reconcileStandaloneItem(stopProof);
    expect(rows(final.ledger)[0]!.status).toBe('canceled');
    expect(active(final.ledger).submission).toBeUndefined();
    const unstarted = await f.recover(observed('not_dispatched')).reconcileStandaloneItem(command(f.claims[2]!, 'never'));
    expect(rows(unstarted.ledger)[2]!.status).toBe('canceled');
    const latest = await f.restart().cancelStandaloneBatch(cancel);
    expect(latest.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(latest.operations.filter(op => op.kind === 'batch-stop')).toHaveLength(1);
    expect(await f.store.readStandaloneItemResult(locator(f.claim))).toEqual({ status: 'unavailable' });
    const glb = done.result.receipt.outputs[0]!;
    expect(sha(await f.store.readStandaloneItemFile(locator(second), glb.ref, collect))).toBe(glb.digest);
    expect(await f.inspect()).toEqual(latest);
  });

  it.each(['submit', 'reconcile', 'renew', 'claim'] as const)('取消在 %s 写入获得锁前落账，旧请求无副作用', async action => {
    const f = await setup(3, 2);
    const { result } = await f.capture();
    await f.store.recordStandaloneItemIssue(f.claims[1]!, { status: 'failed', stopped: true, reason: '失败' });
    const before = await f.inspect();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lock = new FileCollaborationMutationLock(root);
    let calls = 0;
    const mutationLock: CollaborationMutationLockPort = {
      async withLock(key, operation) {
        if (++calls === (action === 'reconcile' ? 2 : 1)) {
          entered.resolve();
          await release.promise;
        }
        return lock.withLock(key, operation);
      },
    };
    f.at(action === 'reconcile' ? 300_000 : 1000);
    const slow = f.restart({ mutationLock, inspectStandaloneItemRecovery: completed(result) });
    const pending = action === 'reconcile' ? slow.reconcileStandaloneItem(command(f.claim))
      : action === 'submit' ? slow.submitStandaloneItemResult(f.claim, result)
        : action === 'renew' ? slow.renewStandaloneItemLease({ claim: f.claim, operationId: 'renew' })
          : slow.claimStandaloneItems(request(before));
    await Promise.race([entered.promise, pending]);
    try { await f.store.cancelStandaloneBatch(f.stop(before)); }
    finally { release.resolve(); }
    await expect(pending).rejects.toThrow();
    const ledger = await f.inspect();
    expect(ledger.workItems).toEqual(before.workItems);
    expect(ledger.operations.slice(before.revision).map(op => op.kind)).toEqual(['batch-stop']);
  });

  it('删除停止标记、篡改续租链或退出证明后拒绝写入，不修复旧账', async () => {
    const f = await setup();
    f.at(100_000);
    const renewed = await f.store.renewStandaloneItemLease({ claim: f.claim, operationId: 'renew' });
    await f.store.cancelStandaloneBatch(f.stop(renewed));
    const { ledger } = await f.recover(observed('exited')).reconcileStandaloneItem(command(f.claim));
    const entry = active(ledger);
    for (const patch of [
      { stopRequestedAt: undefined },
      { operations: ledger.operations.map(op => op.reconciliation
        ? { ...op, reconciliation: { ...op.reconciliation, observation: { state: 'unknown' } } } : op) },
      ...[{ leaseExpiresAt: new Date(f.clock().getTime() + 1_000_000).toISOString() },
        { renewals: [] }, { renewals: [{ ...entry.renewals![0], operationId: 'other' }] }].map(change => ({
        workItems: ledger.workItems.map(item => !item.batch ? item : { ...item, batch: { ...item.batch,
          items: item.batch.items.map(row => row.itemId !== f.claim.itemId ? row
            : { ...row, workerAttempts: [{ ...entry, ...change }] }) } }),
      })),
    ]) {
      const data = JSON.stringify({ ...ledger, ...patch });
      await fs.writeFile(f.file, data);
      await expect(f.inspect()).rejects.toThrow();
      await expect(f.store.cancelStandaloneBatch(f.stop(ledger))).rejects.toThrow();
      expect(await f.disk()).toBe(data);
    }
  });
});
