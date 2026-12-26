// @vitest-environment node
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration, stageBoardAttachment,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore, FileCollaborationMutationLock, type CollaborationExecutionDependencies } from '../contract-execution';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, launchStandaloneBoardRun, retryStandaloneTask } from '../standalone-board';
import { readSupervisorTaskBoard } from '../task-board-projection';
import { executeStandaloneWorkItem } from '../standalone-run-executor';
import { installAgent, toolDetails, toolName } from './standalone-batch-fixture';
import type { StandaloneBatchHost, StandaloneBatchScope, StandaloneBatchToolParameters } from '../standalone-batch-manifest';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';

const userId = 'default';
const agentId = 'dispatcher';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const agents = [agentId, 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const }));
const capabilities = { supportsForEach: true };
const names = Array.from({ length: 20 }, (_, i) => i === 0 ? 'A/01.dwg' : i === 1 ? 'B/01.dwg' : `A/${i + 1}.dwg`);
let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-batch-ledger-'));
  vi.stubEnv('DATA_ROOT', root);
  const dir = path.join(root, 'agents', agentId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'Agent.md'), '仅准备分发清单');
  for (const id of ['auto', 'human', 'mixed']) {
    await saveAgentCollaboration({
      id, name: '建模', goal: '建模', finalDeliverable: '模型', status: 'draft',
      deliveries: ['dispatch', 'model', 'report'].map((name, i, ids) => {
        const review = i === 0 && id !== 'auto';
        const manualOnly = i === 0 && id === 'human';
        return {
          id: name, title: name, artifactName: name, agentId: agents[i]!.id, externalInputs: i ? [] : ['图纸'],
          dependsOn: i ? [ids[i - 1]!] : [], requiresHitl: review, approverName: review ? '审核员' : undefined,
          artifactPath: manualOnly ? undefined : `output/${name}.json`,
          criteria: [{ id: 'check', check: manualOnly ? 'human' as const : 'artifact_exists' as const, description: '检查交付' }],
          ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
          notificationConnectorIds: [],
        };
      }),
    }, root);
    await publishAgentCollaboration(id, root, new Set(agents.map(a => a.id)), capabilities);
  }
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function restart(host?: StandaloneBatchHost, deps: CollaborationExecutionDependencies = {}) {
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, { ...deps, standaloneBatchHost: host });
}

