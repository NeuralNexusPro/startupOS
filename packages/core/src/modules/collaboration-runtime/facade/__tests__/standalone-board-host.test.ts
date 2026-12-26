// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '../../../../lib/features/agent-collaboration';
import { NotificationManager, NotificationStatus } from '../../../../lib/integrations/pi-agent/notification-system';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { originOSStandaloneWorker, type StandaloneWorkerRequest } from '../standalone-agent-worker';
import { findStandaloneBoardRun, launchStandaloneBoardRun, notifyStandaloneItemIssues } from '../standalone-board';
import { StandaloneBoardHost, StandaloneItemCapacity, type StandaloneBoardHostOptions } from '../standalone-board-host';
import type { StandaloneItemToolParameters } from '../standalone-item-tool';
import type { StandaloneItemExecution } from '../standalone-run-executor';
import type { StandaloneRunLedger, StandaloneWorkItemState } from '../standalone-work-item-plan';
import { installAgent, toolName } from './standalone-batch-fixture';
import { collect, fixture, root, userId } from './standalone-item-fixture';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ClaimRequest = Parameters<StandaloneBoardHost['store']['claimStandaloneItems']>[0];
const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const capabilities = { supportsForEach: true };
const agents = ['dispatcher', 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const }));

function service(f: Fixture, options: Partial<StandaloneBoardHostOptions> = {}) {
  const contracts = new SolutionExecutionContractStore(root);
  return new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, {
    root, capabilities,
    dependencies: {
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => ({
          scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs: f.listInputs,
        }),
      },
      standaloneItemHost: f.host,
    },
    ports: {
      resolveIdentity: f.ports.resolveIdentity!,
      worker: { execute: async () => { throw new Error('禁止将逐项父节点交给普通 Worker'); } },
    },
    onError: vi.fn(),
    ...options,
  });
}

// Only install the controlled Pi tool for a grant actually issued by the store. The host drives every refill.
async function controlled(count: number, limit = 4, fault?: 'issues' | 'lost') {
  const f = await fixture(count, limit);
  const target = { definitionId: f.materialized.scope.definitionId, runId: f.materialized.runId };
  const gates = rows(f.materialized).map(() => ({
    started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(),
    execution: Promise.withResolvers<StandaloneItemExecution>(),
  }));
  const ordinal = (id: string) => rows(f.materialized).find(row => row.itemId === id)!.ordinal;
  const gate = (i: number) => gates[i - 1]!;
  const starts: number[] = [];
  const exits: number[] = [];
  const active = new Set<number>();
  let peak = 0;
  const errors = vi.fn();
  const downstream = vi.fn(async (request: StandaloneWorkerRequest) => {
    await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), '汇总');
    return { sessionId: request.item.workerAttempts!.at(-1)!.expectedSessionId, evidenceText: '汇总' };
  });
  const hosts: StandaloneBoardHost[] = [];
  function create(capacity?: StandaloneItemCapacity, beforeClaim?: (request: ClaimRequest) => Promise<void>) {
    const host = service(f, {
      capacity, onError: errors, ports: { resolveIdentity: f.ports.resolveIdentity!, worker: { execute: downstream } },
      onItemStarted: execution => gate(ordinal(execution.claim.itemId)).execution.resolve(execution),
      inspectIssue: async attempt => fault === 'issues' && ordinal(attempt.itemId) === 7
        ? { attempt, issue: { stopped: true, status: 'failed', reason: '工具执行失败' } } : null,
    });
    hosts.push(host);
    const claim = host.store.claimStandaloneItems.bind(host.store);
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementation(async request => {
      await beforeClaim?.(request);
      const grant = await claim(request);
      for (const token of grant.claims) {
        const i = ordinal(token.itemId);
        const worker = await f.worker(token);
        const start = async () => {
          starts.push(i);
          active.add(i);
          peak = Math.max(peak, active.size);
          gate(i).started.resolve();
          await gate(i).release.promise;
        };
        if (fault === 'lost' && i === 1) {
          worker.session.prompt.mockImplementationOnce(async () => { await start(); throw new Error('失联'); });
          continue;
        }
        worker.execute.mockImplementationOnce(async (call, raw) => {
          await start();
          try {
            if (fault === 'issues' && i === 3) {
              const input = raw as StandaloneItemToolParameters;
              await collect(input.readInput());
              const issue = { status: 'needs_input', stopped: true, reason: '缺少尺寸' };
              return { content: [], details: { source: input.source, issue } };
            }
            if (fault === 'issues' && i === 7) throw new Error('工具异常');
            return await worker.runTool(call, raw);
          } finally {
            active.delete(i);
            exits.push(i);
          }
        });
      }
      return grant;
    });
    return host;
  }
  const start = (...ids: number[]) => Promise.all(ids.map(i => gate(i).started.promise));
  const finish = async (i: number) => {
    gate(i).release.resolve();
    return (await gate(i).execution.promise).completion;
  };
  async function drain() {
    await Promise.all(hosts.map(host => host.drain()));
    return f.store.inspectStandaloneRun(target.definitionId, target.runId);
  }
  return {
    ...f, create, target, start, finish, drain, starts, exits, active, errors, downstream, peak: () => peak,
    releaseAll: () => gates.forEach(g => g.release.resolve()),
  };
}

