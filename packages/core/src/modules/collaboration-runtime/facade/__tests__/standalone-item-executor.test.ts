// @vitest-environment node
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import { describe, expect, it, vi } from 'vitest';

import { CollaborationMutationConflictError, type CollaborationExecutionStore } from '../contract-execution';
import type { InspectStandaloneItemIssue } from '../standalone-agent-worker';
import type { StandaloneItemToolParameters } from '../standalone-item-tool';
import { executeStandaloneBatchItem, startStandaloneItems } from '../standalone-run-executor';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { toolName } from './standalone-batch-fixture';
import { collect, fixture, root, userId } from './standalone-item-fixture';

type Reservation = Awaited<ReturnType<CollaborationExecutionStore['claimStandaloneItems']>>;
type Worker = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['worker']>>;
const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const waiting = { status: 'needs_input', stopped: true, reason: '缺少尺寸' } as const;
const failed = { status: 'failed', stopped: true, reason: '工具执行失败' } as const;

function request(ledger: StandaloneRunLedger, hostCapacity?: number) {
  const parent = ledger.workItems[1]!;
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: parent.id,
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: parent.revision, hostCapacity,
  };
}

async function setup(count = 20, limit = 4) {
  const f = await fixture(count, limit);
  const restart = (deps: Parameters<typeof f.restart>[0] = {}) => f.restart({ standaloneItemHost: f.host, ...deps });
  const store = restart();
  const input = request(f.materialized);
  const inspect = () => store.inspectStandaloneRun(input.definitionId, input.runId);
  const options = { resolveIdentity: f.ports.resolveIdentity };
  const start = (reservation: Reservation) => startStandaloneItems(store, reservation, root, options);
  const workers = async (reservation: Reservation) => {
    const installed = [];
    for (const claim of reservation.claims) installed.push(await f.worker(claim));
    return installed;
  };
  return { ...f, store, restart, input, inspect, options, start, workers };
}

// Block actual isolated Pi tool calls, never a claim or the ledger lock.
async function controlled(count: number, limit: number, withIssues = false) {
  const f = await setup(count, limit);
  const starts: number[] = [];
  const finishes: number[] = [];
  const running = new Set<number>();
  const tasks = new Map<number, { worker: Worker; release(): void; completion: Promise<StandaloneRunLedger> }>();
  let peak = 0;
  const inspectIssue: InspectStandaloneItemIssue = vi.fn(async attempt => {
    const seventh = tasks.get(7)?.worker;
    return withIssues && seventh?.attempt.attemptId === attempt.attemptId ? { attempt, issue: failed } : null;
  });
  async function fill(ledger: StandaloneRunLedger) {
    const reservation = await f.store.claimStandaloneItems(request(ledger));
    const ready = [];
    for (const worker of await f.workers(reservation)) {
      const ordinal = rows(ledger).find(row => row.itemId === worker.claim.itemId)!.ordinal;
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      worker.execute.mockImplementationOnce(async (call, raw) => {
        starts.push(ordinal);
        running.add(ordinal);
        peak = Math.max(peak, running.size);
        started.resolve();
        await finish.promise;
        try {
          if (withIssues && ordinal === 3) {
            const input = raw as StandaloneItemToolParameters;
            await collect(input.readInput());
            return { content: [], details: { source: input.source, issue: waiting } };
          }
          if (withIssues && ordinal === 7) throw new Error('needs_input ' + f.inputRoot + worker.sessionId);
          return await worker.runTool(call, raw);
        } finally {
          finishes.push(ordinal);
          running.delete(ordinal);
        }
      });
      ready.push({ ordinal, worker, started: started.promise, release: finish.resolve });
    }
    const executions = startStandaloneItems(f.store, reservation, root, { ...f.options, inspectIssue });
    expect(executions.map(e => e.claim)).toEqual(reservation.claims);
    for (const [i, execution] of executions.entries()) {
      const entry = ready[i]!;
      tasks.set(entry.ordinal, { ...entry, completion: execution.completion });
    }
    await Promise.all(ready.map(entry => entry.started));
    return ready.map(entry => entry.ordinal);
  }
  async function finish(ordinal: number) {
    const task = tasks.get(ordinal)!;
    task.release();
    const ledger = await task.completion;
    expect(rows(ledger)[ordinal - 1]!.status).not.toBe('running');
    return ledger;
  }
  return { ...f, tasks, fill, finish, starts, finishes, running, peak: () => peak, inspectIssue };
}