type Mode = 'normal' | 'denied' | 'empty' | 'duplicate' | 'text';
async function fixture(definitionId = 'auto', kind: 'attachment' | 'directory' = 'directory', mode: Mode = 'normal') {
  const drawings = path.join(root, randomUUID());
  for (const name of ['A', 'B']) await mkdir(path.join(drawings, name), { recursive: true });
  await Promise.all(names.map((name, i) => writeFile(path.join(drawings, name), `图纸-${i}`)));
  const listInputs = vi.fn(async () => {
    const files = kind === 'attachment' ? names : (await readdir(drawings, { recursive: true }))
      .filter(name => name.endsWith('.dwg')).sort((a, b) => names.indexOf(a) - names.indexOf(b));
    const valid = await Promise.all(files.map(async name => ({
      inputRef: `file-${sha(name)}`, displayName: path.basename(name), digest: sha(await readFile(path.join(drawings, name))),
    })));
    if (mode === 'duplicate') valid.push(valid[0]!);
    return [
      ...(mode === 'empty' ? [] : valid),
      { inputRef: 'notes', displayName: '说明.txt' }, { inputRef: 'copy', displayName: '副本.dwg' },
    ];
  });
  const authorize = vi.fn(async (scope: StandaloneBatchScope) => mode === 'denied' ? null : ({
    scope, input: { kind, ref: 'grant' }, batchId: 'set-1', listInputs,
  }));
  const host = { userId, toolName, authorize };
  const store = restart(host);
  const request = {
    definitionId, requestId: randomUUID(), version: 1,
    message: kind === 'directory' ? `处理目录 ${drawings}` : '使用附件 grant',
  };
  const { ledger } = await launchStandaloneBoardRun(store, request, root, agents, capabilities);
  const { runId } = ledger;
  const item = ledger.workItems[0]!;
  const operationId = `advance-${sha(JSON.stringify([runId, item.id, 0]))}`;
  const target = { definitionId, runId };
  const install = (op: string) => installAgent(standaloneWorkerSessionId({ runId, item, operationId: op }),
    mode === 'text' ? 'text' : 'normal');
  const pi = await install(operationId);
  const resolveIdentity = vi.fn(async () => ({
    entryId: agentId, entryType: 'agent' as const, agentBaseDir: path.join(root, 'agents', agentId),
  }));
  const ordinary = vi.fn(async (): Promise<never> => { throw new Error('禁止派发建模'); });
  const ports = { resolveIdentity, worker: { execute: ordinary } };
  const run = (execution = store) => advanceStandaloneBoardRun(execution, target, root, ports);
  const submit = vi.spyOn(store, 'submitStandaloneDelivery');
  const dir = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const decision = (current: StandaloneRunLedger, verdict: 'approve' | 'reject' | 'revise' = 'approve') => ({
    ...target, workItemId: item.id, decision: verdict, approverName: '审核员', operationId: verdict, payloadHash: 'review',
    expectedRunRevision: current.revision, expectedWorkItemRevision: current.workItems[0]!.revision,
  });
  return {
    host, store, target, item, operationId, run, submit, decision, listInputs, pi, ports, install, request, drawings,
    artifacts: path.join(dir, 'artifacts'), file: path.join(dir, 'ledger.json'),
    inspect: () => restart().inspectStandaloneRun(definitionId, runId),
  };
}

