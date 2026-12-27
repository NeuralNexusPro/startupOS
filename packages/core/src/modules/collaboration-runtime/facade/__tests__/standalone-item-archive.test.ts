// @vitest-environment node
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { FileCollaborationMutationLock, type CollaborationMutationLockPort } from '../contract-execution';
import { itemOutputDirectory } from '../standalone-item-files';
import { itemClaimOperation, itemConfirmationOperation } from '../standalone-item-ledger';
import { standaloneItemEvidence } from '../standalone-item-receipt';
import { readStandaloneWorkerSession } from '../standalone-worker-session';
import { readSupervisorTaskBoard } from '../task-board-projection';
import type { StandaloneBatchItemAttempt, StandaloneRunLedger, StandaloneRunOperation } from '../standalone-work-item-plan';
import { collect, definitionId, fixture, root, sha, userId } from './standalone-item-fixture';
import { toolName } from './standalone-batch-fixture';

const hostId = 'archive-worker';
const items = (snapshot: StandaloneRunLedger) => snapshot.workItems[1]!.batch!.items;

async function archive() {
  const f = await fixture();
  const { runId } = f.materialized;
  const target = { definitionId, runId };
  const file = path.join(f.artifacts, '../ledger.json');
  const inspect = () => f.store.inspectStandaloneRun(definitionId, runId);
  const disk = () => readFile(file, 'utf8');
  const restart = (deps: Parameters<typeof f.restart>[0] = {}) =>
    f.restart({ hostId, standaloneItemAccess: f.host, ...deps });
  const store = restart();
  const board = async () => (await readSupervisorTaskBoard(root, undefined, target)).standaloneRuns![0]!;
  const lock = new FileCollaborationMutationLock(root);
  const beforeLock = (wait: () => Promise<void>): CollaborationMutationLockPort => ({
    async withLock<T>(key: string, operation: () => Promise<T>) {
      await wait();
      return lock.withLock(key, operation);
    },
  });

  // ACB.9 supplies these two writes. Only test setup may create a reservation. The confirmation
  // is persisted by the real launch callback before the Pi tool sees the first prompt.
  async function reserve(index: number, n = 1) {
    const row = items(await inspect())[index]!;
    const worker = await f.worker(index, n, 'normal', row.revision + 1);
    const { claim, sessionId, attempt } = worker;
    const query = { ...target, workItemId: row.workItemId, itemId: row.itemId, attemptId: claim.attemptId };
    const reservation: StandaloneBatchItemAttempt = {
      itemId: row.itemId, attemptId: claim.attemptId, claimOperationId: claim.claimOperationId,
      itemRevision: claim.itemRevision, assignedAgentId: attempt.assignedAgentId, expectedSessionId: sessionId,
      toolName, ownerId: hostId, claimedAt: new Date().toISOString(), leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const persist = (entry: StandaloneBatchItemAttempt, operation: StandaloneRunOperation) => lock.withLock(runId, async () => {
      const current = await inspect();
      const parent = current.workItems[1]!;
      const rows = items(current).map(item => item.itemId !== row.itemId ? item : {
        ...row, revision: claim.itemRevision, status: 'running', workerAttempts: [...(row.workerAttempts ?? []), entry],
      });
      await writeFile(file, JSON.stringify({
        ...current, revision: current.revision + 1, operations: [...current.operations, operation],
        workItems: current.workItems.map(item => item !== parent ? item : {
          ...parent, revision: parent.revision + 1, batch: { ...parent.batch, items: rows },
        }),
      }));
    });
    await persist(reservation, itemClaimOperation(attempt, reservation));
    const run = () => worker.run({
      ...f.ports,
      async confirmSession(actual, session) {
        await f.ports.confirmSession(actual, session);
        expect(session).toBe(sessionId);
        const confirmedAt = new Date().toISOString();
        await persist({ ...reservation, confirmedAt }, itemConfirmationOperation(attempt, confirmedAt));
      },
    });
    return { ...worker, run, query, reservation };
  }
  return { ...f, store, restart, target, inspect, board, disk, file, reserve, beforeLock };
}

describe('ACB.8-C4 以原尝试成组登记', () => {
  it('两份 01.dwg 在同一旧版本完成核验，反序进锁后保留两套 GLB、STEP、证据与真实会话', async () => {
    const f = await archive();
    const a = await f.reserve(0);
    const b = await f.reserve(1);
    const first = await a.run();
    const second = await b.run();
    const before = await f.inspect();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = f.restart({ mutationLock: f.beforeLock(async () => { ready.resolve(); await release.promise; }) });
    const pending = slow.submitStandaloneItemResult(a.claim, first);
    await Promise.race([ready.promise, pending]);
    try {
      const intermediate = await f.store.submitStandaloneItemResult(b.claim, second);
      expect(items(intermediate).slice(0, 2).map(row => row.status)).toEqual(['running', 'submitted']);
      expect(items(intermediate)[0]!.workerAttempts![0]!.submission).toBeUndefined();
      expect(items(intermediate)[1]!.workerAttempts![0]!.submission?.receipt).toEqual(second.receipt);
    } finally {
      release.resolve();
    }
    const committed = await pending;
    expect(committed).toEqual(await f.inspect());
    expect(committed.revision).toBe(before.revision + 2);
    expect(committed.operations.slice(-2).map(op => op.itemId)).toEqual([b.query.itemId, a.query.itemId]);
    expect(committed.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect(items(committed).slice(2)).toEqual(items(before).slice(2));
    const board = await f.board();
    expect(board.tasks).toHaveLength(3);
    const detail = board.tasks[1]!.standalone!.items!;
    expect(JSON.stringify(detail)).not.toMatch(/acb-[0-9a-f]{32}|drawing-|grant-1|inputRef|ownerId|leaseExpiresAt/);
    expect(JSON.stringify(detail)).not.toContain(root);
    for (const [index, worker] of [a, b].entries()) {
      const result = [first, second][index]!;
      const outputs = result.receipt.outputs;
      expect(items(committed)[index]).toMatchObject({
        digest: sha(f.inputs[index]!), revision: 2, status: 'submitted',
        workerAttempts: [{ expectedSessionId: worker.sessionId, submission: {
          evidenceText: result.evidenceText, receipt: result.receipt,
        } }],
      });
      expect(detail[index]).toMatchObject({
        itemId: worker.query.itemId, attemptId: worker.query.attemptId, displayName: '01.dwg',
        ordinal: index + 1, artifactRefs: outputs.map(file => file.ref),
      });
      const history = await readStandaloneWorkerSession({ ...f.target, userId }, worker.query);
      expect(history).toMatchObject({
        status: 'available', executionSession: { sessionId: worker.sessionId, itemId: worker.query.itemId },
        events: [{ state: 'started' }, { state: 'completed' }],
      });
      const resultView = await f.restart().readStandaloneItemResult(worker.query);
      expect(resultView).toMatchObject({
        status: 'available', current: true, evidenceHash: sha(result.evidenceText),
        artifacts: [{ displayName: '01.glb' }, { displayName: '01.step' }],
      });
      expect(JSON.stringify(resultView)).not.toContain(worker.sessionId);
      for (const output of outputs) {
        const data = await f.store.readStandaloneItemFile(worker.query, output.ref, collect);
        expect(data).toEqual(Buffer.concat([Buffer.from(output.displayName.slice(3)), f.inputs[index]!]));
      }
      expect(worker.execute).toHaveBeenCalledOnce();
    }
    expect(await readStandaloneWorkerSession({ ...f.target, userId }, { ...b.query, itemId: a.query.itemId }))
      .toEqual({ status: 'unavailable' });
    expect(await readStandaloneWorkerSession({ ...f.target, userId: 'other' }, a.query)).toEqual({ status: 'unavailable' });
    expect(await readStandaloneWorkerSession({ ...f.target, userId }, { ...a.query, itemId: undefined }))
      .toEqual({ status: 'unavailable' });
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('首次拒绝 JSON、自报证据、错误认领和错误持有者，两个提交者重放同一结果只落盘一次', async () => {
    const f = await archive();
    const a = await f.reserve(1);
    const result = await a.run();
    const before = await f.disk();
    const json = JSON.parse(JSON.stringify(result));
    await expect(f.store.submitStandaloneItemResult(a.claim, json)).rejects.toThrow();
    await expect(f.store.submitStandaloneItemResult(a.claim, { ...result, evidenceText: '成功' })).rejects.toThrow();
    await expect(f.store.submitStandaloneItemResult({ ...a.claim, claimOperationId: 'other' }, result)).rejects.toThrow();
    await expect(f.store.submitStandaloneItemResult({ ...a.claim, itemRevision: 0 }, result)).rejects.toThrow();
    await expect(f.restart({ hostId: 'other' }).submitStandaloneItemResult(a.claim, result)).rejects.toThrow();
    await expect(f.restart({ standaloneItemAccess: undefined }).submitStandaloneItemResult(a.claim, result)).rejects.toThrow();
    expect(await f.disk()).toBe(before);
    const [one, two] = await Promise.all([
      f.store.submitStandaloneItemResult(a.claim, result), f.restart().submitStandaloneItemResult(a.claim, result),
    ]);
    expect(one).toEqual(two);
    expect(one.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    const committed = await f.disk();
    expect(await f.restart().submitStandaloneItemResult(a.claim, json)).toEqual(one);
    json.receipt.outputs.pop();
    await expect(f.store.submitStandaloneItemResult(a.claim, json)).rejects.toThrow();
    expect(await f.disk()).toBe(committed);
  });
});

describe('ACB.8-C5 当前尝试、授权和文件完整性', () => {
  it.each(['owner', 'confirmation'] as const)('锁前 %s 变化，即使回执仍是真实捕获也拒绝写入', async change => {
    const f = await archive();
    const a = await f.reserve(1);
    const reserved = await f.disk();
    const result = await a.run();
    const handedOff = JSON.parse(await f.disk());
    const entry = handedOff.workItems[1].batch.items[1].workerAttempts[0];
    entry.ownerId = 'new-owner';
    handedOff.operations[4] = itemClaimOperation(a.attempt, entry);
    const replacement = change === 'owner' ? JSON.stringify(handedOff) : reserved;
    const store = f.restart({ mutationLock: f.beforeLock(() => writeFile(f.file, replacement)) });
    await expect(store.submitStandaloneItemResult(a.claim, result)).rejects.toThrow('子项');
    expect(await f.disk()).toBe(replacement);
    expect(items(await f.inspect())[1]!.status).toBe('running');
    expect(await f.store.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
    if (change === 'confirmation') {
      expect(await readStandaloneWorkerSession({ ...f.target, userId }, a.query)).toEqual({ status: 'unavailable' });
    }
  });

  it.each(['input', 'output', 'missing', 'grant', 'lease'] as const)(
    '锁外散列后、提交前发生 %s 变化，整组不发布且未登记文件无法读取', async change => {
      const f = await archive();
      const a = await f.reserve(1);
      const result = await a.run();
      const folder = await itemOutputDirectory(root, result.receipt.source);
      const [glb, step] = result.receipt.outputs;
      const before = await f.disk();
      let revoked = false;
      let now = new Date();
      const host = { ...f.host, authorize: vi.fn(async (scope: typeof result.receipt.source) => {
        if (revoked) throw new Error(root + result.sessionId);
        return f.authorize(scope);
      }) };
      const store = f.restart({
        clock: () => now, standaloneItemAccess: host,
        mutationLock: f.beforeLock(async () => {
          expect(host.authorize).toHaveBeenCalledOnce();
          const file = change === 'input' ? path.join(f.inputRoot, f.names[1]!) : path.join(folder, step!.ref);
          if (change === 'grant') revoked = true;
          else if (change === 'missing') await rm(file);
          else if (change !== 'lease') {
            await rename(file, file + '.old');
            await writeFile(file, await readFile(file + '.old'));
          }
        }),
      });
      if (change === 'lease') {
        host.authorize.mockImplementation(async scope => {
          if (host.authorize.mock.calls.length > 1) now = new Date(a.reservation.leaseExpiresAt);
          return f.authorize(scope);
        });
      }
      await expect(store.submitStandaloneItemResult(a.claim, result)).rejects.toThrow(/^(逐项|子项)/);
      expect(host.authorize).toHaveBeenCalledTimes(2);
      expect(await f.disk()).toBe(before);
      await expect(f.store.readStandaloneItemFile(a.query, glb.ref, collect)).rejects.toThrow('不可用');
      expect((await f.board()).tasks[1]!.standalone!.items![1]!.artifactRefs).toEqual([]);
    },
  );

  it('迟到的旧提交在锁内失去执行权，已归档历史仅按原尝试回看，不回退当前会话', async () => {
    const f = await archive();
    const old = await f.reserve(1);
    const stale = await old.run();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = f.restart({ mutationLock: f.beforeLock(async () => { reached.resolve(); await release.promise; }) });
    const pending = slow.submitStandaloneItemResult(old.claim, stale);
    await Promise.race([reached.promise, pending]);
    const next = await f.reserve(1, 2);
    const result = await next.run();
    await f.store.submitStandaloneItemResult(next.claim, result);
    const before = await f.disk();
    release.resolve();
    await expect(pending).rejects.toThrow();
    expect(await f.disk()).toBe(before);
    expect(await f.store.readStandaloneItemResult(old.query)).toEqual({ status: 'unavailable' });
    const third = await f.reserve(1, 3);
    expect(await readStandaloneWorkerSession({ ...f.target, userId }, third.query)).toEqual({ status: 'unavailable' });
    const detail = (await f.board()).tasks[1]!.standalone!.items![1]!;
    expect(detail).toMatchObject({
      attemptId: third.claim.attemptId, previousAttemptIds: [old.claim.attemptId, next.claim.attemptId], artifactRefs: [],
    });
    expect(await f.store.readStandaloneItemResult(next.query)).toMatchObject({ status: 'available', current: false });
    const last = await third.run();
    await f.store.submitStandaloneItemResult(third.claim, last);
    await expect(f.store.submitStandaloneItemResult(next.claim, result)).rejects.toThrow();
    expect(await f.store.readStandaloneItemResult(third.query)).toMatchObject({ current: true });
    expect(await f.store.readStandaloneItemResult(next.query)).toMatchObject({ current: false });
    const glb = result.receipt.outputs[0]!;
    expect(sha(await f.store.readStandaloneItemFile(next.query, glb.ref, collect))).toBe(glb.digest);
    await expect(f.store.readStandaloneItemFile(third.query, glb.ref, collect)).rejects.toThrow();
    for (const worker of [old, next, third]) {
      expect(await readStandaloneWorkerSession({ ...f.target, userId }, worker.query))
        .toMatchObject({ executionSession: { sessionId: worker.sessionId, attemptId: worker.claim.attemptId } });
    }
  });

  it('拒绝跨运行回执、调换文件引用、注入路径、错误授权及读取中途撤权', async () => {
    const f = await archive();
    const a = await f.reserve(1);
    const result = await a.run();
    const g = await archive();
    const b = await g.reserve(1);
    const other = await b.run();
    await expect(f.store.submitStandaloneItemResult(a.claim, other)).rejects.toThrow();
    await f.store.submitStandaloneItemResult(a.claim, result);
    await g.store.submitStandaloneItemResult(b.claim, other);
    const consume = vi.fn(collect);
    const ref = result.receipt.outputs[0]!.ref;
    const injected = { ...a.query, path: f.inputRoot };
    await expect(f.store.readStandaloneItemFile(a.query, other.receipt.outputs[0]!.ref, consume)).rejects.toThrow();
    await expect(f.store.readStandaloneItemFile(b.query, ref, consume)).rejects.toThrow();
    await expect(f.store.readStandaloneItemFile(injected, ref, consume)).rejects.toThrow();
    await expect(f.store.readStandaloneItemFile(a.query, '../01.dwg', consume)).rejects.toThrow();
    for (const access of [undefined, { ...f.host, userId: 'other' }, { ...f.host, toolName: 'other' },
      { ...f.host, authorize: async () => null }]) {
      const reader = f.restart({ standaloneItemAccess: access });
      await expect(reader.readStandaloneItemFile(a.query, ref, consume)).rejects.toThrow('不可用');
      expect(await reader.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
    }
    const authorize = vi.fn().mockResolvedValueOnce(await f.authorize(result.receipt.source)).mockResolvedValue(null);
    const reader = f.restart({ standaloneItemAccess: { ...f.host, authorize } });
    await expect(reader.readStandaloneItemFile(a.query, ref, consume)).rejects.toThrow('不可用');
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(consume).not.toHaveBeenCalled();
  });
});

describe('ACB.8-C6 只读恢复和重验', () => {
  it('只改 JSON 并重算摘要仍不能少报一份输出，证据丢失不会在重放时补写', async () => {
    const f = await archive();
    const a = await f.reserve(1);
    const result = await a.run();
    const committed = await f.store.submitStandaloneItemResult(a.claim, result);
    const original = await f.disk();
    const saved = items(committed)[1]!.workerAttempts![0]!.submission!;
    const evidence = path.join(f.artifacts, saved.evidenceRef);
    expect(await readFile(evidence, 'utf8')).toBe(result.evidenceText);
    const edited = JSON.parse(original);
    const submission = edited.workItems[1].batch.items[1].workerAttempts[0].submission;
    submission.receipt.outputs.pop();
    submission.evidenceText = standaloneItemEvidence(submission.receipt);
    const digest = sha(submission.evidenceText);
    submission.receipt.evidenceHash = digest;
    submission.evidenceRef = `evidence/item-${digest}.md`;
    edited.operations.at(-1).payloadHash = digest;
    await writeFile(f.file, JSON.stringify(edited));
    const consume = vi.fn(collect);
    expect(await f.store.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
    await expect(f.store.readStandaloneItemFile(a.query, result.receipt.outputs[0]!.ref, consume)).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    await writeFile(f.file, original);
    await rm(evidence);
    await expect(f.store.submitStandaloneItemResult(a.claim, result)).rejects.toThrow('证据');
    expect(await f.store.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
    await expect(readFile(evidence)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.disk()).toBe(original);
  });

  it('散列期间开始新尝试时原组仅作历史，取快照期间登记被删则不交出字节', async () => {
    const f = await archive();
    const a = await f.reserve(1);
    const result = await a.run();
    const prior = await f.disk();
    await f.store.submitStandaloneItemResult(a.claim, result);
    const authorize = vi.fn(f.authorize).mockImplementationOnce(async scope => {
      await f.reserve(1, 2);
      return f.authorize(scope);
    });
    const reader = f.restart({ standaloneItemAccess: { ...f.host, authorize } });
    expect(await reader.readStandaloneItemResult(a.query)).toMatchObject({
      status: 'available', current: false, revision: 3,
    });
    const consume = vi.fn(collect);
    authorize.mockImplementationOnce(async scope => {
      await writeFile(f.file, prior);
      return f.authorize(scope);
    });
    await expect(reader.readStandaloneItemFile(a.query, result.receipt.outputs[0]!.ref, consume)).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
  });

  it('新进程仅凭授权和定位读取，拒绝残留文件，缺一份时整项失效且其他合法文件仍可追溯', async () => {
    const f = await archive();
    const a = await f.reserve(0);
    const b = await f.reserve(1);
    const result = await a.run();
    const other = await b.run();
    await f.store.submitStandaloneItemResult(a.claim, result);
    await f.store.submitStandaloneItemResult(b.claim, other);
    const before = await f.disk();
    const folder = await itemOutputDirectory(root, result.receipt.source);
    const [glb, step] = result.receipt.outputs;
    const extra = `file-${sha('extra')}`;
    await writeFile(path.join(folder, extra), '残留文件');
    await writeFile(path.join(f.inputRoot, 'B/new.dwg'), '未登记');
    await rm(path.join(f.inputRoot, f.names[3]!));
    const child = fork(path.join(__dirname, 'standalone-item-archive-replay.ts'), {
      execArgv: ['--import', 'tsx'], cwd: path.resolve(__dirname, '../../../../..'),
    });
    try {
      const received = once(child, 'message', { signal: AbortSignal.timeout(8000) });
      child.send({ root, query: a.query, ref: glb.ref, inputRoot: f.inputRoot, relativePath: f.names[0],
        inputBytes: f.inputs[0]!.length, toolName, userId });
      const [reply] = await received;
      expect(reply).toEqual({ digest: glb.digest, count: 2, current: true });
    } finally {
      child.kill();
    }
    const reader = f.restart();
    await expect(reader.readStandaloneItemFile(a.query, extra, collect)).rejects.toThrow();
    await rm(path.join(folder, step!.ref));
    expect(await reader.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
    await expect(reader.readStandaloneItemFile(a.query, step!.ref, collect)).rejects.toThrow();
    expect(sha(await reader.readStandaloneItemFile(a.query, glb.ref, collect))).toBe(glb.digest);
    expect(await reader.readStandaloneItemResult(b.query)).toMatchObject({ status: 'available', current: true });
    await symlink(path.join(folder, glb.ref), path.join(folder, step!.ref));
    await expect(reader.readStandaloneItemFile(a.query, step!.ref, collect)).rejects.toThrow();
    await writeFile(path.join(f.inputRoot, f.names[1]!), Buffer.alloc(f.inputs[1]!.length, 80));
    expect(await reader.readStandaloneItemResult(b.query)).toEqual({ status: 'unavailable' });
    await expect(reader.readStandaloneItemFile(b.query, other.receipt.outputs[0]!.ref, collect)).rejects.toThrow();
    expect(items(await f.inspect())).toHaveLength(20);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(await f.disk()).toBe(before);
  });

  it('拒绝篡改状态、输入、会话、操作、文件和证据，不修复或重新扫描', async () => {
    const f = await archive();
    const a = await f.reserve(1);
    const result = await a.run();
    const frozen = await f.store.submitStandaloneItemResult(a.claim, result);
    const row = items(frozen)[1]!;
    const entry = row.workerAttempts![0]!;
    const submission = entry.submission!;
    const receipt = submission.receipt;
    const changedAttempt = [
      { ownerId: 'other' }, { confirmedAt: undefined }, { itemRevision: 9 }, { expectedSessionId: 'another' },
      { toolName: 'other' }, { assignedAgentId: 'other' }, { itemId: items(frozen)[0]!.itemId },
      { submission: undefined }, { submission: { ...submission, evidenceText: '伪造' } },
      ...[{ evidenceHash: sha('other') }, { outputs: receipt.outputs.slice(1) },
        { outputs: [...receipt.outputs].reverse() }, { source: { ...receipt.source, runId: 'other' } },
        { source: { ...receipt.source, inputRef: 'drawing-0' } }, { input: { ...receipt.input, version: sha('other') } },
      ].map(patch => ({ submission: { ...submission, receipt: { ...receipt, ...patch } } })),
    ];
    const changedRows = [
      { digest: sha('other') }, { revision: 1 }, { status: 'running' }, { workerAttempts: [] },
      ...changedAttempt.map(patch => ({ workerAttempts: [{ ...entry, ...patch }] })),
    ];
    const damaged = changedRows.map(patch => ({
      workItems: frozen.workItems.map(parent => !parent.batch ? parent : { ...parent, batch: {
        ...parent.batch, items: items(frozen).map(item => item === row ? { ...row, ...patch } : item),
      } }),
    }));
    for (const patch of [...damaged,
      ...[4, 5, 6].map(index => ({
        operations: frozen.operations.map((op, i) => i === index ? { ...op, payloadHash: sha('forged') } : op),
      })),
      { operations: [...frozen.operations.slice(0, 4), ...frozen.operations.slice(4).reverse()] },
    ]) {
      const bytes = JSON.stringify({ ...frozen, ...patch });
      await writeFile(f.file, bytes);
      await expect(f.inspect()).rejects.toThrow();
      await expect(f.store.submitStandaloneItemResult(a.claim, result)).rejects.toThrow();
      expect(await f.store.readStandaloneItemResult(a.query)).toEqual({ status: 'unavailable' });
      expect(await readStandaloneWorkerSession({ ...f.target, userId }, a.query)).toEqual({ status: 'unavailable' });
      expect(await f.disk()).toBe(bytes);
    }
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});
