// @vitest-environment node
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentSessionService } from '../../../../lib/features/agent';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import { isCapturedStandaloneItemReceipt, standaloneWorkerSessionId, verifyCapturedStandaloneItemResult } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, launchStandaloneBoardRun } from '../standalone-board';
import { itemOutputDirectory } from '../standalone-item-files';
import {
  standaloneItemAttempt, standaloneItemSessionId, verifyStandaloneItemReceipt,
  type StandaloneItemClaim, type StandaloneItemScope,
} from '../standalone-item-receipt';
import {
  checkStandaloneItemFiles, readStandaloneItemArtifact, type StandaloneItemHost, type StandaloneItemToolParameters,
} from '../standalone-item-tool';
import { executeStandaloneBatchItem, type StandaloneItemExecutionPorts } from '../standalone-run-executor';
import { installAgent, toolCallId, toolName } from './standalone-batch-fixture';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const userId = 'default';
const definitionId = 'flow';
const agents = ['dispatcher', 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const }));
const capabilities = { supportsForEach: true };
let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-item-')));
  vi.stubEnv('DATA_ROOT', root);
  for (const { id } of agents) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), id);
  }
  await saveAgentCollaboration({
    id: definitionId, name: '建模', goal: '建模', finalDeliverable: '模型', status: 'draft',
    deliveries: ['dispatch', 'model', 'report'].map((name, i, ids) => ({
      id: name, title: name, artifactName: name, agentId: agents[i]!.id, externalInputs: i ? [] : ['图纸'],
      dependsOn: i ? [ids[i - 1]!] : [], requiresHitl: false, artifactPath: `output/${name}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
      notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(agents.map(a => a.id)), capabilities);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function collect(data: AsyncIterable<Uint8Array>) {
  const parts = [];
  for await (const part of data) parts.push(part);
  return Buffer.concat(parts);
}

async function* bytes(value: Buffer) {
  yield value.subarray(0, 2);
  yield value.subarray(2);
}

async function fixture() {
  const inputRoot = path.join(root, randomUUID());
  const names = ['A/01.dwg', 'B/01.dwg', ...Array.from({ length: 18 }, (_, i) => `A/${i + 2}.dwg`)];
  const inputs = names.map((_, i) => Buffer.alloc(i === 0 ? 300_001 : 20, 65 + i));
  for (const name of ['A', 'B']) await mkdir(path.join(inputRoot, name), { recursive: true });
  await Promise.all(names.map((name, i) => writeFile(path.join(inputRoot, name), inputs[i]!)));
  const listInputs = vi.fn(async () => [
    ...names.map((name, i) => ({
      inputRef: `drawing-${i}`, displayName: path.basename(name), digest: sha(inputs[i]!),
    })).reverse(),
    { inputRef: 'notes', displayName: '说明.txt' }, { inputRef: 'copy', displayName: '副本.dwg' },
  ]);
  const contracts = new SolutionExecutionContractStore(root);
  const store = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, { standaloneBatchHost: {
    userId, toolName, authorize: async scope => ({
      scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs,
    }),
  } });
  const { ledger } = await launchStandaloneBoardRun(store, {
    definitionId, requestId: randomUUID(), version: 1, message: `处理目录 ${inputRoot}`,
  }, root, agents, capabilities);
  const { runId } = ledger;
  const item = ledger.workItems[0]!;
  const operationId = `advance-${sha(JSON.stringify([runId, item.id, 0]))}`;
  await installAgent(standaloneWorkerSessionId({ runId, item, operationId }));
  const resolveIdentity = async (task: { assignedAgentId: string }) => ({
    entryId: task.assignedAgentId, entryType: 'agent' as const, agentBaseDir: path.join(root, 'agents', task.assignedAgentId),
  });
  const materialized = await advanceStandaloneBoardRun(store, { definitionId, runId }, root, {
    resolveIdentity, worker: { execute: async () => { throw new Error('禁止普通派发'); } },
  });
  const parent = materialized.workItems[1]!;
  const rows = parent.batch!.items;
  expect(materialized.workItems[0]!.machineReceipt?.status).toBe('accepted');
  expect(parent.requiresHitl).toBe(false);
  expect(rows).toHaveLength(20);
  expect(materialized.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit', 'materialize']);

  // Test-only scheduler boundary. Do not put invented attempts or successes in the run ledger.
  const active = new Map<string, StandaloneItemClaim & { sessionId?: string }>();
  const sessions = new Map<string, Awaited<ReturnType<typeof installAgent>>['session']>();
  const trusted = new Set<unknown>();
  const authorize = vi.fn(async (scope: StandaloneItemScope) => {
    const i = rows.findIndex(row => row.itemId === scope.itemId);
    expect(scope.input).toEqual({ kind: 'directory', ref: 'grant-1' });
    expect(scope.inputRef).toBe(`drawing-${i}`);
    return { scope, inputRoot, relativePath: names[i]!, inputBytes: inputs[i]!.length };
  });
  const host: StandaloneItemHost = { userId, toolName, authorize, isIsolatedTool: fn => trusted.has(fn) };
  const ports: StandaloneItemExecutionPorts = {
    host, resolveIdentity,
    currentClaim: async claim => active.get(claim.itemId) ?? null,
    confirmSession: async (claim, sessionId) => {
      expect(active.get(claim.itemId)).toEqual(claim);
      expect(sessions.get(sessionId)!.prompt).not.toHaveBeenCalled();
      active.set(claim.itemId, { ...claim, sessionId });
    },
  };

  async function worker(i: number, n = 1, mode: Parameters<typeof installAgent>[1] = 'normal') {
    const row = rows[i]!;
    const claim: StandaloneItemClaim = {
      definitionId, runId, workItemId: parent.id, itemId: row.itemId, itemRevision: row.revision,
      claimOperationId: `claim-${i}-${n}`, attemptId: `attempt-${i}-${n}`,
    };
    const sessionId = standaloneItemSessionId(claim);
    const attempt = standaloneItemAttempt(materialized, claim, sessionId, toolName);
    active.set(row.itemId, claim);
    const pi = await installAgent(sessionId, mode);
    sessions.set(sessionId, pi.session);
    const { agentManager } = await import('../../../../lib/features/agent/server');
    type Agent = NonNullable<ReturnType<typeof agentManager.getAgent>>;
    vi.mocked(agentManager.getAgent).mockImplementation(id => sessions.get(id) as unknown as Agent);
    vi.mocked(agentManager.getOrCreateAgent).mockImplementation(async id => sessions.get(id) as unknown as Agent);
    const runTool = async (call: string, raw: unknown) => {
      const params = raw as StandaloneItemToolParameters;
      const { source, input } = params;
      expect(active.get(row.itemId)).toEqual({ ...claim, sessionId });
      expect(source).toEqual({ ...attempt, toolCallId: call });
      expect(params.mode).toBe('item-files-v1');
      expect(JSON.stringify(params)).not.toContain(inputRoot);
      const data = await collect(params.readInput());
      expect(data.equals(inputs[i]!)).toBe(true);
      const outputs = await Promise.all(['glb', 'step'].map(ext =>
        params.writeOutput(`01.${ext}`, bytes(Buffer.concat([Buffer.from(ext), data])))));
      return { content: [{ type: 'text' as const, text: inputRoot + sessionId }], details: { source, input, outputs } };
    };
    pi.execute.mockImplementation(runTool);
    trusted.add(pi.execute);
    const run = (overrides = ports) => executeStandaloneBatchItem(store, claim, overrides, root);
    return { ...pi, runTool, sessionId, attempt, claim, run };
  }

  return { root, inputs, names, inputRoot, store, ports, host, worker, authorize, active, materialized, listInputs,
    artifacts: path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'artifacts') };
}

describe('ACB.8-C4 逐项执行隔离', () => {
  it('自动验收后两份同名图反序完成，GLB 与 STEP 分属原输入、会话和尝试，重开只读已登记的引用', async () => {
    const f = await fixture();
    const a = await f.worker(0);
    const b = await f.worker(1);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    a.execute.mockImplementationOnce(async (call, raw) => {
      started.resolve();
      await finish.promise;
      return a.runTool(call, raw);
    });
    const first = a.run();
    await started.promise;
    const second = await b.run();
    finish.resolve();
    const results = [await first, second];
    const folders = new Set<string>();
    for (const [i, worker] of [a, b].entries()) {
      const result = results[i]!;
      const { receipt, evidenceText, sessionId } = result;
      expect(isCapturedStandaloneItemReceipt(receipt)).toBe(true);
      expect(verifyCapturedStandaloneItemResult(result, worker.attempt)).toBe(receipt);
      expect(() => verifyCapturedStandaloneItemResult(JSON.parse(JSON.stringify(result)), worker.attempt)).toThrow();
      expect(() => verifyCapturedStandaloneItemResult({ ...result, evidenceText: '成功' }, worker.attempt)).toThrow();
      expect(() => verifyCapturedStandaloneItemResult(result, (i ? a : b).attempt)).toThrow();
      expect(() => verifyCapturedStandaloneItemResult({ ...result, sessionId: 'another' }, worker.attempt)).toThrow();
      expect(Object.isFrozen(receipt.outputs[0])).toBe(true);
      expect(receipt.source).toEqual({ ...worker.attempt, toolCallId });
      expect(receipt.input).toMatchObject({ digest: sha(f.inputs[i]!), bytes: f.inputs[i]!.length });
      expect(receipt.evidenceHash).toBe(sha(evidenceText));
      expect(sessionId).toBe(worker.sessionId);
      expect(worker.seen).toEqual([[toolName]]);
      expect(worker.dispatch).not.toHaveBeenCalled();
      expect(worker.session.getTools()).toEqual(worker.tools);
      const copy = JSON.parse(JSON.stringify(receipt));
      expect(isCapturedStandaloneItemReceipt(copy)).toBe(false);
      const checked = await checkStandaloneItemFiles(root, f.host, copy, worker.attempt, sha(evidenceText));
      await checked.recheck();
      const folder = await itemOutputDirectory(root, receipt.source);
      folders.add(folder);
      expect(await readdir(folder)).toEqual(expect.arrayContaining(receipt.outputs.map(o => o.ref)));
      expect(receipt.outputs.map(o => o.displayName)).toEqual(['01.glb', '01.step']);
      for (const output of receipt.outputs) {
        const expected = Buffer.concat([Buffer.from(output.displayName.slice(3)), f.inputs[i]!]);
        expect(output.digest).toBe(sha(expected));
        expect(output.bytes).toBe(expected.length);
        const data = await readStandaloneItemArtifact(root, f.host, copy, worker.attempt, sha(evidenceText), output.ref, collect);
        expect(data.equals(expected)).toBe(true);
      }
      const history = await new AgentSessionService().readWorkerHistory({
        sessionId, agentId: 'modeler', agentType: 'assistant', userId,
      }, false);
      expect(history?.events).toMatchObject([
        { type: 'tool', state: 'started', toolCallId, toolName }, { type: 'tool', state: 'completed', toolCallId, toolName },
      ]);
      const visible = JSON.stringify([worker.pi.state.messages, history?.events, receipt.outputs, evidenceText]);
      expect(visible).not.toContain(root);
      expect(visible).not.toContain('acb-');
      expect(visible).not.toContain('drawing-');
      expect(JSON.stringify(receipt)).not.toContain(root);
    }
    expect(folders.size).toBe(2);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(await f.store.inspectStandaloneRun(definitionId, f.materialized.runId)).toEqual(f.materialized);
  });
});

describe('ACB.8-C5 认领、工具和文件边界', () => {
  it('新 Node 进程按原授权回读，序列化结果不能作为首次提交凭据', async () => {
    const f = await fixture();
    const a = await f.worker(1);
    const { receipt, evidenceText } = await a.run();
    const output = receipt.outputs[0]!;
    const grant = await f.authorize(receipt.source);
    const child = fork(path.join(__dirname, 'standalone-item-replay.ts'), {
      execArgv: ['--import', 'tsx'], cwd: path.resolve(__dirname, '../../../../..'),
    });
    try {
      const received = once(child, 'message', { signal: AbortSignal.timeout(8000) });
      child.send({ root, grant, attempt: a.attempt, evidenceHash: sha(evidenceText), receipt, ref: output.ref });
      const [reply] = await received;
      expect(reply).toEqual({ digest: output.digest, captured: false });
    } finally {
      child.kill();
    }
  });

  it('新尝试先完成，旧尝试迟到不能取得可信结果或覆盖新目录', async () => {
    const f = await fixture();
    const old = await f.worker(1);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    old.execute.mockImplementationOnce(async (call, raw) => {
      const details = await old.runTool(call, raw);
      started.resolve();
      await release.promise;
      return details;
    });
    const pending = old.run();
    await started.promise;
    const next = await f.worker(1, 2);
    const { receipt } = await next.run();
    release.resolve();
    await expect(pending).rejects.toThrow('逐项');
    expect(old.sessionId).not.toBe(next.sessionId);
    expect(() => verifyStandaloneItemReceipt(receipt, old.attempt, receipt.evidenceHash)).toThrow();
    expect(await itemOutputDirectory(root, receipt.source)).not.toBe(
      await itemOutputDirectory(root, { ...old.attempt, toolCallId }));
    await (await checkStandaloneItemFiles(root, f.host, receipt, next.attempt, receipt.evidenceHash)).recheck();
    await expect(old.run()).rejects.toThrow('认领');
  });

  it('缺少隔离能力、认领或真实会话确认时不发任务提示、不访问文件', async () => {
    const f = await fixture();
    const a = await f.worker(0);
    await expect(a.run({ ...f.ports, host: { ...f.host, userId: 'another' } })).rejects.toThrow();
    await expect(a.run({ ...f.ports, currentClaim: async () => null })).rejects.toThrow();
    await expect(a.run({ ...f.ports, host: { ...f.host, isIsolatedTool: () => false } })).rejects.toThrow();
    const b = await f.worker(1);
    await expect(b.run({ ...f.ports, confirmSession: async () => {} })).rejects.toThrow();
    for (const worker of [a, b]) {
      expect(worker.session.prompt).not.toHaveBeenCalled();
      expect(worker.execute).not.toHaveBeenCalled();
    }
    expect(f.authorize).not.toHaveBeenCalled();
  });

  it.each(['text', 'failed', 'double'] as const)('真实 Pi 循环拒绝 %s 回执并收回文件能力', async mode => {
    const f = await fixture();
    const worker = await f.worker(1, 1, mode);
    await expect(worker.run()).rejects.toThrow('逐项');
    expect(worker.session.getTools()).toEqual(worker.tools);
    expect(worker.dispatch).not.toHaveBeenCalled();
    expect(worker.execute.mock.calls.length).toBeLessThanOrEqual(1);
    const params = worker.execute.mock.calls[0]?.[1] as StandaloneItemToolParameters | undefined;
    if (params) {
      await expect(collect(params.readInput())).rejects.toThrow();
      await expect(params.writeOutput('later', bytes(Buffer.from('late')))).rejects.toThrow();
    }
  });

  it('替换实际调用的来源、输入长度或输出集合均无有效回执', async () => {
    const f = await fixture();
    const changes = [
      { toolCallId: 'another' }, { toolName: 'shell' }, { claimOperationId: 'stale' },
      { attemptId: 'old' }, { sessionId: `acb-${'b'.repeat(32)}` }, { runId: 'other' },
      { inputRef: 'drawing-0' }, { digest: sha('other') }, { itemId: f.materialized.workItems[1]!.batch!.items[0]!.itemId },
    ];
    for (let i = 0; i < changes.length + 5; i++) {
      const worker = await f.worker(1, i + 1);
      worker.execute.mockImplementationOnce(async (call, raw) => {
        const result = await worker.runTool(call, raw);
        const { source, input, outputs } = result.details;
        const patch = i < changes.length ? { source: { ...source, ...changes[i] } } : [
          { input: { ...input, bytes: input.bytes + 1 } },
          { outputs: outputs.slice(1) },
          { outputs: [{ ...outputs[0], digest: sha('wrong') }, outputs[1]] },
          { outputs: [{ ...outputs[0], bytes: 1 }, outputs[1]] },
          { outputs: [{ ...outputs[0], path: '/tmp/another' }, outputs[1]] },
        ][i - changes.length];
        return { ...result, details: { ...result.details, ...patch } };
      });
      await expect(worker.run()).rejects.toThrow('逐项');
      expect(worker.execute).toHaveBeenCalledOnce();
    }
  });

  it('拒绝跨运行、兄弟项、非登记引用和失效授权，不把私有路径交给读取者', async () => {
    const f = await fixture();
    const a = await f.worker(0);
    const b = await f.worker(1);
    const { receipt } = await a.run();
    const other = (await b.run()).receipt;
    const output = receipt.outputs[0]!;
    const consumer = vi.fn(collect);
    for (const changed of [
      { ...a.attempt, runId: 'other' }, { ...a.attempt, itemRevision: 3 }, b.attempt,
      { ...a.attempt, userId: 'another' }, { ...a.attempt, toolName: 'other' },
    ]) {
      await expect(readStandaloneItemArtifact(root, f.host, receipt, changed, receipt.evidenceHash, output.ref, consumer))
        .rejects.toThrow();
    }
    const read = (ref: string, host = f.host) =>
      readStandaloneItemArtifact(root, host, receipt, a.attempt, receipt.evidenceHash, ref, consumer);
    const folder = await itemOutputDirectory(root, receipt.source);
    const extra = `file-${sha('extra')}`;
    await writeFile(path.join(folder, extra), '不能从目录补录');
    for (const ref of ['../other', extra, other.outputs[0]!.ref]) await expect(read(ref)).rejects.toThrow();
    await expect(read(output.ref, { ...f.host, authorize: async () => null })).rejects.toThrow();
    await expect(read(output.ref, { ...f.host, authorize: async scope => ({
      ...await f.authorize(scope), scope: other.source,
    }) })).rejects.toThrow();
    expect(consumer).not.toHaveBeenCalled();
    expect((await read(output.ref)).length).toBe(output.bytes);
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('拒绝输入跳转、目录链接、文件链接、硬链接、错误长度和同长度替换，合法项继续执行', async () => {
    const f = await fixture();
    const target = path.join(f.inputRoot, f.names[1]!);
    await symlink(path.join(f.inputRoot, 'B'), path.join(f.inputRoot, 'alias'));
    await symlink(target, path.join(f.inputRoot, 'link'));
    for (const [n, relativePath] of ['../B/01.dwg', 'A/../B/01.dwg', 'alias/01.dwg', 'link', 'B/01.dwg'].entries()) {
      const worker = await f.worker(1, n);
      const host = { ...f.host, authorize: async (scope: StandaloneItemScope) => ({
        ...await f.authorize(scope), relativePath, inputBytes: f.inputs[1]!.length + (n === 4 ? 1 : 0),
      }) };
      await expect(worker.run({ ...f.ports, host })).rejects.toThrow('逐项');
      expect(worker.execute).not.toHaveBeenCalled();
    }
    const copy = path.join(f.inputRoot, 'hardlink');
    await link(target, copy);
    const linked = await f.worker(1, 6);
    await expect(linked.run()).rejects.toThrow();
    expect(linked.execute).not.toHaveBeenCalled();
    await rm(copy);
    await writeFile(target, Buffer.alloc(f.inputs[1]!.length, 90));
    const replaced = await f.worker(1, 7);
    await expect(replaced.run()).rejects.toThrow();
    expect(replaced.execute).not.toHaveBeenCalled();
    expect(isCapturedStandaloneItemReceipt((await (await f.worker(0)).run()).receipt)).toBe(true);
  });

  it('工具读取已验证快照，校验后换入内容相同的新输入仍拒绝提交', async () => {
    const f = await fixture();
    const worker = await f.worker(0);
    const target = path.join(f.inputRoot, f.names[0]!);
    let consumed = false;
    worker.execute.mockImplementationOnce(async (call, params) => {
      await rename(target, target + '.old');
      await writeFile(target, '换件');
      const result = await worker.runTool(call, params);
      consumed = true;
      await writeFile(target, f.inputs[0]!);
      return result;
    });
    await expect(worker.run()).rejects.toThrow();
    expect(consumed).toBe(true);
  });

  it('锁前撤权或仅缺失 STEP 时整组验证失败，不能以一份有效 GLB 提交', async () => {
    const f = await fixture();
    const worker = await f.worker(1);
    const { receipt } = await worker.run();
    const [glb, step] = receipt.outputs;
    let granted = true;
    const host = { ...f.host, authorize: async (scope: StandaloneItemScope) => granted ? f.authorize(scope) : null };
    const check = () => checkStandaloneItemFiles(root, host, receipt, worker.attempt, receipt.evidenceHash);
    const checked = await check();
    granted = false;
    await expect(checked.recheck()).rejects.toThrow();
    granted = true;
    await checked.recheck();
    const folder = await itemOutputDirectory(root, receipt.source);
    await rm(path.join(folder, step!.ref));
    expect(sha(await readFile(path.join(folder, glb.ref)))).toBe(glb.digest);
    await expect(checked.recheck()).rejects.toThrow();
    await expect(check()).rejects.toThrow();
  });

  it('打开输出后工具暂停期间替换父目录，首个数据块不能写到被移走的文件', async () => {
    const f = await fixture();
    const worker = await f.worker(1);
    const outside = path.join(root, randomUUID());
    await mkdir(outside);
    let moved = '';
    worker.execute.mockImplementationOnce(async (_call, raw) => {
      const params = raw as StandaloneItemToolParameters;
      const folder = await itemOutputDirectory(root, params.source);
      await collect(params.readInput());
      await params.writeOutput('01.glb', (async function* () {
        moved = folder + '.moved';
        await rename(folder, moved);
        await symlink(outside, folder);
        yield Buffer.from('private');
      })());
      throw new Error('不应完成写入');
    });
    await expect(worker.run()).rejects.toThrow('逐项');
    expect(await readdir(outside)).toEqual([]);
    const entries = await readdir(moved);
    expect(entries).toHaveLength(1);
    expect(await readFile(path.join(moved, entries[0]!))).toHaveLength(0);
  });

  it('提交锁前后换件、重开时输入撤换均拒绝，原授权兄弟项仍可读', async () => {
    const f = await fixture();
    const a = await f.worker(0);
    const b = await f.worker(1);
    const { receipt } = await a.run();
    const other = (await b.run()).receipt;
    const folder = await itemOutputDirectory(root, receipt.source);
    const [glb] = receipt.outputs;
    const verify = () => checkStandaloneItemFiles(root, f.host, receipt, a.attempt, receipt.evidenceHash);
    const checked = await verify();
    const target = path.join(folder, glb.ref);
    const data = await readFile(target);
    const read = () => readStandaloneItemArtifact(root, f.host, receipt, a.attempt, receipt.evidenceHash, glb.ref, collect);
    await rename(target, target + '.old');
    await writeFile(target, data);
    await expect(checked.recheck()).rejects.toThrow();
    await expect(read()).rejects.toThrow();
    await rm(target);
    await symlink(path.join(await itemOutputDirectory(root, other.source), other.outputs[0]!.ref), target);
    await expect(read()).rejects.toThrow();
    await expect(verify()).rejects.toThrow();
    const valid = other.outputs[0]!;
    const readOther = () =>
      readStandaloneItemArtifact(root, f.host, other, b.attempt, other.evidenceHash, valid.ref, collect);
    expect(sha(await readOther())).toBe(valid.digest);
    await writeFile(path.join(f.inputRoot, f.names[1]!), Buffer.alloc(f.inputs[1]!.length, 99));
    await expect(readOther()).rejects.toThrow();
  });

  it('读取使用校验后的私有快照，替换尝试目录为越界链接不会向外写入', async () => {
    const f = await fixture();
    const a = await f.worker(1);
    const { receipt } = await a.run();
    const folder = await itemOutputDirectory(root, receipt.source);
    const output = receipt.outputs[0]!;
    const data = await readStandaloneItemArtifact(root, f.host, receipt, a.attempt, receipt.evidenceHash, output.ref,
      async stream => {
        await writeFile(path.join(folder, output.ref), '替换');
        return collect(stream);
      });
    expect(sha(data)).toBe(output.digest);
    const outside = path.join(root, randomUUID());
    await mkdir(outside);
    const parent = path.dirname(folder);
    await rename(parent, parent + '.old');
    await symlink(outside, parent);
    const retry = await f.worker(1, 2);
    await expect(retry.run()).rejects.toThrow();
    expect(retry.execute).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
  });
});