describe('独立协作长驻宿主', () => {
  it('ACB.9-C1/C3/C5 无观察端时仍按单项落账补位，20 项峰值 4，缺料和失败均只执行一次', async () => {
    const f = await controlled(20, 4, 'issues');
    const host = f.create();
    const accepted = await host.advance(f.target);
    expect(accepted).toEqual(f.materialized);
    await f.start(1, 2, 3, 4);
    expect(f.starts.slice().sort()).toEqual([1, 2, 3, 4]);
    // No observer is connected. No subsequent commands, page timer or explicit call to claim the next row.
    for (let i = 2; i <= 20; i++) {
      const ledger = await f.finish(i);
      expect(rows(ledger)[i - 1]!.status).not.toBe('running');
      if (i <= 17) await f.start(i + 3);
      expect(f.active.has(1)).toBe(true);
      expect(f.active.size).toBe(Math.min(4, 21 - i));
    }
    await f.finish(1);
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.peak()).toBe(4);
    expect(f.starts).toHaveLength(20);
    expect(new Set(f.starts).size).toBe(20);
    expect(f.exits).toEqual([...Array.from({ length: 19 }, (_, i) => i + 2), 1]);
    expect(rows(done).filter(row => row.status === 'submitted')).toHaveLength(18);
    expect(rows(done)[2]!.workerAttempts![0]!.issue).toMatchObject({ status: 'needs_input', reason: '缺少尺寸' });
    expect(rows(done)[6]!.workerAttempts![0]!.issue).toMatchObject({ status: 'failed', reason: '工具执行失败' });
    expect(rows(done).every(row => row.workerAttempts?.length === 1)).toBe(true);
    expect(done.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    const manager = new NotificationManager(root);
    const notices = () => manager.listNotifications({ sessionId: f.target.runId });
    const alerts = await notices();
    expect(alerts).toHaveLength(2);
    for (const [index, reason] of [[2, '缺少尺寸'], [6, '工具执行失败']] as const) {
      const row = rows(done)[index]!;
      const batchItem = { workItemId: done.workItems[1]!.id, itemId: row.itemId, attemptId: row.workerAttempts![0]!.attemptId };
      expect(alerts).toContainEqual(expect.objectContaining({
        message: expect.stringContaining(reason),
        payload: expect.objectContaining({ kind: 'batch-item-issue', activationTarget: {
          entryType: 'agent-collaboration', entryId: f.target.definitionId, runId: f.target.runId, batchItem,
        } }),
      }));
      expect(JSON.stringify(alerts)).not.toContain(row.inputRef);
    }
    const read = alerts[0]!;
    await manager.updateNotificationStatus(read.id, NotificationStatus.READ);
    await f.create().recover({ ...f.target, operationId: 'restore-notices' });
    expect(await notices()).toHaveLength(2);
    expect((await manager.getNotification(read.id))?.status).toBe('read');
    // ACB.10-C4: a stable 18/1/1 stage never wakes the downstream, even after a repeated command.
    await Promise.all([host.advance(f.target), f.create().advance(f.target)]);
    expect(await f.drain()).toEqual(done);
    expect(f.downstream).not.toHaveBeenCalled();
    expect(done.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(await findStandaloneBoardRun(f.restart(), f.target.runId.slice('run-board-'.length), root)).toEqual(done);
  });

  it('提醒写入失败不阻塞调度，恢复只补发当前用户仍可处理的问题', async () => {
    const f = await controlled(3, 1, 'issues');
    const host = f.create();
    const write = vi.spyOn(NotificationManager.prototype, 'createNotification').mockRejectedValueOnce(new Error('offline'));
    try {
      await host.advance(f.target);
      f.releaseAll();
      const done = await f.drain();
      expect(rows(done).map(row => row.status)).toEqual(['submitted', 'submitted', 'needs_input']);
      expect(f.errors).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledOnce();
      await notifyStandaloneItemIssues(root, done, 'other-user');
      await notifyStandaloneItemIssues(root, { ...done, stopRequestedAt: new Date().toISOString() }, userId);
      expect(write).toHaveBeenCalledOnce();
      await f.create().recover({ ...f.target, operationId: 'recover-notices' });
      const restored = await new NotificationManager(root).listNotifications({ sessionId: f.target.runId });
      expect(restored).toHaveLength(1);
      expect(restored[0]?.title).toContain('第 3 项待补料');
      expect(f.starts).toHaveLength(3);
    } finally { write.mockRestore(); }
  });

  it.each([[1, 1], [4, 3], [20, 3]])('ACB.9-C2 三个输入上限 %i，峰值 %i，尾批无空执行', async (limit, peak) => {
    const f = await controlled(3, limit);
    const host = f.create();
    await host.advance(f.target);
    await f.start(...Array.from({ length: peak }, (_, i) => i + 1));
    f.releaseAll();
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.peak()).toBe(peak);
    expect(f.starts.sort()).toEqual([1, 2, 3]);
    expect(rows(done).every(row => row.status === 'submitted')).toBe(true);
    expect(done.operations.filter(op => op.kind === 'item-claim')).toHaveLength(3);
    expect(host.store.claimStandaloneItems).toHaveBeenCalledTimes(limit === 1 ? 3 : 1);
  });

  it('ACB.9-C4 两个宿主同版竞争、重复推进与四项同时落账，空认领归还宿主名额', async () => {
    const f = await controlled(8);
    const pool = new StandaloneItemCapacity(8);
    const barrier = Promise.withResolvers<void>();
    const revisions: number[] = [];
    const compete = async (request: ClaimRequest) => {
      revisions.push(request.expectedRunRevision);
      if (revisions.length === 2) barrier.resolve();
      await barrier.promise;
    };
    const hosts = [f.create(pool, compete), f.create(pool, compete)];
    const advance = () => Promise.all(hosts.map(host => host.advance(f.target)));
    await advance();
    await f.start(1, 2, 3, 4);
    // Ensure the losing contender has returned its temporary reservation before inspecting the shared pool.
    await Promise.race(hosts.map(host => host.drain()));
    await Promise.all([advance(), advance()]);
    expect(revisions.slice(0, 2)).toEqual([f.materialized.revision, f.materialized.revision]);
    expect(pool.available).toBe(4);
    await Promise.all([1, 2, 3, 4].map(f.finish));
    await f.start(5, 6, 7, 8);
    f.releaseAll();
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.peak()).toBe(4);
    expect(pool.available).toBe(8);
    expect(f.starts.sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows(done).every(row => row.workerAttempts?.length === 1 && row.status === 'submitted')).toBe(true);
    expect(new Set(rows(done).map(row => row.workerAttempts![0]!.claimOperationId)).size).toBe(8);
  });

  it('ACB.9-C4/C6 竞争方只占一项且失联，落后版本归还预留后按账本补足其余三个空位', async () => {
    const f = await controlled(5);
    const other = f.restart({ standaloneItemHost: f.host });
    const pool = new StandaloneItemCapacity(4);
    let first = true;
    const host = f.create(pool, async request => {
      if (!first) return;
      first = false;
      const { claims } = await other.claimStandaloneItems({ ...request, hostCapacity: 1 });
      await other.recordStandaloneItemIssue(claims[0]!, { status: 'unknown', stopped: false, reason: '失联' });
    });
    await host.advance(f.target);
    await f.start(2, 3, 4);
    expect(f.starts.sort()).toEqual([2, 3, 4]);
    expect(pool.available).toBe(1);
    expect(host.store.claimStandaloneItems).toHaveBeenCalledTimes(2);
    f.releaseAll();
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(pool.available).toBe(4);
    expect(rows(done).map(row => row.status)).toEqual(['unknown', ...Array(4).fill('submitted')]);
    expect(rows(done).every(row => row.workerAttempts?.length === 1)).toBe(true);
  });

  it('ACB.9-C6 失联继续占用盘上和宿主名额，重复推进只补另外三个', async () => {
    const f = await controlled(9, 4, 'lost');
    const pool = new StandaloneItemCapacity(4);
    const host = f.create(pool);
    await host.advance(f.target);
    await f.start(1, 2, 3, 4);
    expect(rows(await f.finish(1))[0]!.status).toBe('unknown');
    await Promise.all([2, 3, 4].map(f.finish));
    await f.start(5, 6, 7);
    await host.advance(f.target);
    expect(pool.available).toBe(0);
    expect(f.active).toEqual(new Set([1, 5, 6, 7]));
    f.releaseAll();
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(f.peak()).toBe(4);
    expect(f.starts).toHaveLength(9);
    expect(pool.available).toBe(3);
    expect(rows(done).map(row => row.status)).toEqual(['unknown', ...Array(8).fill('submitted')]);
    const alerts = await new NotificationManager(root).listNotifications({ sessionId: f.target.runId });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.title).toContain('第 1 项待核对');
    expect(alerts[0]?.message).not.toMatch(/失联|重试/);
  });

  it('ACB.9-C7 四份候选不等待审批，清单损坏后资源通知和命令均不能放行', async () => {
    const f = await controlled(8);
    const pool = new StandaloneItemCapacity(4);
    const host = f.create(pool);
    await host.advance(f.target);
    await f.start(1, 2, 3, 4);
    pool.setLimit(0);
    await Promise.all([1, 2, 3, 4].map(f.finish));
    await host.drain();
    pool.setLimit(1);
    await f.start(5);
    pool.setLimit(0);
    await f.finish(5);
    const done = await f.drain();
    expect(rows(done).slice(0, 5).every(row => row.status === 'submitted')).toBe(true);
    expect(done.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(done.workItems[2]!.status).toBe('pending');
    const file = path.join(f.artifacts, '../ledger.json');
    const bytes = JSON.stringify(done).replaceAll(done.workItems[1]!.batch!.manifestDigest, '0'.repeat(64));
    await writeFile(file, bytes);
    pool.setLimit(4);
    await host.drain();
    expect(f.errors).toHaveBeenCalledOnce();
    await expect(host.advance(f.target)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(bytes);
    expect(f.starts).toHaveLength(5);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});

describe('命令、资源通知与退出边界', () => {
  async function publishOrdinary() {
    const definitionId = `ordinary-${randomUUID()}`;
    await saveAgentCollaboration({
      id: definitionId, name: '图纸', goal: '处理', finalDeliverable: '结果', status: 'draft',
      deliveries: ['one', 'two'].map((id, i) => ({
        id, title: id, artifactName: id, agentId: 'dispatcher', externalInputs: i ? [] : ['图纸'],
        dependsOn: i ? ['one'] : [], requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
        criteria: [{ id: 'check', check: 'human' as const, description: '人工检查' }],
      })),
    }, root);
    await publishAgentCollaboration(definitionId, root, new Set(['dispatcher']));
    return definitionId;
  }

  it('普通单次发起不登记，显式推进仍返回原先的执行结果', async () => {
    const f = await fixture(1);
    const definitionId = await publishOrdinary();
    const resolveIdentity = vi.fn(async (item: StandaloneWorkItemState) => {
      await installAgent(item.workerAttempts!.at(-1)!.expectedSessionId, 'text');
      return f.ports.resolveIdentity!(item);
    });
    const host = service(f, {
      capabilities: undefined, ports: { resolveIdentity, worker: originOSStandaloneWorker },
    });
    const claim = vi.spyOn(host.store, 'claimStandaloneItems');
    const { ledger } = await host.launch({ definitionId, requestId: randomUUID(), version: 1, message: '处理' }, agents);
    await host.drain();
    expect(resolveIdentity).not.toHaveBeenCalled();
    const after = await host.advance({ definitionId, runId: ledger.runId });
    expect(after.workItems[0]!.status).toBe('waiting_hitl');
    expect(resolveIdentity).toHaveBeenCalledOnce();
    expect(claim).not.toHaveBeenCalled();
  });

  it('ACB.9-C5 只读和不支持的命令不启动，发起写账后即返回，重放合并到同一个分发', async () => {
    const f = await fixture(3);
    const request = { definitionId: 'flow', requestId: randomUUID(), version: 1, message: '处理图纸' };
    const { ledger } = await launchStandaloneBoardRun(f.store, request, root, agents, capabilities);
    const target = { definitionId: request.definitionId, runId: ledger.runId };
    const file = path.join(getAgentCollaborationRunDirectory(target.definitionId, target.runId, root), 'ledger.json');
    const bytes = await readFile(file);
    const unsupported = service(f, { capabilities: undefined });
    const forged = { ...request, ...capabilities, capabilities };
    await expect(unsupported.launch(forged, agents)).rejects.toThrow('不支持');
    await expect(unsupported.advance(target)).rejects.toThrow('不支持');
    const pool = new StandaloneItemCapacity(0);
    const blocked = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const onError = vi.fn();
    const ordinary = vi.fn(async () => { throw new Error('不应启动普通 Worker'); });
    const resolveIdentity = vi.fn(async (item: StandaloneWorkItemState) => {
      started.resolve();
      await blocked.promise;
      await installAgent(item.workerAttempts!.at(-1)!.expectedSessionId);
      return f.ports.resolveIdentity!(item);
    });
    const host = service(f, { capacity: pool, ports: { resolveIdentity, worker: { execute: ordinary } }, onError });
    const claim = vi.spyOn(host.store, 'claimStandaloneItems');
    for (let i = 0; i < 3; i++) expect(await findStandaloneBoardRun(host.store, request.requestId, root)).toEqual(ledger);
    expect(await readFile(file)).toEqual(bytes);
    expect(resolveIdentity).not.toHaveBeenCalled();

    const fresh = { ...request, requestId: randomUUID() };
    const accepted = await host.launch(fresh, agents);
    expect(accepted).toMatchObject({ replayed: false, ledger: { status: 'prepared' } });
    await started.promise;
    const replay = await host.launch(fresh, agents);
    expect(replay.replayed).toBe(true);
    expect(replay.ledger.runId).toBe(accepted.ledger.runId);
    blocked.resolve();
    await host.drain();
    const materialized = await findStandaloneBoardRun(host.store, fresh.requestId, root);
    expect(rows(materialized!)).toHaveLength(3);
    expect(materialized!.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(onError).not.toHaveBeenCalled();
    expect(ordinary).not.toHaveBeenCalled();
    expect(resolveIdentity).toHaveBeenCalledOnce();
    expect(claim).not.toHaveBeenCalled();
    expect(await readFile(file)).toEqual(bytes);
    host.close();
    pool.setLimit(4);
    await host.drain();
    expect(claim).not.toHaveBeenCalled();
  });

  it('容量 2→4 的通知在认领返回前到达，保留唤醒，满载时不再检查', async () => {
    const f = await controlled(6);
    const pool = new StandaloneItemCapacity(2);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const host = f.create(pool, async () => {
      entered.resolve();
      await resume.promise;
    });
    await host.advance(f.target);
    await entered.promise;
    expect(pool.available).toBe(0);
    pool.setLimit(4);
    resume.resolve();
    await f.start(1, 2, 3, 4);
    expect(host.store.claimStandaloneItems).toHaveBeenCalledTimes(2);
    expect(pool.available).toBe(0);
    expect(f.peak()).toBe(4);
    const inspect = vi.spyOn(host.store, 'inspectStandaloneRunForExecution');
    pool.setLimit(4);
    pool.setLimit(4);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(inspect).not.toHaveBeenCalled();
    f.releaseAll();
    const done = await f.drain();
    expect(f.errors).not.toHaveBeenCalled();
    expect(rows(done).every(row => row.status === 'submitted')).toBe(true);
    expect(pool.available).toBe(4);
    const reads = inspect.mock.calls.length;
    pool.setLimit(8);
    await host.drain();
    expect(inspect).toHaveBeenCalledTimes(reads);
  });

  it('容量不足时只等通知，退出与扩容同时发生不会少补或超配', async () => {
    const f = await controlled(6);
    const pool = new StandaloneItemCapacity(2);
    const host = f.create(pool);
    await host.advance(f.target);
    await f.start(1, 2);
    expect(f.starts).toHaveLength(2);
    const real = host.store.submitStandaloneItemResult.bind(host.store);
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockImplementationOnce(async (claim, result) => {
      const committed = await real(claim, result);
      pool.setLimit(4);
      return committed;
    });
    await f.finish(2);
    await f.start(3, 4, 5);
    expect(f.active).toEqual(new Set([1, 3, 4, 5]));
    expect(pool.available).toBe(0);
    f.releaseAll();
    await f.drain();
    expect(f.peak()).toBe(4);
    expect(f.errors).not.toHaveBeenCalled();
    expect(pool.available).toBe(4);
  });

  it('两个宿主共用配额，关停与资源通知交错时不再认领，已启动项仍可独立写回', async () => {
    const f = await controlled(6);
    const pool = new StandaloneItemCapacity(2);
    const first = f.create(pool);
    const second = f.create(pool);
    await Promise.all([first.advance(f.target), second.advance(f.target)]);
    await f.start(1, 2);
    expect(pool.available).toBe(0);
    expect(f.starts).toHaveLength(2);
    pool.setLimit(4);
    first.close();
    second.close();
    await expect(first.advance(f.target)).rejects.toThrow('已关闭');
    await expect(second.launch({
      definitionId: 'flow', version: 1, requestId: randomUUID(), message: '不能登记',
    }, agents)).rejects.toThrow('已关闭');
    f.releaseAll();
    const done = await f.drain();
    pool.setLimit(6);
    await f.drain();
    expect(f.starts).toHaveLength(2);
    expect(rows(done).map(row => row.status)).toEqual(['submitted', 'submitted', ...Array(4).fill('pending')]);
    expect(pool.available).toBe(6);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('停机与已在途认领交错，未决行不派发、不重放、不释放', async () => {
    const f = await controlled(3);
    const pool = new StandaloneItemCapacity(2);
    const host = f.create(pool);
    const real = host.store.claimStandaloneItems.bind(host.store);
    const obtained = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(host.store, 'claimStandaloneItems').mockImplementationOnce(async request => {
      const result = await real(request);
      obtained.resolve();
      await resume.promise;
      return result;
    });
    await host.advance(f.target);
    await obtained.promise;
    host.close();
    resume.resolve();
    const after = await f.drain();
    expect(rows(after).map(row => row.status)).toEqual(['running', 'running', 'pending']);
    expect(pool.available).toBe(0);
    expect(f.starts).toEqual([]);
    const reopened = f.create(pool);
    await reopened.advance(f.target);
    await reopened.drain();
    expect(reopened.store.claimStandaloneItems).not.toHaveBeenCalled();
    pool.setLimit(3);
    await f.start(3);
    await f.finish(3);
    expect(rows(await f.drain()).map(row => row.status)).toEqual(['running', 'running', 'submitted']);
    expect(f.starts).toEqual([3]);
    expect(pool.available).toBe(1);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it.each(['once', 'dispatch'])('%s 在认领入口等待时关停，恢复后不写账、不派发', async mode => {
    const f = await fixture(1);
    const definitionId = mode === 'once' ? await publishOrdinary() : 'flow';
    const onError = vi.fn();
    const resolveIdentity = vi.fn(f.ports.resolveIdentity!);
    const host = service(f, { onError, ports: { resolveIdentity, worker: originOSStandaloneWorker } });
    const claim = host.store.claimStandaloneWorkItem.bind(host.store);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(host.store, 'claimStandaloneWorkItem').mockImplementationOnce(async request => {
      entered.resolve();
      await resume.promise;
      return claim(request);
    });
    const { ledger } = await host.launch({ definitionId, requestId: randomUUID(), version: 1, message: '处理' }, agents);
    const advancing = mode === 'once' ? host.advance({ definitionId, runId: ledger.runId }) : undefined;
    await entered.promise;
    host.close();
    resume.resolve();
    await advancing;
    await host.drain();
    expect(await host.store.inspectStandaloneRun(definitionId, ledger.runId)).toEqual(ledger);
    expect(resolveIdentity).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(['identity', 'launch', 'prompt', 'running'])('单次执行在 %s 关停，未启动的保留认领，已启动的正常写回', async phase => {
    const f = await fixture(1);
    const definitionId = await publishOrdinary();
    const started = Promise.withResolvers<void>();
    const execute = vi.fn((request: StandaloneWorkerRequest) => {
      if (phase === 'launch') host.close();
      return originOSStandaloneWorker.execute(request);
    });
    const { launcherRegistry } = await import('../../../../lib/features/services/launcher');
    const launch = vi.spyOn(launcherRegistry, 'launch');
    let worker: Awaited<ReturnType<typeof installAgent>>;
    const host: StandaloneBoardHost = service(f, { ports: {
      worker: { execute },
      resolveIdentity: async item => {
        worker = await installAgent(item.workerAttempts!.at(-1)!.expectedSessionId, 'text');
        if (phase === 'identity') host.close();
        if (phase === 'prompt') {
          const state = worker.session.getSessionState;
          vi.spyOn(worker.session, 'getSessionState').mockImplementationOnce(async () => {
            host.close();
            return state();
          });
        }
        if (phase === 'running') worker.session.prompt.mockImplementationOnce(async prompt => {
          host.close();
          started.resolve();
          await worker.pi.prompt(prompt);
        });
        return f.ports.resolveIdentity!(item);
      },
    } });
    const { ledger } = await host.launch({ definitionId, requestId: randomUUID(), version: 1, message: '处理' }, agents);
    const submit = vi.spyOn(host.store, 'submitStandaloneDelivery');
    const advancing = host.advance({ definitionId, runId: ledger.runId });
    if (phase === 'running') {
      await started.promise;
      await host.drain();
      expect(submit).toHaveBeenCalledOnce();
    }
    const after = await advancing;
    const launched = phase === 'prompt' || phase === 'running';
    expect(execute).toHaveBeenCalledTimes(phase === 'identity' ? 0 : 1);
    expect(launch).toHaveBeenCalledTimes(launched ? 1 : 0);
    expect(worker!.session.prompt).toHaveBeenCalledTimes(phase === 'running' ? 1 : 0);
    expect(after.operations.map(op => op.kind)).toEqual(!launched ? ['claim']
      : phase === 'prompt' ? ['claim', 'confirm'] : ['claim', 'confirm', 'submit']);
    expect(after.workItems[0]!.status).toBe(phase === 'running' ? 'waiting_hitl' : 'running');
    expect(JSON.stringify(after)).not.toMatch(/shutdown/i);
  });

  it.each(['prepare', 'prepared', 'running'])('分发工具在 %s 关停，只有已调用的工具能提交清单', async phase => {
    const f = await fixture(2);
    const onError = vi.fn();
    let worker: Awaited<ReturnType<typeof installAgent>>;
    const host = service(f, { onError, ports: {
      worker: originOSStandaloneWorker,
      resolveIdentity: async item => {
        worker = await installAgent(item.workerAttempts!.at(-1)!.expectedSessionId);
        const execute = worker.execute.getMockImplementation()!;
        worker.execute.mockImplementationOnce(async (call, params) => {
          host.close();
          return execute(call, params);
        });
        return f.ports.resolveIdentity!(item);
      },
    } });
    const list = f.listInputs.getMockImplementation()!;
    if (phase === 'prepare') f.listInputs.mockImplementationOnce(async () => {
      host.close();
      return list();
    });
    if (phase === 'prepared') {
      // Close in Pi's await gap after the grant and parameters are ready but before tool.execute.
      const server = await import('../../../../lib/features/agent/server');
      const capture = server.captureAgentToolReceipt;
      vi.spyOn(server, 'captureAgentToolReceipt').mockImplementationOnce((agent, options) => capture(agent, {
        ...options,
        async prepare(call, signal) {
          const invocation = await options.prepare(call, signal);
          host.close();
          return invocation;
        },
      }));
    }
    const { ledger } = await host.launch({ definitionId: 'flow', requestId: randomUUID(), version: 1, message: '处理' }, agents);
    await host.drain();
    const after = await host.store.inspectStandaloneRun('flow', ledger.runId);
    expect(worker!.execute).toHaveBeenCalledTimes(phase === 'running' ? 1 : 0);
    expect(worker!.session.getTools()).toEqual(worker!.tools);
    expect(after.operations.map(op => op.kind)).toEqual(phase !== 'running' ? ['claim', 'confirm']
      : ['claim', 'confirm', 'submit', 'materialize']);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(['entry', 'publish'])('在子项认领 %s 时关停，未写账的临时预留全部归还', async phase => {
    const f = await controlled(3);
    const pool = new StandaloneItemCapacity(2);
    const host = f.create(pool, async () => { if (phase === 'entry') host.close(); });
    if (phase === 'publish') {
      const write = fs.writeFile;
      vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
        await write(file, data, options);
        if (String(file).startsWith(path.join(f.artifacts, '../ledger.json.'))) host.close();
      });
    }
    await host.advance(f.target);
    f.releaseAll();
    expect(await f.drain()).toEqual(f.materialized);
    expect(f.starts).toEqual([]);
    expect((await fs.readdir(path.dirname(f.artifacts))).filter(file => file.endsWith('.tmp'))).toEqual([]);
    expect(pool.available).toBe(2);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('两项身份解析中关停，保留原始认领和名额，不启动 Agent 或工具', async () => {
    const f = await controlled(3);
    const pool = new StandaloneItemCapacity(2);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const resolve = f.ports.resolveIdentity!;
    const identity = vi.spyOn(f.ports, 'resolveIdentity').mockImplementation(async item => {
      if (identity.mock.calls.length === 2) entered.resolve();
      await resume.promise;
      return resolve(item);
    });
    const { launcherRegistry } = await import('../../../../lib/features/services/launcher');
    const launch = vi.spyOn(launcherRegistry, 'launch');
    const host = f.create(pool);
    await host.advance(f.target);
    await entered.promise;
    const claimed = await f.store.inspectStandaloneRun(f.target.definitionId, f.target.runId);
    host.close();
    resume.resolve();
    f.releaseAll();
    expect(await f.drain()).toEqual(claimed);
    expect(launch).not.toHaveBeenCalled();
    expect(f.starts).toEqual([]);
    expect(rows(claimed).map(row => row.status)).toEqual(['running', 'running', 'pending']);
    expect(pool.available).toBe(0);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('子项工具授权中关停，保留已确认的占位，只允许已在执行的兄弟项写回', async () => {
    const f = await controlled(3);
    const pool = new StandaloneItemCapacity(2);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const authorize = f.authorize.getMockImplementation()!;
    f.authorize.mockImplementation(async scope => {
      if (scope.itemId === rows(f.materialized)[0]!.itemId) {
        entered.resolve();
        await resume.promise;
      }
      return authorize(scope);
    });
    const host = f.create(pool);
    await host.advance(f.target);
    await Promise.all([entered.promise, f.start(2)]);
    host.close();
    resume.resolve();
    f.releaseAll();
    const after = await f.drain();
    expect(f.starts).toEqual([2]);
    expect(rows(after).map(row => row.status)).toEqual(['running', 'submitted', 'pending']);
    const attempt = rows(after)[0]!.workerAttempts![0]!;
    expect(attempt.confirmedAt).toBeTruthy();
    expect(attempt.issue).toBeUndefined();
    expect(pool.available).toBe(1);
    expect(f.errors).not.toHaveBeenCalled();
  });

  it('首项写回无法核实时停止自动补位，保留其配额，兄弟项仍写回', async () => {
    const f = await controlled(4);
    const pool = new StandaloneItemCapacity(2);
    const host = f.create(pool);
    const fault = new Error('写回失败');
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockRejectedValueOnce(fault);
    await host.advance(f.target);
    await f.start(1, 2);
    await expect(f.finish(1)).rejects.toBe(fault);
    await f.finish(2);
    const done = await f.drain();
    expect(f.errors).toHaveBeenCalledWith(f.target, fault);
    expect(pool.available).toBe(1);
    expect(rows(done).map(row => row.status)).toEqual(['running', 'submitted', 'pending', 'pending']);
    expect(f.starts).toHaveLength(2);
  });

  it('未取得认领权时归还全部临时名额，资源通知不重试失败的登记', async () => {
    const f = await controlled(4);
    const pool = new StandaloneItemCapacity(2);
    const fault = new Error('授权已撤销');
    const host = f.create(pool, async () => { throw fault; });
    await host.advance(f.target);
    await host.drain();
    expect(f.errors).toHaveBeenCalledWith(f.target, fault);
    expect(pool.available).toBe(2);
    const inspect = vi.spyOn(host.store, 'inspectStandaloneRunForExecution');
    pool.setLimit(4);
    expect(await f.drain()).toEqual(f.materialized);
    expect(inspect).not.toHaveBeenCalled();
    expect(host.store.claimStandaloneItems).toHaveBeenCalledOnce();
    expect(f.starts).toEqual([]);
  });
});
