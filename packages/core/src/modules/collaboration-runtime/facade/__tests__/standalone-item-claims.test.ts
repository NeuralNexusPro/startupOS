// @vitest-environment node
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileCollaborationMutationLock, type CollaborationMutationLockPort } from '../contract-execution';
import { standaloneItemSessionId } from '../standalone-item-receipt';
import { executeStandaloneBatchItem } from '../standalone-run-executor';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { toolName } from './standalone-batch-fixture';
import { fixture, root, userId } from './standalone-item-fixture';

const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const failed = { status: 'failed', reason: '启动失败', stopped: true } as const;
const waiting = { status: 'needs_input', reason: '缺少尺寸', stopped: true } as const;
const lost = { status: 'unknown', reason: '停止待确认', stopped: false } as const;

function request(ledger: StandaloneRunLedger, hostCapacity?: number) {
  const parent = ledger.workItems[1]!;
  return {
    definitionId: ledger.scope.definitionId, runId: ledger.runId, workItemId: parent.id,
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: parent.revision, hostCapacity,
  };
}

async function setup(count = 20, limit = 4) {
  const f = await fixture(count, limit);
  const restart = (deps: Parameters<typeof f.restart>[0] = {}) =>
    f.restart({ hostId: 'scheduler', standaloneItemHost: f.host, ...deps });
  const store = restart();
  const input = request(f.materialized);
  const inspect = () => store.inspectStandaloneRun(input.definitionId, input.runId);
  const file = path.join(f.artifacts, '../ledger.json');
  const disk = () => readFile(file, 'utf8');
  return { ...f, store, restart, input, inspect, file, disk };
}

function beforeLock(wait: () => Promise<void>): CollaborationMutationLockPort {
  const lock = new FileCollaborationMutationLock(root);
  return {
    async withLock(key, operation) {
      await wait();
      return lock.withLock(key, operation);
    },
  };
}

// All stores finish checking the exact same version before any of them may commit.
function barrier(count: number) {
  const release = Promise.withResolvers<void>();
  return () => beforeLock(async () => {
    if (--count === 0) release.resolve();
    await release.promise;
  });
}