describe('ACB.9-C1/C3 有界逐项执行', () => {
  it.each([true, false])('宿主隔离函数经过登记与现场核验，同名普通工具无权替代，执行时有效 %s', async valid => {
    const f = await setup(1);
    let worker: Worker;
    const execute = vi.fn((id: string, params: unknown) => worker.runTool(id, params));
    const executionTool = { name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute };
    const isIsolatedTool = vi.fn((fn: unknown) => fn === execute);
    const host = { ...f.host, executionTool, isIsolatedTool };
    expect(() => f.restart({ standaloneItemHost: {
      ...host, executionTool: { ...executionTool, execute: vi.fn() },
    } })).toThrow('身份');
    const store = f.restart({ standaloneItemHost: host });
    const grant = await store.claimStandaloneItems(f.input);
    worker = await f.worker(grant.claims[0]!);
    if (!valid) isIsolatedTool.mockReturnValue(false);
    const [task] = startStandaloneItems(store, grant, root, f.options);
    const result = await task!.completion;
    expect(rows(result)[0]!.status).toBe(valid ? 'submitted' : 'failed');
    expect(isIsolatedTool).toHaveBeenLastCalledWith(execute);
    expect(execute).toHaveBeenCalledTimes(valid ? 1 : 0);
    expect(worker.execute).not.toHaveBeenCalled();
    expect(worker.seen).toEqual(valid ? [[toolName]] : []);
    expect(worker.session.getTools()).toEqual(worker.tools);
    expect(JSON.stringify(result)).not.toContain('executionTool');
  });

  it.each([false, true])('第 1 项最后退出，按单项落账补位，缺料与抛错注入 %s', async withIssues => {
    const f = await controlled(20, 4, withIssues);
    expect(await f.fill(f.materialized)).toEqual([1, 2, 3, 4]);
    expect(f.running).toEqual(new Set([1, 2, 3, 4]));
    for (let i = 2; i <= 20; i++) {
      const ledger = await f.finish(i);
      expect(await f.fill(ledger)).toEqual(i <= 17 ? [i + 3] : []);
      expect(f.running.has(1)).toBe(true);
      expect(f.running.size).toBe(Math.min(4, 21 - i));
    }
    const done = await f.finish(1);
    expect(await f.fill(done)).toEqual([]);
    expect(f.peak()).toBe(4);
    expect(f.starts).toHaveLength(20);
    expect(new Set(f.starts).size).toBe(20);
    expect(f.finishes).toEqual([...Array.from({ length: 19 }, (_, i) => i + 2), 1]);
    expect(done.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(done.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(rows(done).filter(row => row.status === 'submitted')).toHaveLength(withIssues ? 18 : 20);
    expect(new Set(rows(done).map(row => row.workerAttempts![0]!.expectedSessionId)).size).toBe(20);
    for (const row of rows(done)) {
      const { worker } = f.tasks.get(row.ordinal)!;
      expect(row.workerAttempts).toHaveLength(1);
      expect(worker.session.prompt).toHaveBeenCalledOnce();
      expect(worker.execute).toHaveBeenCalledOnce();
      expect(worker.dispatch).not.toHaveBeenCalled();
      const entry = row.workerAttempts![0]!;
      expect(entry.attemptId).toBe(worker.claim.attemptId);
      expect(entry.confirmedAt).toBeTruthy();
      if (withIssues && [3, 7].includes(row.ordinal)) {
        expect(entry.issue).toMatchObject(row.ordinal === 3 ? waiting : failed);
        expect(entry.submission).toBeUndefined();
        expect(JSON.stringify(entry.issue)).not.toContain(f.inputRoot);
      } else {
        expect(entry.submission?.receipt.source).toMatchObject(worker.attempt);
        expect(entry.submission?.receipt.outputs).toHaveLength(2);
      }
    }
    expect(f.inspectIssue).toHaveBeenCalledTimes(withIssues ? 1 : 0);
    expect(await f.inspect()).toEqual(done);
  });

  it.each([[1, 1], [4, 3], [20, 3]])('ACB.9-C2/ACB.7-C5 三个输入上限 %i，实际峰值 %i，逐项共调用三次', async (limit, peak) => {
    const f = await controlled(3, limit);
    let ledger = f.materialized;
    await f.fill(ledger);
    for (const ordinal of [1, 2, 3]) {
      ledger = await f.finish(ordinal);
      await f.fill(ledger);
    }
    expect(f.peak()).toBe(peak);
    expect(f.starts.sort()).toEqual([1, 2, 3]);
    expect(rows(ledger).map(row => row.status)).toEqual(['submitted', 'submitted', 'submitted']);
    expect(ledger.operations.filter(op => op.kind === 'item-claim')).toHaveLength(3);
  });
});

describe('ACB.9-C4 启动权与写入冲突', () => {
  it('同版竞争、并发重入和迟到重入只启动四次，同时放行后保留全部真实结果', async () => {
    const f = await setup();
    const contenders = await Promise.all([f.store, f.restart()].map(async store =>
      ({ store, reservation: await store.claimStandaloneItems(f.input) })));
    const winner = contenders.find(c => c.reservation.claims.length)!;
    const loser = contenders.find(c => !c.reservation.claims.length)!;
    const { store, reservation } = winner;
    const workers = await f.workers(reservation);
    const submit = vi.spyOn(store, 'submitStandaloneItemResult');
    const issue = vi.spyOn(store, 'recordStandaloneItemIssue');
    const gate = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let pending = 4;
    for (const worker of workers) {
      worker.execute.mockImplementationOnce(async (id, raw) => {
        if (--pending === 0) ready.resolve();
        await gate.promise;
        return worker.runTool(id, raw);
      });
    }
    expect(startStandaloneItems(loser.store, loser.reservation, root, f.options)).toEqual([]);
    const first = startStandaloneItems(store, reservation, root, f.options);
    const duplicate = () => startStandaloneItems(store, {
      claims: structuredClone(reservation.claims), ports: { ...reservation.ports },
    }, root, f.options);
    expect(duplicate()).toEqual([]);
    await ready.promise;
    expect(duplicate()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all(first.map(task => task.completion));
    expect(duplicate()).toEqual([]);
    const done = await f.inspect();
    expect(rows(done).slice(0, 4).map(row => row.status)).toEqual(Array(4).fill('submitted'));
    expect(done.revision).toBe(reservation.ledger.revision + 8);
    expect(submit).toHaveBeenCalledTimes(4);
    expect(issue).not.toHaveBeenCalled();
    for (const worker of workers) expect(worker.session.prompt).toHaveBeenCalledOnce();
  });

  it('直接调用捕获接口时，复制同一授权也不能并发启动两个会话', async () => {
    const f = await setup(1);
    const { ports, claims } = await f.store.claimStandaloneItems(f.input);
    const worker = await f.worker(claims[0]!);
    const resolveIdentity = vi.fn(f.ports.resolveIdentity!);
    const capture = () => executeStandaloneBatchItem(f.store, { ...worker.claim }, { ...ports, resolveIdentity }, root);
    const results = await Promise.allSettled([capture(), capture()]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    await expect(capture()).rejects.toThrow('认领');
    expect(resolveIdentity).toHaveBeenCalledOnce();
    expect(worker.session.prompt).toHaveBeenCalledOnce();
  });

  it('短暂锁冲突复用原始对象，持续冲突向上报告，不重跑模型或误记失败', async () => {
    const f = await setup(2);
    const reservation = await f.store.claimStandaloneItems(f.input);
    const workers = await f.workers(reservation);
    const real = f.store.submitStandaloneItemResult.bind(f.store);
    const conflict = new CollaborationMutationConflictError('锁冲突');
    const submit = vi.spyOn(f.store, 'submitStandaloneItemResult').mockImplementation(async (claim, result) => {
      if (claim.itemId === workers[1]!.claim.itemId || submit.mock.calls.filter(([c]) => c === claim).length === 1) {
        throw conflict;
      }
      return real(claim, result);
    });
    const issue = vi.spyOn(f.store, 'recordStandaloneItemIssue');
    const results = await Promise.allSettled(f.start(reservation).map(e => e.completion));
    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]).toEqual({ status: 'rejected', reason: conflict });
    expect(f.start(reservation)).toEqual([]);
    for (const worker of workers) {
      const calls = submit.mock.calls.filter(([claim]) => claim.attemptId === worker.claim.attemptId);
      expect(calls).toHaveLength(2);
      expect(calls[0]![1]).toBe(calls[1]![1]);
      expect(worker.execute).toHaveBeenCalledOnce();
    }
    expect(rows(await f.inspect()).map(row => row.status)).toEqual(['submitted', 'running']);
    expect(issue).not.toHaveBeenCalled();
  });
});

describe('ACB.9-C6 退出证明与失联占位', () => {
  it('启动器明确拒绝且未创建会话才释放，启动响应丢失则保留占位', async () => {
    const f = await setup(3, 2);
    const grant = await f.store.claimStandaloneItems(f.input);
    const [rejected, lost] = await f.workers(grant);
    const { launcherRegistry } = await import('../../../../lib/features/services/launcher');
    vi.spyOn(launcherRegistry, 'launch').mockImplementation(async ({ sessionId }) => {
      if (sessionId === lost!.sessionId) throw new Error('启动失败 ' + f.inputRoot);
      return { success: false, sessionId: '', systemPrompt: '', agentType: 'assistant', baseDir: '', error: f.inputRoot };
    });
    await Promise.all(f.start(grant).map(e => e.completion));
    const done = await f.inspect();
    expect(rows(done).map(row => row.status)).toEqual(['failed', 'unknown', 'pending']);
    expect(JSON.stringify(rows(done))).not.toContain(f.inputRoot);
    expect(rejected!.session.prompt).not.toHaveBeenCalled();
    expect(lost!.session.prompt).not.toHaveBeenCalled();
    expect((await f.store.claimStandaloneItems(request(done))).claims).toHaveLength(1);
  });

  it('失联后只补三个，异常文本和伪造的停止标志不释放名额，启动前身份失败独立落账', async () => {
    const f = await setup();
    const reservation = await f.store.claimStandaloneItems(f.input);
    const [lost, startup, missing, ok] = await f.workers(reservation);
    lost!.session.prompt.mockRejectedValueOnce(Object.assign(new Error(f.inputRoot), waiting));
    await rm(path.join(f.inputRoot, f.names[2]!));
    const failure = startStandaloneItems(f.store, { ...reservation, claims: [startup!.claim] }, root, {
      resolveIdentity: async () => { throw new Error(f.inputRoot + startup!.sessionId); },
    });
    const remaining = f.start(reservation);
    expect(remaining).toHaveLength(3);
    await Promise.all([...failure, ...remaining].map(e => e.completion));
    const done = await f.inspect();
    const first = rows(done).slice(0, 4);
    expect(first.map(row => row.status)).toEqual(['unknown', 'failed', 'failed', 'submitted']);
    expect(first[0]!.workerAttempts![0]!.issue).toMatchObject({ stopped: false });
    expect(first[1]!.workerAttempts![0]!.confirmedAt).toBeUndefined();
    expect(startup!.session.prompt).not.toHaveBeenCalled();
    expect(missing!.execute).not.toHaveBeenCalled();
    expect(ok!.execute).toHaveBeenCalledOnce();
    const issues = JSON.stringify(first.map(row => row.workerAttempts![0]!.issue));
    expect(issues).not.toContain(f.inputRoot);
    expect(issues).not.toContain('acb-');
    expect(f.start(reservation)).toEqual([]);
    const next = await f.store.claimStandaloneItems(request(done));
    expect(next.claims.map(c => c.itemId)).toEqual(rows(done).slice(4, 7).map(r => r.itemId));
    const replacements = await f.workers(next);
    const running = f.start(next);
    await Promise.all(running.map(e => e.completion));
    expect(replacements.every(w => w.execute.mock.calls.length === 1)).toBe(true);
    expect(rows(await f.inspect()).slice(0, 4)).toEqual(first);
    expect(lost!.session.prompt).toHaveBeenCalledOnce();
  });

  it('工具回执必须属于当前调用且确认退出，模型文本和普通异常不能替代回执', async () => {
    const f = await setup(6, 6);
    const reservation = await f.store.claimStandaloneItems(f.input);
    const [wrong, unsure, disconnected, privateReason, busy] = await f.workers({
      ...reservation, claims: reservation.claims.slice(0, 5),
    });
    const text = await f.worker(reservation.claims[5]!, 1, 'text');
    for (const worker of [wrong!, unsure!, privateReason!, busy!]) {
      worker.execute.mockImplementationOnce(async (_id, raw) => {
        const { source } = raw as StandaloneItemToolParameters;
        const issue = worker === unsure ? { ...waiting, stopped: false }
          : worker === privateReason ? { ...failed, reason: f.inputRoot + worker.sessionId } : waiting;
        return { content: [], details: {
          source: worker === wrong ? { ...source, toolCallId: 'other' } : source, issue,
        } };
      });
    }
    const isBusy = busy!.session.isBusy;
    busy!.session.isBusy = () => busy!.execute.mock.calls.length > 0 || isBusy();
    disconnected!.execute.mockRejectedValueOnce(new Error(JSON.stringify({ issue: failed })));
    await Promise.all(f.start(reservation).map(e => e.completion));
    const done = await f.inspect();
    expect(rows(done).map(row => row.status)).toEqual(['unknown', 'unknown', 'unknown', 'failed', 'unknown', 'failed']);
    const issues = rows(done).map(row => row.workerAttempts![0]!.issue);
    expect(issues[3]!.reason).not.toContain(root);
    expect(issues[3]!.reason).not.toContain(privateReason!.sessionId);
    expect(text.execute).not.toHaveBeenCalled();
    expect(done.operations.some(op => op.kind === 'item-submit')).toBe(false);
  });

  it('会话在确认后变忙，保留名额且不向已占用的会话发提示', async () => {
    const f = await setup(2, 1);
    const grant = await f.store.claimStandaloneItems(f.input);
    const worker = await f.worker(grant.claims[0]!);
    const confirm = grant.ports.confirmSession;
    grant.ports.confirmSession = async (claim, sessionId) => {
      await confirm(claim, sessionId);
      worker.session.isBusy = () => true;
    };
    const done = await f.start(grant)[0]!.completion;
    expect(rows(done)[0]!.status).toBe('unknown');
    expect(worker.session.prompt).not.toHaveBeenCalled();
    expect((await f.store.claimStandaloneItems(request(done))).claims).toEqual([]);
  });

  it('宿主报告对应另一个尝试时仍占位', async () => {
    const f = await setup(1);
    const grant = await f.store.claimStandaloneItems(f.input);
    const worker = await f.worker(grant.claims[0]!);
    worker.execute.mockRejectedValueOnce(new Error('失败'));
    const [task] = startStandaloneItems(f.store, grant, root, {
      ...f.options, inspectIssue: async attempt => ({ attempt: { ...attempt, attemptId: 'other' }, issue: failed }),
    });
    expect(rows(await task!.completion)[0]!.status).toBe('unknown');
  });

  it('宿主已记失联后，迟到的工具成功和会话确认不能覆盖占位或补记失败', async () => {
    const f = await setup(2, 1);
    const grant = await f.store.claimStandaloneItems(f.input);
    const worker = await f.worker(grant.claims[0]!);
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    worker.execute.mockImplementationOnce(async (id, params) => {
      const result = await worker.runTool(id, params);
      ready.resolve();
      await release.promise;
      return result;
    });
    const submit = vi.spyOn(f.store, 'submitStandaloneItemResult');
    const [task] = f.start(grant);
    await ready.promise;
    const lost = await f.store.recordStandaloneItemIssue(worker.claim,
      { status: 'unknown', stopped: false, reason: '宿主未收到停止确认' });
    const issue = vi.spyOn(f.store, 'recordStandaloneItemIssue');
    release.resolve();
    await expect(task!.completion).rejects.toThrow('执行权');
    await expect(grant.ports.confirmSession(worker.claim, worker.sessionId)).rejects.toThrow();
    expect(f.start(grant)).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect((await f.store.claimStandaloneItems(request(lost))).claims).toEqual([]);
    expect(await f.inspect()).toEqual(lost);
  });
});

describe('ACB.9-C7 整批门控', () => {
  it('四份候选落账后直接启动第 5 项，清单损坏不再启动、不改旧账、不放行下游', async () => {
    const f = await setup(8);
    const initial = await f.store.claimStandaloneItems(f.input);
    await f.workers(initial);
    await Promise.all(f.start(initial).map(e => e.completion));
    const done = await f.inspect();
    const next = await f.store.claimStandaloneItems(request(done, 1));
    const fifth = await f.worker(next.claims[0]!);
    const [task] = f.start(next);
    const candidate = await task!.completion;
    expect(fifth.execute).toHaveBeenCalledOnce();
    expect(rows(candidate).slice(0, 5).every(row => row.status === 'submitted')).toBe(true);
    expect(candidate.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(candidate.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    const grant = await f.store.claimStandaloneItems(request(candidate, 1));
    const sixth = await f.worker(grant.claims[0]!);
    const file = path.join(f.artifacts, '../ledger.json');
    const bytes = JSON.stringify(grant.ledger).replaceAll(grant.ledger.workItems[1]!.batch!.manifestDigest, '0'.repeat(64));
    await writeFile(file, bytes);
    await expect(f.start(grant)[0]!.completion).rejects.toThrow();
    await expect(f.store.claimStandaloneItems(request(grant.ledger))).rejects.toThrow();
    expect(sixth.session.prompt).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe(bytes);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it.each(['identity', 'prepare', 'submit'])('阶段 %s 撤销根授权，原始错误上报，不转为单项失败', async phase => {
    const f = await setup(2);
    let revoked = false;
    const store = f.restart({
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => revoked ? null : {
          scope, batchId: 'drawings', input: { kind: 'directory', ref: 'grant-1' }, listInputs: f.listInputs,
        },
      },
      standaloneItemHost: {
        ...f.host, authorize: async (scope, purpose) => {
          if (phase === 'prepare' && purpose === 'execute') revoked = true;
          return f.authorize(scope);
        },
      },
    });
    const grant = await store.claimStandaloneItems(request(f.materialized, 1));
    const worker = await f.worker(grant.claims[0]!);
    const issue = vi.spyOn(store, 'recordStandaloneItemIssue');
    if (phase === 'submit') {
      const submit = store.submitStandaloneItemResult.bind(store);
      vi.spyOn(store, 'submitStandaloneItemResult').mockImplementation((claim, result) => {
        revoked = true;
        return submit(claim, result);
      });
    }
    const [task] = startStandaloneItems(store, grant, root, {
      resolveIdentity: async item => {
        if (phase === 'identity') revoked = true;
        return f.options.resolveIdentity!(item);
      },
    });
    await expect(task!.completion).rejects.toThrow('原始授权');
    expect(issue).not.toHaveBeenCalled();
    expect(worker.execute).toHaveBeenCalledTimes(phase === 'submit' ? 1 : 0);
    if (phase === 'identity') expect(worker.session.prompt).not.toHaveBeenCalled();
    const current = await f.inspect();
    expect(rows(current).map(row => row.status)).toEqual(['running', 'pending']);
    await expect(store.claimStandaloneItems(request(current))).rejects.toThrow('原始授权');
  });
});