describe('ACB.8-C1 分发验收与原子拆项', () => {
  it.each(['all', 'exclude', 'reverse', 'missing', 'reordered', 'replaced'])('F4 有序分发、可信排除和重启 %s', async mode => {
    const definitionId = 'auto';
    const version = 1;
    const attachments = await Promise.all([
      ['同名.pdf', '%PDF-B'], ['同名.pdf', '%PDF-B'], ['副本.pdf', '%PDF-B'], ['说明.txt', '说明'], ['同名.pdf', '%PDF-A'],
    ].map(([name, content]) => stageBoardAttachment({
      definitionId, version, name: name!, bytes: Buffer.from(content!),
    }, root)));
    const request = { definitionId, requestId: randomUUID(), version, message: '请处理所附的 5 个文件。', attachments };
    const candidates = attachments.map(({ name, sha256 }, index) => ({
      displayName: name, inputRef: 'ref-' + index, digest: sha256,
    }));
    if (mode === 'reordered') candidates.reverse();
    if (mode === 'replaced') candidates[3]!.digest = sha('替换将被排除的说明');
    const host: StandaloneBatchHost = {
      userId, toolName,
      authorize: async scope => ({
        scope, input: { kind: 'attachment', ref: 'batch' }, batchId: 'test',
        listInputs: async () => candidates,
      }),
    };
    const store = restart(host);
    const { ledger } = await launchStandaloneBoardRun(store, request, root, agents, capabilities);
    const { runId } = ledger;
    const item = ledger.workItems[0]!;
    const operationId = 'advance-' + sha(JSON.stringify([runId, item.id, 0]));
    const { execute, pi } = await installAgent(standaloneWorkerSessionId({ runId, item, operationId }));
    execute.mockImplementationOnce(async (_call, params) => {
      const { source, inputs, batchId } = params as StandaloneBatchToolParameters;
      const entries = mode === 'all' ? [...inputs] : [inputs[0], inputs[4]];
      const exclusions = mode === 'all' ? [] : inputs.slice(1, 4).map(({ sourceKey, displayName }, i) => ({
        sourceKey, displayName, reason: i === 2 ? '非图纸' : '内容重复',
      }));
      if (mode === 'reverse') entries.reverse();
      if (mode === 'missing') exclusions.pop();
      return { content: [], details: { source, manifest: { schemaVersion: 1, batchId, entries, exclusions } } };
    });
    const result = await advanceStandaloneBoardRun(store, { definitionId, runId }, root, {
      resolveIdentity: async () => ({ entryId: agentId, entryType: 'agent', agentBaseDir: path.join(root, 'agents', agentId) }),
      worker: { async execute() { throw new Error('不能降级为普通执行'); } },
    });
    const rejectedBeforeCall = mode === 'reordered' || mode === 'replaced';
    expect(execute, result.workItems[0]?.failureReason).toHaveBeenCalledTimes(rejectedBeforeCall ? 0 : 1);
    expect(JSON.stringify(pi.state.messages)).not.toContain('read_board_attachment');
    expect(JSON.stringify(pi.state.messages)).not.toContain(attachments[0]!.id);
    const restored = await restart().inspectStandaloneRun(definitionId, runId);
    expect(restored).toEqual(result);
    if (mode !== 'all' && mode !== 'exclude') {
      expect(restored.workItems[0]?.failureReason).toContain(mode === 'missing' ? '缺少' : '顺序');
      expect(restored.workItems[1]?.batch).toBeUndefined();
      return;
    }
    const expected = mode === 'all' ? attachments : [attachments[0]!, attachments[4]!];
    expect(restored.workItems[1]?.batch?.items.map(row => row.digest)).toEqual(expected.map(row => row.sha256));
    if (mode === 'exclude') {
      const receipt = restored.operations.find(op => op.batchReceipt)!.batchReceipt!;
      expect(receipt.manifest.exclusions.map(row => row.reason)).toEqual(['内容重复', '内容重复', '非图纸']);
      const file = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json');
      const saved = await readFile(file, 'utf8');
      await writeFile(file, saved.replace('非图纸', '擅改排除原因'));
      await expect(restart().inspectStandaloneRun(definitionId, runId)).rejects.toThrow();
    }
  });

  it('分发仅使用宿主固定的实现，拒绝错名，不让同名会话工具接触输入', async () => {
    const f = await fixture();
    const execute = vi.fn(async (_id: string, parameters: unknown) => ({
      content: [], details: toolDetails(parameters as StandaloneBatchToolParameters),
    }));
    const executionTool = { ...f.pi.tools[0]!, execute };
    expect(() => restart({ ...f.host, executionTool: { ...executionTool, name: 'foreign' } })).toThrow('身份');
    const store = restart({ ...f.host, executionTool });
    executionTool.execute = vi.fn();
    const result = await f.run(store);
    expect(result.workItems[1]?.batch?.items).toHaveLength(20);
    expect(execute).toHaveBeenCalledOnce();
    expect(f.pi.execute).not.toHaveBeenCalled();
    expect(f.pi.seen).toEqual([[toolName]]);
    expect(f.pi.session.getTools()).toEqual(f.pi.tools);
    expect(JSON.stringify(result)).not.toContain('executionTool');
  });

  it('安装后只剩同名普通实现时，在提示和读取前停止', async () => {
    const f = await fixture();
    const executionTool = { ...f.pi.tools[0]!, execute: vi.fn() };
    const store = restart({ ...f.host, executionTool });
    vi.spyOn(f.pi.session, 'setTools').mockImplementationOnce(() => {});
    const result = await f.run(store);
    expect(result.workItems[0]!.failureReason).toContain('执行身份不匹配');
    expect(f.pi.session.prompt).not.toHaveBeenCalled();
    expect(f.listInputs).not.toHaveBeenCalled();
    expect(f.pi.execute).not.toHaveBeenCalled();
    expect(executionTool.execute).not.toHaveBeenCalled();
    expect(f.pi.session.getTools()).toEqual(f.pi.tools);
  });

  it.each(['attachment', 'directory'] as const)('在三步机器验收流程中接纳 %s 的 20 项，保留两条排除原因', async kind => {
    const f = await fixture('auto', kind);
    const result = await f.run();
    const receipt = f.submit.mock.calls[0]![0].batchReceipt!;
    expect(result.workItems.map(i => [i.deliveryId, i.status])).toEqual([
      ['dispatch', 'completed'], ['model', 'running'], ['report', 'pending'],
    ]);
    expect(result.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit', 'materialize']);
    expect(result.revision).toBe(4);
    expect(result.workItems[0]?.machineReceipt?.status).toBe('accepted');
    const evidence = result.workItems[0]!.workerReceipt!;
    expect(evidence.evidenceRef).toBe(`evidence/${receipt.evidenceHash}.md`);
    expect(evidence.evidenceRef).not.toContain(receipt.source.sessionId);
    const target = result.workItems[1]!;
    const batch = target.batch!;
    expect(batch.source).toEqual(receipt.source);
    expect(batch.exclusions.map(e => e.reason)).toEqual(['格式不支持', '重复图纸']);
    expect(batch.items).toHaveLength(20);
    expect(batch.items.map(e => e.digest)).toEqual(names.map((_, i) => sha(`图纸-${i}`)).reverse());
    expect(batch.items.map(e => e.displayName).slice(-2)).toEqual(['01.dwg', '01.dwg']);
    expect(new Set(batch.items.map(e => e.itemId)).size).toBe(20);
    batch.items.forEach((entry, index) => {
      expect(entry).toEqual({
        ...receipt.manifest.entries[index], runId: result.runId, workItemId: target.id,
        itemId: `item-${sha(JSON.stringify([result.runId, target.id, receipt.manifestDigest, entry.sourceKey]))}`,
        ordinal: index + 1, status: 'pending', revision: 0,
      });
    });
    expect(JSON.parse(await readFile(path.join(f.artifacts, 'output/dispatch.json'), 'utf8'))).toEqual(receipt);
    expect(await f.inspect()).toEqual(result);
    expect(await f.run(restart(f.host))).toEqual(result);
    const replay = JSON.parse(JSON.stringify(f.submit.mock.calls[0]![0]));
    expect(await restart(f.host).submitStandaloneDelivery(replay)).toEqual(result);
    expect(f.pi.execute).toHaveBeenCalledOnce();
    expect(f.pi.dispatch).not.toHaveBeenCalled();
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
    const parent = { ...f.target, operationId: 'forbidden', workItemId: target.id };
    await expect(executeStandaloneWorkItem(f.store, parent, root, f.ports)).rejects.toThrow('逐项父任务');
    await expect(f.store.claimStandaloneWorkItem({
      ...parent, payloadHash: 'model', expectedRunRevision: result.revision, expectedWorkItemRevision: 1,
    })).rejects.toThrow('逐项父任务');
    expect(f.ports.resolveIdentity).toHaveBeenCalledOnce();
    await expect(f.run(restart())).rejects.toThrow('不支持');
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});

describe('ACB.8-C2 分发门控', () => {
  it('分发任务失败也可使用通用重试，保持工具授权和操作幂等，不启动逐项执行', async () => {
    const f = await fixture();
    f.ports.resolveIdentity.mockRejectedValueOnce(new Error('助手暂时不可用'));
    const failed = await f.run();
    const dispatcher = failed.workItems[0]!;
    expect(dispatcher.status).toBe('revision');
    const tasks = async () => (await readSupervisorTaskBoard(root, undefined, f.target)).standaloneRuns![0]!.tasks;
    expect((await tasks()).map(t => t.standalone?.canRetry)).toEqual([true, false, false]);
    const command = { ...f.target, workItemId: dispatcher.id, operationId: 'retry-dispatch',
      expectedRunRevision: failed.revision, expectedWorkItemRevision: dispatcher.revision };
    const retry = (input = command) => retryStandaloneTask(f.store, input, root, f.ports);
    await expect(retry({ ...command, expectedRunRevision: failed.revision - 1 })).rejects.toThrow();
    await expect(retry({ ...command, workItemId: failed.workItems[1]!.id })).rejects.toThrow();
    const pi = await f.install(command.operationId);
    const result = await retry();
    expect(result.workItems[0]!.status).toBe('completed');
    expect(result.workItems[1]!.batch!.items.every(row => row.status === 'pending')).toBe(true);
    expect(await retry()).toEqual(result);
    expect((await tasks()).map(t => t.standalone?.canRetry)).toEqual([false, false, false]);
    expect(pi.execute).toHaveBeenCalledOnce();
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
  });

  it.each(['denied', 'empty', 'duplicate', 'text'] as const)('拒绝 %s，整批不登记', async mode => {
    const f = await fixture('auto', 'directory', mode);
    const ledger = await f.run();
    expect(ledger.workItems[0]?.status).toBe('revision');
    expect(ledger.workItems[0]?.failureReason).toMatch(/未获准|回执|没有可执行|重复/);
    expect(ledger.workItems[1]?.batch).toBeUndefined();
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
    if (mode === 'denied' || mode === 'text') expect(f.listInputs).not.toHaveBeenCalled();
  });

  it('仅接纳同进程捕获的本次回执，拒绝 JSON、虚假证据、未授权宿主与过期尝试', async () => {
    const f = await fixture();
    const original = f.store.submitStandaloneDelivery.bind(f.store);
    f.submit.mockImplementationOnce(async input => {
      const before = await readFile(f.file, 'utf8');
      await expect(original({ ...input, batchReceipt: undefined })).rejects.toThrow('可信');
      await expect(original(JSON.parse(JSON.stringify(input)))).rejects.toThrow('可信');
      await expect(original({ ...input, evidenceText: '假证据' })).rejects.toThrow('不一致');
      await expect(original({ ...input, payloadHash: sha('伪造') })).rejects.toThrow();
      const expired = restart(f.host, { clock: () => new Date(Date.now() + 300_001) });
      await expect(expired.submitStandaloneDelivery(input)).rejects.toThrow('不一致');
      await expect(restart({ ...f.host, userId: 'other' }).submitStandaloneDelivery(input)).rejects.toThrow('不一致');
      expect(await readFile(f.file, 'utf8')).toBe(before);
      return original(input);
    });
    expect((await f.run()).workItems[1]?.batch?.items.length).toBe(20);
  });

  it('锁外核对后的清单被替换，锁内拒绝发布', async () => {
    const f = await fixture('mixed');
    const waiting = await f.run();
    const original = await readFile(f.file, 'utf8');
    const sessionId = waiting.workItems[0]!.workerReceipt!.sessionId!;
    const staged = path.join(f.artifacts, '.batch', sessionId, 'output/dispatch.json');
    const lock = new FileCollaborationMutationLock(root);
    const approvalStore = restart(f.host, { mutationLock: {
      async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
        await writeFile(staged, '被替换');
        return lock.withLock(key, operation);
      },
    } });
    await expect(approvalStore.decideStandaloneDelivery(f.decision(waiting))).rejects.toThrow('变更');
    expect(await readFile(f.file, 'utf8')).toBe(original);
    await expect(readFile(path.join(f.artifacts, 'output/dispatch.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['old', 'symlink', 'evidence'] as const)('拒绝 %s 路径或旧文件且不覆盖', async mode => {
    const f = await fixture();
    const outside = path.join(root, randomUUID());
    await mkdir(outside);
    await mkdir(f.artifacts);
    if (mode === 'old') {
      await mkdir(path.join(f.artifacts, 'output'));
      await writeFile(path.join(f.artifacts, 'output/dispatch.json'), '{"entries":[]}');
    } else {
      await symlink(outside, path.join(f.artifacts, mode === 'symlink' ? 'output' : 'evidence'));
    }
    const ledger = await f.run();
    expect(ledger.workItems[0]?.status).toBe('revision');
    expect(ledger.workItems[1]?.batch).toBeUndefined();
    expect(ledger.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'failure']);
    expect(await readdir(outside)).toEqual([]);
    if (mode === 'old') expect(await readFile(path.join(f.artifacts, 'output/dispatch.json'), 'utf8')).toBe('{"entries":[]}');
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
  });
});

describe('ACB.8-C2 人工验收', () => {
  it.each(['human', 'mixed'])('审批前仅持久化工具证据，重启后按原回执批准 %s', async definitionId => {
    const f = await fixture(definitionId);
    const waiting = await f.run();
    expect(waiting.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit']);
    expect(waiting.operations[2]?.batchReceipt).toEqual(f.submit.mock.calls[0]![0].batchReceipt);
    expect(waiting.workItems[0]?.status).toBe('waiting_hitl');
    expect(waiting.workItems[1]?.batch).toBeUndefined();
    expect(await f.run()).toEqual(waiting);
    const approve = f.decision(waiting);
    await expect(f.store.decideStandaloneDelivery({ ...approve, approverName: '其他人' })).rejects.toThrow('审批人');
    await expect(restart({ ...f.host, toolName: 'another' }).decideStandaloneDelivery(approve)).rejects.toThrow('不一致');
    const evidence = path.join(f.artifacts, waiting.workItems[0]!.workerReceipt!.evidenceRef);
    const text = await readFile(evidence, 'utf8');
    await writeFile(evidence, '无关旧证据');
    await expect(f.store.decideStandaloneDelivery(approve)).rejects.toThrow('证据');
    await writeFile(evidence, text);
    const approved = await restart(f.host).decideStandaloneDelivery(approve);
    expect(approved.workItems[1]?.batch?.items).toHaveLength(20);
    expect(approved.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit', 'decision', 'materialize']);
    expect(await f.inspect()).toEqual(approved);
    expect(await restart(f.host).decideStandaloneDelivery(approve)).toEqual(approved);
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it.each(['reject', 'revise'] as const)('决定 %s 不产生子项，拒绝旧尝试与过时审批', async verdict => {
    const f = await fixture('mixed');
    const waiting = await f.run();
    const first = f.submit.mock.calls[0]![0];
    const rejected = await f.store.decideStandaloneDelivery(f.decision(waiting, verdict));
    expect(rejected.workItems[0]?.status).toBe('revision');
    expect(rejected.workItems[1]?.batch).toBeUndefined();
    await expect(f.store.decideStandaloneDelivery(f.decision(waiting))).rejects.toThrow('待人工验收');
    const op = 'retry';
    await f.install(op);
    const second = await executeStandaloneWorkItem(f.store, {
      ...f.target, workItemId: f.item.id, operationId: op,
    }, root, f.ports);
    expect(second.workItems[0]?.workerAttempts).toHaveLength(2);
    expect(second.workItems[1]?.batch).toBeUndefined();
    await expect(f.store.submitStandaloneDelivery(first)).rejects.toThrow('冲突');
    await expect(f.store.decideStandaloneDelivery(f.decision(waiting))).rejects.toThrow('版本');
    const accepted = await f.store.decideStandaloneDelivery(f.decision(second));
    expect(accepted.workItems[1]?.batch?.source.attemptId).toBe(op);
    expect(await f.inspect()).toEqual(accepted);
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
  });
});

type ReplayResult = { pid: number; ledger: StandaloneRunLedger };
async function concurrentReplay(count: number, message: object): Promise<ReplayResult[]> {
  const children = Array.from({ length: count }, () => fork(path.join(__dirname, 'standalone-batch-replay.ts'), {
    execArgv: ['--import', 'tsx'], cwd: path.resolve(__dirname, '../../../../..'),
  }));
  const receive = async () => Promise.all(children.map(async child => {
    const [result] = await once(child, 'message', { signal: AbortSignal.timeout(8000) });
    if (result?.error) throw new Error(String(result.error));
    return result as string | ReplayResult;
  }));
  try {
    expect(await receive()).toEqual(children.map(() => 'ready'));
    for (const command of [message, 'submit', 'approve']) {
      const next = receive();
      children.forEach(child => child.send(command));
      const replies = await next;
      if (command === 'approve') return replies as ReplayResult[];
      expect(replies).toEqual(children.map(() => 'waiting'));
    }
    throw new Error('缺少重放结果');
  } finally {
    children.forEach(child => child.kill());
  }
}

describe('ACB.8-C3 幂等与并发', () => {
  it('驳回后从同批次号重新捕获不同版本，无权替换原清单', async () => {
    const f = await fixture('human');
    const waiting = await f.run();
    await f.store.decideStandaloneDelivery(f.decision(waiting, 'reject'));
    await writeFile(path.join(f.drawings, names[5]!), '另一份图纸');
    const operationId = 'retry-different';
    await f.install(operationId);
    await expect(executeStandaloneWorkItem(f.store, {
      ...f.target, workItemId: f.item.id, operationId,
    }, root, f.ports)).rejects.toThrow('同一批次');
    const failed = await f.inspect();
    expect(failed.workItems[1]?.batch).toBeUndefined();
    expect(failed.operations.filter(op => op.batchReceipt)).toEqual([waiting.operations[2]]);
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
  });

  it('两个独立进程同锁并发提交与批准，重启第三进程重放同一清单，不重复登记或扫描', async () => {
    const f = await fixture('mixed');
    const waiting = await f.run();
    const submit = f.submit.mock.calls[0]![0];
    const message = { root, submit, decision: f.decision(waiting) };
    const concurrent = await concurrentReplay(2, message);
    const frozen = await readFile(f.file, 'utf8');
    const restarted = await concurrentReplay(1, message);
    const results = [...concurrent, ...restarted];
    expect(new Set(results.map(r => r.pid)).size).toBe(3);
    const expected = await f.inspect();
    expect(expected.revision).toBe(5);
    expect(expected.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit', 'decision', 'materialize']);
    expect(expected.workItems[1]?.batch?.items).toHaveLength(20);
    for (const result of results) expect(result.ledger).toEqual(expected);
    const forged = JSON.parse(JSON.stringify(submit));
    forged.batchReceipt.manifest.entries[0].digest = sha('另一张图');
    await expect(restart(f.host).submitStandaloneDelivery(forged)).rejects.toThrow('冲突');
    expect(await readFile(f.file, 'utf8')).toBe(frozen);
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
    expect(f.listInputs).toHaveBeenCalledOnce();
  });
});

describe('ACB.8-C6 账本与文件完整性', () => {
  it('原目录内容增删不触发恢复扫描，绑定和请求摘要不携带清单', async () => {
    const f = await fixture();
    const frozen = await f.run();
    const bytes = await readFile(f.file, 'utf8');
    await rm(path.join(f.drawings, names[0]!));
    await writeFile(path.join(f.drawings, 'new.dwg'), '新图纸');
    expect(await f.inspect()).toEqual(frozen);
    expect(await launchStandaloneBoardRun(restart(f.host), f.request, root, [], capabilities))
      .toEqual({ replayed: true, ledger: frozen });
    expect(await f.run(restart(f.host))).toEqual(frozen);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(await readFile(f.file, 'utf8')).toBe(bytes);
    const index = path.join(root, 'agent-collaborations', '.board-requests', `${f.request.requestId}.json`);
    expect(await readFile(index, 'utf8')).not.toMatch(/batch|manifest|图纸|目录|\.dwg/i);
    expect(await readFile(path.join(path.dirname(f.file), 'binding.json'), 'utf8')).not.toMatch(/entries|exclusions|\.dwg/);
  });

  it('拒绝错误归属、成员增删、顺序、摘要、伪造验收与尝试顺序，绝不重新生成子项', async () => {
    const f = await fixture('mixed');
    const waiting = await f.run();
    const frozen = await f.store.decideStandaloneDelivery(f.decision(waiting));
    const [dispatcher, model, report] = frozen.workItems;
    const batch = model!.batch!;
    const [claim, confirm, submit, decision, materialize] = frozen.operations;
    const first = batch.items[0]!;
    const damaged = [
      ...[{ workItemId: 'other' }, { runId: 'other' }, { ordinal: 2 }, { itemId: 'other' },
        { sourceKey: 'other' }, { digest: sha('other') }, { displayName: 'other' }, { inputRef: 'other' },
        { revision: 1 }, { status: 'completed' }].map(patch => ({ items: [{ ...first, ...patch }, ...batch.items.slice(1)] })),
      { items: batch.items.slice(1) }, { items: [...batch.items, first] }, { items: [...batch.items].reverse() },
      { manifestDigest: sha('other') }, { exclusions: [] }, { source: { ...batch.source, userId: 'other' } },
    ].map(patch => ({ workItems: [dispatcher, { ...model, batch: { ...batch, ...patch } }, report] }));
    for (const patch of [
      ...damaged, { workItems: [dispatcher, { ...model, batch: undefined }, report] },
      { workItems: [dispatcher, model, { ...report, batch }] },
      { workItems: [{ ...dispatcher, approvalReceipt: undefined }, model, report] },
      { workItems: [{ ...dispatcher, machineReceipt: { ...dispatcher!.machineReceipt, status: 'accepted' } }, model, report] },
      { workItems: [{ ...dispatcher, workerReceipt: { ...dispatcher!.workerReceipt, evidenceRef: '../other' } }, model, report] },
      { workItems: [dispatcher, { ...model, execution: { mode: 'forEach', maxConcurrency: 9 } }, report] },
      { operations: [confirm, claim, submit, decision, materialize] },
      { operations: [claim, confirm, submit, materialize, decision] },
      { operations: [claim, confirm, { ...submit, batchReceipt: undefined }, decision, materialize] },
      { operations: [claim, confirm, { ...submit, batchReceipt: { ...submit!.batchReceipt, source: {
        ...submit!.batchReceipt!.source, sessionId: 'another-session',
      } } }, decision, materialize] },
      { operations: [{ ...claim, batchOwner: undefined }, confirm, submit, decision, materialize] },
      { operations: [claim, confirm, { ...submit, payloadHash: 'other' }, decision, materialize] },
      { operations: [claim, confirm, submit, { ...decision, payloadHash: 'forged' }, materialize] },
      { operations: [claim, confirm, submit, decision, { ...materialize, operationId: 'forged' }] },
      { operations: [claim, confirm, submit, decision, materialize, materialize], revision: 6 },
      { operations: [claim, confirm, submit, decision], revision: 4,
        workItems: [dispatcher, { ...model, batch: undefined, revision: 0, status: 'pending' }, report] },
    ]) {
      const raw = JSON.stringify({ ...frozen, ...patch });
      await writeFile(f.file, raw);
      await expect(f.inspect()).rejects.toThrow();
      await expect(f.run()).rejects.toThrow();
      expect(await readFile(f.file, 'utf8')).toBe(raw);
    }
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
    expect(f.listInputs).toHaveBeenCalledOnce();
  });

  it('清单文件、证据文件被替换或丢失时，重启、推进和重放都拒绝', async () => {
    const f = await fixture();
    const result = await f.run();
    const before = await readFile(f.file, 'utf8');
    for (const relative of ['output/dispatch.json', result.workItems[0]!.workerReceipt!.evidenceRef]) {
      const file = path.join(f.artifacts, relative);
      const data = await readFile(file);
      await writeFile(file, '篡改');
      await expect(f.inspect()).rejects.toThrow('证据');
      await expect(f.run()).rejects.toThrow('证据');
      await rm(file);
      await expect(f.store.submitStandaloneDelivery(f.submit.mock.calls[0]![0])).rejects.toThrow('证据');
      await writeFile(file, data);
    }
    expect(await readFile(f.file, 'utf8')).toBe(before);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(f.ports.worker.execute).not.toHaveBeenCalled();
  });
});