describe('ACB.9-C2 只按真实余量认领', () => {
  it.each([[1, 1], [4, 3], [20, 3], [Number.MAX_SAFE_INTEGER, 3]])(
    '三个输入，上限 %s，认领峰值 %s，最后不创建空尝试', async (limit, peak) => {
      const f = await setup(3, limit);
      let ledger = f.materialized;
      const ordered: string[] = [];
      do {
        const result = await f.store.claimStandaloneItems(request(ledger));
        if (!result.claims.length) break;
        expect(result.claims).toHaveLength(peak);
        for (const claim of result.claims) {
          ordered.push(claim.itemId);
          ledger = await f.store.recordStandaloneItemIssue(claim, failed);
        }
      } while (ordered.length <= 3);
      expect(ordered).toEqual(rows(f.materialized).map(row => row.itemId));
      expect(rows(await f.inspect()).map(row => row.status)).toEqual(['failed', 'failed', 'failed']);
      expect(ledger.operations.filter(op => op.kind === 'item-claim')).toHaveLength(3);
      expect(ledger.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    },
  );

  it('宿主预留、节点余量和排队数三者取小，拒绝非法容量和未获授权的宿主', async () => {
    const f = await setup(5);
    const original = await f.disk();
    for (const hostCapacity of [-1, 0.5, Infinity, NaN]) {
      await expect(f.store.claimStandaloneItems({ ...f.input, hostCapacity })).rejects.toThrow();
    }
    await expect(f.restart({ standaloneItemHost: undefined, standaloneItemAccess: f.host })
      .claimStandaloneItems(f.input)).rejects.toThrow('授权');
    expect((await f.store.claimStandaloneItems({ ...f.input, hostCapacity: 0 })).claims).toEqual([]);
    expect(await f.disk()).toBe(original);
    const first = await f.store.claimStandaloneItems({ ...f.input, hostCapacity: 1 });
    expect(first.claims).toHaveLength(1);
    const next = await f.restart().claimStandaloneItems(request(first.ledger, 10));
    expect(next.claims).toHaveLength(3);
    expect((await f.store.claimStandaloneItems(request(next.ledger))).claims).toEqual([]);
    await Promise.all(next.claims.map(claim => f.store.recordStandaloneItemIssue(claim, waiting)));
    const last = await f.store.claimStandaloneItems(request(await f.inspect()));
    expect(last.claims.map(c => c.itemId)).toEqual([rows(f.materialized)[4]!.itemId]);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});

describe('Windows 并发读取运行账本', () => {
  const blocked = (code: string) => Object.assign(new Error(code), { code });
  function platform(value: NodeJS.Platform) {
    vi.stubGlobal('process', Object.create(process, { platform: { value } }));
    return vi.spyOn(fs, 'rename');
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('共享冲突只重试同一份临时文件，整组只认领一次', async () => {
    const f = await setup(5);
    const rename = platform('win32')
      .mockRejectedValueOnce(blocked('EPERM'))
      .mockRejectedValueOnce(blocked('EBUSY'))
      .mockRejectedValueOnce(blocked('EACCES'));
    const { claims, ledger } = await f.store.claimStandaloneItems(f.input);
    expect(rename).toHaveBeenCalledTimes(4);
    expect(new Set(rename.mock.calls.map(([from]) => from)).size).toBe(1);
    expect(claims).toHaveLength(4);
    expect(ledger.revision).toBe(f.input.expectedRunRevision + claims.length);
    expect(await f.inspect()).toEqual(ledger);
  });

  it('等待重试时租约失效，拒绝写入会话确认', async () => {
    const f = await setup(1);
    let now = new Date();
    const store = f.restart({ clock: () => now });
    const { claims, ports, ledger } = await store.claimStandaloneItems(f.input);
    const before = await f.disk();
    const rename = platform('win32').mockImplementationOnce(async () => {
      now = new Date(rows(ledger)[0]!.workerAttempts![0]!.leaseExpiresAt);
      throw blocked('EPERM');
    });
    const claim = claims[0]!;
    await expect(ports.confirmSession(claim, standaloneItemSessionId(claim))).rejects.toThrow('失去当前执行权');
    expect(rename).toHaveBeenCalledOnce();
    expect(await f.disk()).toBe(before);
  });

  it.each([
    ['win32', 'EPERM', 6], ['win32', 'ENOSPC', 1], ['linux', 'EPERM', 1],
  ] as const)('%s 遇到 %s 时保留旧账本并清理临时文件', async (os, code, attempts) => {
    const f = await setup(1);
    const before = await f.disk();
    const error = blocked(code);
    const rename = platform(os).mockRejectedValue(error);
    await expect(f.store.claimStandaloneItems(f.input)).rejects.toBe(error);
    expect(rename).toHaveBeenCalledTimes(attempts);
    expect(await f.disk()).toBe(before);
    await expect(fs.stat(rename.mock.calls[0]![0])).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('ACB.9-C4 竞争、真实工具回执与同版合并', () => {
  it('整组替换失败时不留下部分认领，重放拒绝先超额后释放的历史', async () => {
    const f = await setup();
    const original = await f.disk();
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('替换失败'));
    try {
      await expect(f.store.claimStandaloneItems(f.input)).rejects.toThrow('替换失败');
      expect(rename).toHaveBeenCalledOnce();
    } finally { rename.mockRestore(); }
    expect(await f.disk()).toBe(original);
    const initial = await f.store.claimStandaloneItems(f.input);
    expect(initial.claims).toHaveLength(4);
    const settled = await f.store.recordStandaloneItemIssue(initial.claims[1]!, failed);
    const fifth = await f.store.claimStandaloneItems(request(settled));
    expect(fifth.claims.map(c => c.itemId)).toEqual([rows(settled)[4]!.itemId]);
    const operations = [...fifth.ledger.operations.slice(0, -2), ...fifth.ledger.operations.slice(-2).reverse()];
    await writeFile(f.file, JSON.stringify({ ...fifth.ledger, operations }));
    await expect(f.inspect()).rejects.toThrow('子项');
  });

  it('两个进程竞争 20 项的四个名额，慢持有者独占写入，超时方重放不获派发权', async () => {
    const f = await setup();
    const start = (hold: boolean) => {
      const child = fork(path.join(__dirname, 'standalone-item-claim-process.ts'), {
        execArgv: ['--import', 'tsx'], cwd: path.resolve(__dirname, '../../../../..'),
      });
      const send = async (message: object | string): Promise<unknown> => {
        const reply = once(child, 'message', { signal: AbortSignal.timeout(8000) });
        child.send(message);
        return (await reply)[0];
      };
      return { child, begin: () => send({ root, input: f.input, hold }), release: () => send('release') };
    };
    const a = start(true);
    const b = start(false);
    try {
      expect(await a.begin()).toBe('locked');
      expect(await b.begin()).toEqual({ error: expect.stringContaining('Timed out') });
      expect(await f.inspect()).toEqual(f.materialized);
      const ids = rows(f.materialized).slice(0, 4).map(row => row.itemId);
      expect(await a.release()).toEqual({
        pid: a.child.pid, claims: ids.map(itemId => expect.objectContaining({ itemId })), revision: 8,
      });
      const replay = start(false);
      try {
        expect(await replay.begin()).toEqual({ pid: replay.child.pid, claims: [], revision: 8 });
      } finally { replay.child.kill(); }
      const ledger = await f.inspect();
      expect(rows(ledger).filter(row => row.status === 'running')).toHaveLength(4);
      expect(rows(ledger).slice(0, 4).map(row => row.workerAttempts![0]!.ownerId))
        .toEqual(ids.map(() => `process-${a.child.pid}`));
      expect(ledger.operations.slice(4).map(op => op.itemId)).toEqual(ids);
    } finally {
      a.child.kill();
      b.child.kill();
    }
  });

  it('同版四份结果和两个重复提交只写四次，重启重放不再派发，ACB.9-C7 第五项可领且清单损坏不放行', async () => {
    const f = await setup();
    const gate = barrier(2);
    const contenders = await Promise.all([gate(), gate()].map(mutationLock =>
      f.restart({ mutationLock }).claimStandaloneItems(f.input)));
    const winner = contenders.find(result => result.claims.length)!;
    const replay = contenders.find(result => !result.claims.length)!;
    const { claims, ports, ledger } = winner;
    expect(claims).toHaveLength(4);
    expect(replay.ledger).toEqual(ledger);
    expect(await replay.ports.currentClaim(claims[0]!)).toBeNull();
    await expect(replay.ports.confirmSession(claims[0]!, standaloneItemSessionId(claims[0]!))).rejects.toThrow();
    expect(ledger.revision).toBe(f.materialized.revision + 4);
    expect(new Set(claims.map(c => c.attemptId)).size).toBe(4);
    expect(new Set(claims.map(c => c.claimOperationId)).size).toBe(4);
    expect(new Set(claims.map(standaloneItemSessionId)).size).toBe(4);
    const workers = [];
    for (const claim of claims) workers.push(await f.worker(claim));
    const results = await Promise.all(claims.map(claim =>
      executeStandaloneBatchItem(f.store, claim, { ...ports, resolveIdentity: f.ports.resolveIdentity }, root)));
    const confirmed = await f.inspect();
    expect(confirmed.revision).toBe(ledger.revision + 4);
    await expect(f.store.submitStandaloneItemResult(claims[0]!, structuredClone(results[0]!))).rejects.toThrow('可信');
    const ready = barrier(6);
    await Promise.all([0, 1, 2, 3, 1, 3].map(i => f.restart({ mutationLock: ready() })
      .submitStandaloneItemResult(claims[i]!, results[i]!)));
    const committed = await f.inspect();
    expect(committed.revision).toBe(confirmed.revision + 4);
    expect(committed.operations.slice(-4).every(op => op.kind === 'item-submit')).toBe(true);
    expect(committed.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(committed.operations.some(op => op.kind === 'decision')).toBe(false);
    for (const [i, worker] of workers.entries()) {
      expect(worker.execute).toHaveBeenCalledOnce();
      expect(rows(committed)[i]!.workerAttempts![0]!.submission?.receipt).toEqual(results[i]!.receipt);
      expect(await ports.currentClaim(worker.claim)).toBeNull();
    }
    const first = claims[0]!;
    const original = await f.disk();
    await f.restart().submitStandaloneItemResult(first, structuredClone(results[0]!));
    await expect(f.store.submitStandaloneItemResult(first, { ...results[0]!, evidenceText: '替换' })).rejects.toThrow('冲突');
    await expect(f.store.recordStandaloneItemIssue(first, failed)).rejects.toThrow();
    expect((await f.restart().claimStandaloneItems(f.input)).claims).toEqual([]);
    expect(await f.disk()).toBe(original);

    const fifth = await f.store.claimStandaloneItems(request(committed, 1));
    expect(fifth.claims.map(c => c.itemId)).toEqual([rows(committed)[4]!.itemId]);
    const damaged = JSON.parse(await f.disk());
    damaged.workItems[1].batch.manifestDigest = '0'.repeat(64);
    const bytes = JSON.stringify(damaged);
    const corrupt = f.restart({ mutationLock: beforeLock(() => writeFile(f.file, bytes)) });
    await expect(corrupt.claimStandaloneItems(request(fifth.ledger))).rejects.toThrow('清单');
    await expect(fifth.ports.currentClaim(fifth.claims[0]!)).rejects.toThrow();
    await expect(f.store.claimStandaloneWorkItem({
      ...request(fifth.ledger), workItemId: fifth.ledger.workItems[2]!.id,
      expectedWorkItemRevision: 0, operationId: 'report', payloadHash: 'report',
    })).rejects.toThrow();
    expect(await f.disk()).toBe(bytes);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});

describe('ACB.9-C6 执行权与异常隔离', () => {
  it('失联即使过期也留位，启动前失败、待补料和已生成只释放三个名额', async () => {
    const f = await setup();
    const { claims, ports } = await f.store.claimStandaloneItems(f.input);
    const [disconnected, startup, missing, completed] = claims;
    const sessionId = standaloneItemSessionId(disconnected!);
    expect(await ports.currentClaim(disconnected!)).toEqual(disconnected);
    await expect(ports.confirmSession(disconnected!, 'wrong')).rejects.toThrow();
    await Promise.all([ports.confirmSession(disconnected!, sessionId), ports.confirmSession(disconnected!, sessionId)]);
    expect(await ports.currentClaim(disconnected!)).toEqual({ ...disconnected, sessionId });
    const model = await f.worker(completed!);
    const captured = await executeStandaloneBatchItem(f.store, completed!,
      { ...ports, resolveIdentity: f.ports.resolveIdentity }, root);
    expect(model.execute).toHaveBeenCalledOnce();
    const gate = barrier(5);
    const next = () => f.restart({ mutationLock: gate() });
    await Promise.all([
      next().recordStandaloneItemIssue(disconnected!, lost),
      next().recordStandaloneItemIssue(startup!, failed),
      next().recordStandaloneItemIssue(missing!, waiting),
      next().recordStandaloneItemIssue(missing!, waiting),
      next().submitStandaloneItemResult(completed!, captured),
    ]);
    const settled = await f.inspect();
    expect(rows(settled).slice(0, 4).map(row => row.status)).toEqual(['unknown', 'failed', 'needs_input', 'submitted']);
    expect(rows(settled)[1]!.workerAttempts![0]!.confirmedAt).toBeUndefined();
    expect(rows(settled)[2]!.workerAttempts![0]!.issue).toMatchObject(waiting);
    expect(settled.operations.filter(op => op.kind === 'item-issue')).toHaveLength(3);
    expect(settled.operations.filter(op => op.kind === 'item-confirm')).toHaveLength(2);
    expect(await ports.currentClaim(disconnected!)).toBeNull();
    await expect(ports.confirmSession(startup!, standaloneItemSessionId(startup!))).rejects.toThrow();
    await expect(f.store.recordStandaloneItemIssue(disconnected!, failed)).rejects.toThrow('冲突');
    await expect(f.store.recordStandaloneItemIssue(missing!, { ...waiting, reason: '改写' })).rejects.toThrow('冲突');
    expect(await f.restart().recordStandaloneItemIssue(missing!, waiting)).toEqual(settled);
    const afterExpiry = f.restart({ clock: () => new Date(Date.now() + 3_600_000) });
    const replacement = await afterExpiry.claimStandaloneItems(request(settled));
    expect(replacement.claims.map(c => c.itemId)).toEqual(rows(settled).slice(4, 7).map(row => row.itemId));
    expect(rows(replacement.ledger).slice(0, 4)).toEqual(rows(settled).slice(0, 4));
    expect((await afterExpiry.claimStandaloneItems(request(replacement.ledger))).claims).toEqual([]);
  });

  it('长任务无执行时限，租约截止后拒绝确认、成功和失败，未核对的四个尝试均不重发', async () => {
    const f = await setup();
    let now = new Date();
    const store = f.restart({ clock: () => now, claimTtlMs: 7_200_000 });
    const { claims, ports, ledger } = await store.claimStandaloneItems(f.input);
    const first = claims[0]!;
    const other = claims[1]!;
    now = new Date(now.getTime() + 3_600_000);
    expect(await ports.currentClaim(first)).toEqual(first);
    await f.worker(first);
    const result = await executeStandaloneBatchItem(store, first, { ...ports, resolveIdentity: f.ports.resolveIdentity }, root);
    const before = await f.inspect();
    await expect(f.restart({ hostId: 'wrong' }).recordStandaloneItemIssue(first, failed)).rejects.toThrow();
    await expect(store.recordStandaloneItemIssue({ ...first, itemRevision: 2 }, failed)).rejects.toThrow();
    await expect(store.recordStandaloneItemIssue({ ...first, attemptId: other.attemptId }, failed)).rejects.toThrow();
    now = new Date(rows(ledger)[0]!.workerAttempts![0]!.leaseExpiresAt);
    expect(await ports.currentClaim(first)).toBeNull();
    expect(await ports.currentClaim(other)).toBeNull();
    await expect(ports.confirmSession(other, standaloneItemSessionId(other))).rejects.toThrow();
    await expect(store.submitStandaloneItemResult(first, result)).rejects.toThrow();
    await expect(store.recordStandaloneItemIssue(first, failed)).rejects.toThrow();
    expect((await store.claimStandaloneItems(request(before))).claims).toEqual([]);
    expect(await f.inspect()).toEqual(before);
  });

  it('异常记录重启核对状态、是否退出、操作摘要、版本和时间，损坏后禁止补位', async () => {
    const f = await setup();
    const { claims } = await f.store.claimStandaloneItems(request(f.materialized, 1));
    const ledger = await f.store.recordStandaloneItemIssue(claims[0]!, lost);
    const row = rows(ledger)[0]!;
    const entry = row.workerAttempts![0]!;
    const patches = [
      { status: 'pending' }, { revision: 1 }, { status: 'failed' },
      ...[{ stopped: true }, { reason: '改写' }, { recordedAt: entry.leaseExpiresAt }].map(patch => ({
        workerAttempts: [{ ...entry, issue: { ...entry.issue, ...patch } }],
      })),
    ];
    for (const patch of patches) {
      const edited = JSON.parse(JSON.stringify(ledger));
      Object.assign(edited.workItems[1].batch.items[0], patch);
      const bytes = JSON.stringify(edited);
      await writeFile(f.file, bytes);
      await expect(f.restart().claimStandaloneItems(request(ledger))).rejects.toThrow();
      expect(await f.disk()).toBe(bytes);
    }
  });
});

describe('ACB.9-C7 锁内重读与完整性', () => {
  it('原始根授权失效时不扫描目录、不分派、不写账', async () => {
    const f = await setup();
    let revoked = false;
    const store = f.restart({
      mutationLock: beforeLock(async () => { revoked = true; }),
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => ({
          scope, batchId: 'drawings', input: { kind: 'directory', ref: revoked ? 'changed' : 'grant-1' },
          listInputs: f.listInputs,
        }),
      },
    });
    await expect(store.claimStandaloneItems(f.input)).rejects.toThrow('原始授权');
    expect(await f.inspect()).toEqual(f.materialized);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('认领后撤权阻止启动，改用其他工具或未证实退出不能释放容量', async () => {
    const f = await setup();
    let revoked = false;
    const store = f.restart({
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => revoked ? null : {
          scope, batchId: 'drawings', input: { kind: 'directory', ref: 'grant-1' }, listInputs: f.listInputs,
        },
      },
    });
    const { claims, ports } = await store.claimStandaloneItems(f.input);
    const first = claims[0]!;
    const original = await f.disk();
    const wrong = f.restart({ standaloneItemHost: { ...f.host, toolName: 'other' } });
    await expect(wrong.recordStandaloneItemIssue(first, failed)).rejects.toThrow();
    const untrusted = JSON.parse(JSON.stringify({ ...failed, stopped: false }));
    await expect(store.recordStandaloneItemIssue(first, untrusted)).rejects.toThrow();
    revoked = true;
    await expect(ports.currentClaim(first)).rejects.toThrow('原始授权');
    await expect(ports.confirmSession(first, standaloneItemSessionId(first))).rejects.toThrow('原始授权');
    expect(await f.disk()).toBe(original);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('持锁前已写停止标记，拒绝补位、晚到确认和结果，不抹去已认领项', async () => {
    const f = await setup();
    const { claims, ports } = await f.store.claimStandaloneItems(request(f.materialized, 2));
    await f.worker(claims[0]!);
    const result = await executeStandaloneBatchItem(f.store, claims[0]!,
      { ...ports, resolveIdentity: f.ports.resolveIdentity }, root);
    const ledger = await f.inspect();
    const stopped = { ...ledger, stopRequestedAt: new Date().toISOString() };
    const store = f.restart({ mutationLock: beforeLock(() => writeFile(f.file, JSON.stringify(stopped))) });
    await expect(store.submitStandaloneItemResult(claims[0]!, result)).rejects.toThrow();
    await expect(ports.confirmSession(claims[1]!, standaloneItemSessionId(claims[1]!))).rejects.toThrow();
    expect(await ports.currentClaim(claims[0]!)).toBeNull();
    await expect(f.store.recordStandaloneItemIssue(claims[0]!, failed)).rejects.toThrow();
    await expect(f.store.claimStandaloneItems(request(ledger))).rejects.toThrow();
    expect(await f.inspect()).toEqual(stopped);
  });

  it('锁内复核冻结绑定和交付文件，拒绝更改并保留账本原字节', async () => {
    const f = await setup();
    const before = await f.disk();
    const binding = path.join(f.artifacts, '../binding.json');
    const original = await readFile(binding, 'utf8');
    const edited = JSON.parse(original);
    edited.plan.levels[1][0].execution.maxConcurrency = 100;
    const change = (file: string, bytes: string) => f.restart({ mutationLock: beforeLock(() => writeFile(file, bytes)) });
    await expect(change(binding, JSON.stringify(edited)).claimStandaloneItems(f.input)).rejects.toThrow('契约');
    await writeFile(binding, original);
    await expect(change(path.join(f.artifacts, 'output/dispatch.json'), '{}').claimStandaloneItems(f.input))
      .rejects.toThrow('清单');
    expect(await f.disk()).toBe(before);
  });
});
