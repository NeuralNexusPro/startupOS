import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  boardAttachmentFileName, getAgentCollaborationRunDirectory, publishAgentCollaboration,
  readAgentCollaborationRunBinding, saveAgentCollaboration, stageBoardAttachment,
} from '@originos/core/lib/features/agent-collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFlowBatchInputs, type FlowBatchDirectoryInfo } from '../local-batch-inputs';
import { controlledTools } from './collaboration-batch-tools';

import type { DesktopProofStorage } from '../collaboration-standalone-recovery';
import type {
  CollaborationExecutionStore, StandaloneBatchScope, StandaloneItemScope, StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';

const storage: DesktopProofStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async text => Buffer.from(Buffer.from(text).toString('base64')),
  decryptStringAsync: async data => ({ result: Buffer.from(data.toString(), 'base64').toString(), shouldReEncrypt: false }),
};
const capabilities = { supportsForEach: true };
const signal = new AbortController().signal;
const sessionTool = 'flow-session-v1';
const dispatchTool = 'drawings'; // controlledTools' Pi dispatch tool
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const confirmDirectory = vi.fn(async (_directory: string, _info: FlowBatchDirectoryInfo) => true);
let base: string;
let directory: string;
let root: string;
let api: ReturnType<typeof createFlowBatchInputs>;
let store: CollaborationExecutionStore;
const inputs = (tool = sessionTool, vault = storage) =>
  createFlowBatchInputs({ root, storage: vault, sessionTool: tool, dispatchTool, confirmDirectory });

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'flow-inputs-')));
  root = path.join(base, 'data');
  directory = path.join(base, '文档');
  await fs.mkdir(root);
  await fs.mkdir(directory);
  vi.stubEnv('DATA_ROOT', root);
  confirmDirectory.mockResolvedValue(true);
  api = inputs();
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const contracts = new SolutionExecutionContractStore(root);
  const readSessionResult = async () => null;
  store = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, {
    standaloneBatchHost: { userId: 'default', toolName: dispatchTool, authorize: api.authorizeBatch },
    standaloneItemHost: {
      userId: 'default', toolName: sessionTool, executionMode: 'agent-session-v1',
      readSessionResult, isSessionReader: fn => fn === readSessionResult, authorize: api.authorizeItem,
    },
  });
}, 30000);
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

type Step = [id: string, agent: string, upstream?: string, forEach?: boolean];
async function launch(id: string, message = directory, steps: Step[] = [
  ['list', 'writer'], ['edit', 'writer', 'list', true],
], files?: [name: string, text: string][], dispatchPath?: string) {
  const agents = [...new Set(steps.map(step => step[1]))].map(id => ({ id, agentType: 'assistant' as const }));
  for (const agent of agents) {
    const dir = path.join(root, 'agents', agent.id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\n' + agent.id);
  }
  await saveAgentCollaboration({
    id, name: id, status: 'draft', goal: '校对', finalDeliverable: '文档',
    deliveries: steps.map(([id, agentId, upstream, each]) => ({
      id, agentId, title: id, artifactName: id, artifactPath: id === 'list' && dispatchPath ? dispatchPath : `output/${id}.json`,
      dependsOn: upstream ? [upstream] : [], externalInputs: upstream ? [] : ['文档'],
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      requiresHitl: false, notificationConnectorIds: [],
      ...(each ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
    })),
  }, root);
  await publishAgentCollaboration(id, root, new Set(agents.map(a => a.id)), capabilities);
  const attachments = files && await Promise.all(files.map(([name, text]) =>
    stageBoardAttachment({ definitionId: id, version: 1, name, bytes: Buffer.from(text) }, root)));
  const { launchStandaloneBoardRun } = await import('@originos/core/modules/collaboration-runtime/facade');
  const { ledger } = await launchStandaloneBoardRun(store, {
    definitionId: id, requestId: randomUUID(), version: 1, message, ...(attachments && { attachments }),
  }, root, agents, capabilities);
  return ledger;
}

async function claim(ledger: StandaloneRunLedger, delivery = 'list'): Promise<StandaloneBatchScope> {
  const { runId, scope: { definitionId } } = ledger;
  const item = ledger.workItems.find(entry => entry.deliveryId === delivery)!;
  const workItemId = item.id;
  const claimOperationId = 'dispatch-' + randomUUID();
  const claimed = await store.claimStandaloneWorkItem({
    definitionId, runId, workItemId, operationId: claimOperationId, payloadHash: sha('dispatch'),
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: item.revision,
  });
  const attempt = claimed.workItems.find(entry => entry.id === workItemId)!.workerAttempts!.at(-1)!;
  const sessionId = attempt.expectedSessionId;
  const assignedAgentId = item.assignedAgentId;
  await store.confirmStandaloneWorkerSession({ runId, definitionId, workItemId, claimOperationId, sessionId, assignedAgentId });
  return { userId: 'default', runId, workItemId, assignedAgentId, attemptId: attempt.attemptId,
    claimOperationId, sessionId, toolName: dispatchTool, toolCallId: 'call-1' };
}

// Capture the real manifest via the Pi tool loop. Only the model, tool implementation and OS vault are stand-ins.
async function materialize(ledger: StandaloneRunLedger) {
  const { agentManager } = await import('@originos/core/lib/features/agent/server');
  const { advanceStandaloneBoardRun } = await import('@originos/core/modules/collaboration-runtime/facade');
  const tools = await controlledTools(root, 0);
  vi.spyOn(agentManager, 'getAgent').mockImplementation(tools.getAgent);
  vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(tools.getOrCreateAgent);
  const { runId, scope: { definitionId } } = ledger;
  return advanceStandaloneBoardRun(store, { runId, definitionId }, root, {
    resolveIdentity: async item => ({
      entryId: item.assignedAgentId, entryType: 'agent', agentBaseDir: path.join(root, 'agents', item.assignedAgentId),
    }),
    worker: { execute: async ({ item, artifactRoot }) => {
      await fs.mkdir(path.dirname(path.join(artifactRoot, item.artifactPath!)), { recursive: true });
      await fs.writeFile(path.join(artifactRoot, item.artifactPath!), '准备完毕');
      return { sessionId: 'ordinary', evidenceText: '准备完毕' };
    } },
  });
}

async function itemScopes(ledger: StandaloneRunLedger, delivery = 'edit') {
  const { runId, scope: { definitionId } } = ledger;
  const parent = ledger.workItems.find(item => item.deliveryId === delivery)!;
  const { claims, ports, ledger: next } = await store.claimStandaloneItems({
    runId, definitionId, workItemId: parent.id, expectedRunRevision: ledger.revision,
    expectedWorkItemRevision: parent.revision,
  });
  const batch = next.workItems.find(item => item.id === parent.id)!.batch!;
  const { input, ...dispatch } = batch.source;
  const scopes: StandaloneItemScope[] = [];
  for (const claim of claims) {
    const row = batch.items.find(item => item.itemId === claim.itemId)!;
    const sessionId = row.workerAttempts!.at(-1)!.expectedSessionId;
    await ports.confirmSession(claim, sessionId);
    scopes.push({ ...claim, sessionId, userId: 'default', assignedAgentId: parent.assignedAgentId,
      toolName: sessionTool, executionMode: 'agent-session-v1', toolCallId: 'session-input', input,
      sourceKey: row.sourceKey, inputRef: row.inputRef, digest: row.digest, batchId: batch.batchId,
      manifestDigest: batch.manifestDigest });
  }
  return { scopes, dispatch, batch };
}

describe('ACB5-T2 看板附件输入', () => {
  const first = '%PDF-1.7\n第一份';
  const second = '%PDF-1.7\n第二份';

  async function attached(files: [string, string][]) {
    const id = 'attached';
    const ledger = await launch(id, '按选择顺序校对', undefined, files);
    const binding = await readAgentCollaborationRunBinding(id, ledger.runId, root);
    const inputRoot = path.join(getAgentCollaborationRunDirectory(id, ledger.runId, root), 'inputs');
    const receipts = binding!.boardRequest!.attachments!;
    const paths = receipts.map(receipt => path.join(inputRoot, boardAttachmentFileName(receipt)));
    return { ledger, inputRoot, paths, receipts };
  }

  it('F4 只冻结绑定中的有序附件，同名原件逐项隔离，重启复核版本且不枚举目录', async () => {
    const files: [string, string][] = [['图纸.PDF', first], ['图纸.PDF', second], ['01.txt', '说明']];
    const { ledger, inputRoot, paths, receipts } = await attached(files);
    expect(new Set(paths).size).toBe(3);
    await fs.writeFile(path.join(inputRoot, 'unbound.txt'), '不属于本次选择');
    const open = vi.spyOn(fs, 'opendir');
    const { batch, scopes, dispatch } = await itemScopes(await materialize(ledger));
    expect(batch.source.input.kind).toBe('attachment');
    expect(batch.items.map(row => [row.displayName, row.digest])).toEqual(files.map(([name, text]) => [name, sha(text)]));
    expect(new Set(batch.items.map(row => row.inputRef)).size).toBe(3);
    const reopened = inputs();
    const grant = (await reopened.authorizeBatch(dispatch, signal))!;
    expect(grant.input).toEqual(batch.source.input);
    const listed = await grant.listInputs(signal);
    expect(listed).toEqual(batch.items.map(({ displayName, digest, inputRef }) => ({ displayName, digest, inputRef })));
    expect(JSON.stringify(listed)).not.toContain(inputRoot);
    for (const [index, receipt] of receipts.entries()) {
      expect(JSON.stringify(listed)).not.toContain(receipt.id);
      const item = await reopened.authorizeItem(scopes[index]!, 'execute', signal);
      expect(item).toMatchObject({ inputRoot, relativePath: boardAttachmentFileName(receipt), inputBytes: receipt.size });
      expect(await fs.readFile(path.join(item!.inputRoot, item!.relativePath), 'utf8')).toBe(files[index]![1]);
    }
    const a = scopes[0]!;
    const b = scopes[1]!;
    for (const patch of [
      { inputRef: b.inputRef, digest: b.digest, sourceKey: b.sourceKey }, { sessionId: b.sessionId },
      { itemId: b.itemId }, { input: { ...a.input, kind: 'directory' as const } }, { userId: 'other' },
    ]) expect(await reopened.authorizeItem({ ...a, ...patch }, 'execute', signal)).toBeNull();
    await fs.rename(paths[0]!, paths[0]! + '.old');
    await fs.writeFile(paths[0]!, first);
    for (const purpose of ['execute', 'read', 'submit'] as const) {
      expect(await inputs().authorizeItem(a, purpose, signal)).toBeNull();
    }
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    expect(await reopened.authorizeItem(b, 'execute', signal)).toBeTruthy();
    await fs.rm(path.join(root, '.collaboration-batch-inputs'), { recursive: true });
    expect(await inputs().authorizeBatch(dispatch, signal)).toBeNull();
    expect(await inputs().authorizeItem(b, 'execute', signal)).toBeNull();
    expect(open.mock.calls.some(([dir]) => dir === inputRoot)).toBe(false);
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it.each(['同长换件', '同内容换件', '错误文件头', '截断', '软链接', '硬链接', '丢失'])('F4 冻结前拒绝%s，不留下部分清单', async change => {
    const { ledger, paths } = await attached([['a.pdf', first], ['b.pdf', second]]);
    const grant = (await api.authorizeBatch(await claim(ledger), signal))!;
    const file = paths[1]!;
    if (change === '同长换件') await fs.writeFile(file, first);
    if (change === '同内容换件') {
      await fs.rename(file, file + '.old');
      await fs.writeFile(file, second);
    }
    if (change === '错误文件头') await fs.writeFile(file, second.replace('%PDF-', 'plain'));
    if (change === '截断') await fs.truncate(file, 8);
    if (change === '硬链接') await fs.link(file, path.join(base, 'extra.pdf'));
    if (change === '软链接') {
      await fs.rename(file, path.join(base, 'other.pdf'));
      await fs.symlink(path.join(base, 'other.pdf'), file);
    }
    if (change === '丢失') await fs.unlink(file);
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    expect(await fs.readdir(root)).not.toContain('.collaboration-batch-inputs');
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('F4 伪造文件头或不支持的扩展名在暂存时拒绝', async () => {
    await launch('check-type');
    for (const name of ['伪造.pdf', '无效.exe']) {
      await expect(stageBoardAttachment({
        definitionId: 'check-type', version: 1, name, bytes: Buffer.from('普通文本'),
      }, root)).rejects.toThrow(TypeError);
    }
    expect(await fs.readdir(root)).not.toContain('.collaboration-batch-inputs');
    expect(confirmDirectory).not.toHaveBeenCalled();
  });
});

describe('ACB8-T4 运行绑定的清单输入', () => {
  it('C10 同一宿主按工作项区分复用助手、无汇总、普通步骤和共享清单的多个逐项任务', async () => {
    await fs.writeFile(path.join(directory, 'memo.md'), '原文');
    const a = await itemScopes(await materialize(await launch('proofread')));
    const b = await materialize(await launch('translate', `输入目录：“${directory}”`, [
      ['plan', 'writer'], ['list', 'writer', 'plan'], ['edit', 'writer', 'list', true],
      ['check', 'reviewer', 'list', true], ['summary', 'writer', 'edit'],
    ]));
    const c = await itemScopes(b);
    const d = await itemScopes(await store.inspectStandaloneRun('translate', b.runId), 'check');
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
    expect(confirmDirectory).toHaveBeenLastCalledWith(directory, expect.objectContaining({
      definitionId: 'translate', definitionVersion: 1, runId: b.runId, dispatchAgentId: 'writer',
      itemAgentIds: ['writer', 'reviewer'], maxDepth: 1, maxInputs: 100, maxFileBytes: 32 * 1024 * 1024,
      extensions: expect.arrayContaining(['.md', '.txt', '.csv', '.pdf', '.dwg', '.dxf']),
    }));
    const one = a.scopes[0]!;
    const two = c.scopes[0]!;
    const three = d.scopes[0]!;
    expect(one.input.ref).not.toBe(two.input.ref);
    expect(two.input.ref).toBe(three.input.ref);
    expect(two.itemId).not.toBe(three.itemId);
    for (const scope of [one, two, three]) {
      expect(await api.authorizeItem(scope, 'execute', signal)).toMatchObject({ relativePath: 'memo.md' });
    }
    for (const patch of [
      { definitionId: one.definitionId }, { runId: one.runId }, { assignedAgentId: three.assignedAgentId },
      { workItemId: three.workItemId }, { sessionId: three.sessionId }, { input: one.input },
      { inputRef: one.inputRef }, { itemId: one.itemId }, { toolName: 'legacy' }, { executionMode: undefined },
      { itemRevision: 2 }, { attemptId: 'other' }, { claimOperationId: 'other' }, { userId: 'other' },
      { manifestDigest: sha('forged') }, { digest: sha('forged') },
    ]) expect(await api.authorizeItem({ ...two, ...patch }, 'submit', signal)).toBeNull();
    const missingId = { ...two };
    Reflect.deleteProperty(missingId, 'definitionId');
    expect(await api.authorizeItem(missingId, 'read', signal)).toBeNull();
    expect(await api.authorizeItem(two, 'read', signal)).toBeTruthy();
  });

  it('C10 同一运行的不同清单各自确认并封存，不通过相同助手和目录复用输入', async () => {
    await fs.writeFile(path.join(directory, 'memo.txt'), '第一批');
    const ledger = await launch('separate', directory, [
      ['list', 'writer'], ['list2', 'writer'], ['edit', 'writer', 'list', true], ['check', 'writer', 'list2', true],
    ]);
    const scope = await claim(ledger);
    const other = await claim(await store.inspectStandaloneRun('separate', scope.runId), 'list2');
    const grant = (await api.authorizeBatch(scope, signal))!;
    const next = (await api.authorizeBatch(other, signal))!;
    expect(next.input.ref).not.toBe(grant.input.ref);
    const original = await grant.listInputs(signal);
    await fs.writeFile(path.join(directory, 'memo.txt'), '第二批');
    const changed = await next.listInputs(signal);
    expect(changed[0]!.inputRef).not.toBe(original[0]!.inputRef);
    expect(changed[0]!.digest).toBe(sha('第二批'));
    expect(original[0]!.digest).toBe(sha('第一批'));
    expect(await (await inputs().authorizeBatch(scope, signal))!.listInputs(signal)).toEqual(original);
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
    const folder = path.join(root, '.collaboration-batch-inputs');
    const [left, right] = await fs.readdir(folder);
    const [a, b] = await Promise.all([left!, right!].map(name => fs.readFile(path.join(folder, name))));
    await fs.writeFile(path.join(folder, left!), b!);
    await fs.writeFile(path.join(folder, right!), a!);
    expect(await inputs().authorizeBatch(scope, signal)).toBeNull();
    expect(await inputs().authorizeBatch(other, signal)).toBeNull();
  });

  it('C12 已发出的引用和私有快照必须同时匹配，拒绝同形篡改、撤权和错工具调用', async () => {
    await fs.writeFile(path.join(directory, 'memo.txt'), '原文');
    const { dispatch, scopes } = await itemScopes(await materialize(await launch('tamper')));
    const grant = (await api.authorizeBatch(dispatch, signal))!;
    expect(await api.authorizeBatch({ ...dispatch, toolCallId: 'other' }, signal)).toBeNull();
    const disabled = inputs(sessionTool, { ...storage, isAsyncEncryptionAvailable: async () => false });
    expect(await disabled.authorizeBatch(dispatch, signal)).toBeNull();
    expect(await disabled.authorizeItem(scopes[0]!, 'read', signal)).toBeNull();
    const folder = path.join(root, '.collaboration-batch-inputs');
    const file = path.join(folder, (await fs.readdir(folder))[0]!);
    const { result } = await storage.decryptStringAsync(await fs.readFile(file));
    await fs.writeFile(file, await storage.encryptStringAsync(result.replaceAll('memo.txt', 'fake.txt')));
    expect(await inputs().authorizeBatch(dispatch, signal)).toBeNull();
    expect(await api.authorizeItem(scopes[0]!, 'read', signal)).toBeNull();
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    expect(confirmDirectory).toHaveBeenCalledOnce();
  });

  it('C11 首次列举才确认，同名文档按各自版本授权，重启不重扫或重新申请丢失的凭证', async () => {
    for (const sub of ['A', 'B']) {
      await fs.mkdir(path.join(directory, sub));
      await fs.writeFile(path.join(directory, sub, '01.txt'), sub);
    }
    const { scopes, dispatch, batch } = await itemScopes(await materialize(await launch('docs')));
    const [a, b] = scopes;
    expect(scopes.map(row => row.digest)).toEqual([sha('A'), sha('B')]);
    expect(a!.inputRef).not.toBe(b!.inputRef);
    const reopened = inputs();
    await fs.writeFile(path.join(directory, 'added.txt'), '新文档');
    const replay = await reopened.authorizeBatch(dispatch, signal);
    expect(replay?.input).toEqual(batch.source.input);
    expect(await replay?.listInputs(signal)).toHaveLength(2);
    expect(batch.items.map(row => row.displayName)).toEqual(['01.txt', '01.txt']);
    expect(await reopened.authorizeItem(b!, 'execute', signal)).toMatchObject({ relativePath: 'B/01.txt' });
    expect(await reopened.authorizeItem({ ...a!, inputRef: b!.inputRef, digest: b!.digest }, 'read', signal)).toBeNull();
    await fs.rename(path.join(directory, 'A/01.txt'), path.join(directory, 'old'));
    await fs.writeFile(path.join(directory, 'A/01.txt'), 'A');
    expect(await reopened.authorizeItem(a!, 'submit', signal)).toBeNull();
    expect(await reopened.authorizeItem(b!, 'read', signal)).toBeTruthy();
    expect(await inputs('new-reader').authorizeBatch(dispatch, signal)).toBeNull();
    expect(await inputs('new-reader').authorizeItem(b!, 'read', signal)).toBeNull();
    await fs.rm(path.join(root, '.collaboration-batch-inputs'), { recursive: true });
    expect(await inputs().authorizeBatch(dispatch, signal)).toBeNull();
    expect(await inputs().authorizeItem(b!, 'execute', signal)).toBeNull();
    await expect(replay!.listInputs(signal)).rejects.toThrow('未获准');
    expect(confirmDirectory).toHaveBeenCalledOnce();
  });

  it('C11 同一目录另一次请求仍需确认，拒绝后不影响原运行', async () => {
    await fs.writeFile(path.join(directory, 'a.txt'), '原文');
    const initial = await launch('repeat');
    const { scopes } = await itemScopes(await materialize(initial));
    const { launchStandaloneBoardRun } = await import('@originos/core/modules/collaboration-runtime/facade');
    const next = await launchStandaloneBoardRun(store, {
      definitionId: initial.scope.definitionId, version: 1, requestId: randomUUID(), message: directory,
    }, root, [{ id: 'writer', agentType: 'assistant' }], capabilities);
    confirmDirectory.mockResolvedValueOnce(false);
    const grant = (await api.authorizeBatch(await claim(next.ledger), signal))!;
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    expect(await api.authorizeItem(scopes[0]!, 'execute', signal)).toMatchObject({ relativePath: 'a.txt' });
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
  });

  it('C11 拒绝前不列举，取消、拒绝和目录换位不能创建权限', async () => {
    await fs.writeFile(path.join(directory, 'ok.txt'), '内容');
    const opendir = vi.spyOn(fs, 'opendir');
    const grant = await api.authorizeBatch(await claim(await launch('reject')), signal);
    expect(grant).toBeTruthy();
    expect(confirmDirectory).not.toHaveBeenCalled();
    confirmDirectory.mockResolvedValueOnce(false);
    await expect(grant!.listInputs(signal)).rejects.toThrow('未获准');
    await expect(grant!.listInputs(signal)).rejects.toThrow('未获准');
    const swap = await api.authorizeBatch(await claim(await launch('swap')), signal);
    confirmDirectory.mockImplementationOnce(async () => {
      await fs.rename(directory, directory + '-old');
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, 'ok.txt'), '新内容');
      return true;
    });
    await expect(swap!.listInputs(signal)).rejects.toThrow('未获准');
    const cancel = await api.authorizeBatch(await claim(await launch('cancel')), signal);
    await expect(cancel!.listInputs(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(opendir.mock.calls.some(([dir]) => dir === directory)).toBe(false);
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
  });

  it('C11 只接收有界普通文件，拒绝敏感、隐藏、可执行、空文件、超限、链接和伪造文件头', async () => {
    for (const [file, text] of Object.entries({
      'a.txt': '正文', 'b.CSV': '表头,值', 'c.md': '# 报告', 'd.pdf': '%PDF-1.7', 'e.dwg': 'AC1027',
      'f.dxf': '0\nSECTION\n', 'bad.dxf': 'none', 'bad.dwg': 'none', 'bad.pdf': 'none', 'empty.txt': '',
      'secret.txt': 'secret', 'credentials.json': '{}', 'id_rsa.txt': 'private', 'notes.sh.txt': 'shell',
      '.hidden.md': 'hidden', 'go.txt': '#!/bin/sh\nexit 1', 'e.exe': 'MZ', 'binary.txt': '\0',
      'x.txt': 'exec', 'bad\u202efile.md': 'rtl', '密钥.txt': 'x', 'private.md': '-----BEGIN PRIVATE KEY-----',
    })) await fs.writeFile(path.join(directory, file), text);
    await fs.chmod(path.join(directory, 'x.txt'), 0o755);
    await fs.writeFile(path.join(directory, 'big.txt'), 'x');
    await fs.truncate(path.join(directory, 'big.txt'), 32 * 1024 * 1024 + 1);
    for (const sub of ['.hide', 'A/B', 'secrets']) {
      await fs.mkdir(path.join(directory, sub), { recursive: true });
      await fs.writeFile(path.join(directory, sub, 'hidden.txt'), 'hidden');
    }
    await fs.writeFile(path.join(base, 'outside.txt'), 'outside');
    await fs.symlink(base, path.join(directory, 'link'));
    await fs.symlink(path.join(base, 'outside.txt'), path.join(directory, 'sym.txt'));
    await fs.link(path.join(base, 'outside.txt'), path.join(directory, 'hard.txt'));
    const grant = await api.authorizeBatch(await claim(await launch('bounded')), signal);
    const [rows, again] = await Promise.all([grant!.listInputs(signal), grant!.listInputs(signal)]);
    expect(rows).toEqual(again);
    expect(rows.filter(row => row.digest).map(row => row.displayName))
      .toEqual(['a.txt', 'b.CSV', 'c.md', 'd.pdf', 'e.dwg', 'f.dxf']);
    expect(JSON.stringify(rows)).not.toMatch(/secret|credentials|id_rsa|\.hidden|outside|\.sh|密钥|\.exe|sym\.txt|hard\.txt/);
    expect(confirmDirectory).toHaveBeenCalledOnce();
  });

  it('C11 全部目录合计最多 100 项，超限不保存部分清单', async () => {
    await Promise.all(Array.from({ length: 101 }, (_, i) => fs.writeFile(path.join(directory, i + '.txt'), 'ok')));
    const grant = await api.authorizeBatch(await claim(await launch('too-many')), signal);
    await expect(grant!.listInputs(signal)).rejects.toThrow('未获准');
    expect(await fs.readdir(root)).not.toContain('.collaboration-batch-inputs');
  });

  it('C10/C12 按请求号精确核对索引、发布计划、助手、会话和工具，不从磁盘猜测', async () => {
    const scope = await claim(await launch('checked'));
    for (const patch of [
      { workItemId: scope.runId + ':edit' }, { assignedAgentId: 'other' }, { userId: 'other' },
      { runId: scope.runId + '-other' }, { toolName: 'legacy' }, { attemptId: 'bad' },
      { claimOperationId: 'other' }, { sessionId: 'acb-' + 'f'.repeat(32) },
    ]) expect(await api.authorizeBatch({ ...scope, ...patch }, signal)).toBeNull();
    const file = path.join(getAgentCollaborationRunDirectory('checked', scope.runId, root), 'binding.json');
    const original = await fs.readFile(file, 'utf8');
    const grant = await api.authorizeBatch(scope, signal);
    await fs.writeFile(file, original.replace('"maxConcurrency": 4', '"maxConcurrency": 3'));
    expect(await api.authorizeBatch(scope, signal)).toBeNull();
    await expect(grant!.listInputs(signal)).rejects.toThrow('未获准');
    await fs.writeFile(file, original);
    await fs.unlink(path.join(root, 'agent-collaborations', '.board-requests', scope.runId.slice('run-board-'.length) + '.json'));
    expect(await api.authorizeBatch(scope, signal)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('C12 保留原短批次协议，只允许已登记助手的对应文件和会话', async () => {
    const batchId = 'bm-0123456789abcdef01234567';
    const ledger = await launch('cad', '批次号：' + batchId, [['list', 'sorter'], ['edit', 'drafter', 'list', true]]);
    const body = '%PDF-1.7';
    const fileName = `${batchId}-001-${sha(body).slice(0, 12)}.pdf`;
    const originalName = '图纸.PDF';
    const data = { batchId, items: [{ id: '001', originalName, fileName, bytes: body.length,
      sha256: 'sha256:' + sha(body), sessionId: `agent-drafter-${batchId}-001` }] };
    const folder = path.join(root, 'agents/sorter/viewer/batches');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(root, 'agents/drafter', fileName), body);
    const metadata = path.join(folder, batchId + '.json');
    await fs.writeFile(metadata, JSON.stringify({ data }));
    const scope = await claim(ledger);
    const first = data.items[0]!;
    for (const change of [
      { id: '002' }, { sessionId: 'other' }, { fileName: '../' + fileName }, { originalName: '../a.pdf' },
      { originalName: 'photo.png' }, { originalName: 'a.dwg' }, { bytes: first.bytes + 1 },
      { sha256: first.sha256.slice(0, 19) + 'a'.repeat(52) },
    ]) {
      await fs.writeFile(metadata, JSON.stringify({ data: { batchId, items: [{ ...first, ...change }] } }));
      const grant = (await api.authorizeBatch(scope, signal))!;
      await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    }
    await fs.writeFile(metadata, JSON.stringify({ data }));
    await fs.rename(metadata, metadata + '.original');
    await fs.symlink(metadata + '.original', metadata);
    const linked = (await api.authorizeBatch(scope, signal))!;
    await expect(linked.listInputs(signal)).rejects.toThrow('未获准');
    await fs.unlink(metadata);
    await fs.rename(metadata + '.original', metadata);
    const second = await launch('cad-copy', batchId, [['list', 'sorter'], ['edit', 'drafter', 'list', true]]);
    const { scopes, batch } = await itemScopes(await materialize(second));
    await fs.unlink(metadata);
    expect(await inputs().authorizeItem(scopes[0]!, 'execute', signal)).toMatchObject({ relativePath: fileName });
    expect(batch.items[0]!.displayName).toBe(originalName);
    await fs.writeFile(path.join(root, 'agents/drafter', fileName), '%PDF-1.6');
    expect(await inputs().authorizeItem(scopes[0]!, 'submit', signal)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('C11 不从混合来源、相对路径、叙述或应用数据目录推断权限', async () => {
    const link = path.join(base, 'link');
    await fs.symlink(directory, link);
    for (const [i, message] of [
      `请使用 ${directory}`, '目录：../文档', `${directory}\nbm-0123456789abcdef01234567`, `${directory}\n${root}`,
      `${directory}/../文档`, `${directory}/*`, `文件夹：${root}`, '/', link, 'bm-1234', '打开批次 bm-0123456789abcdef01234567',
    ].entries()) {
      expect(await api.authorizeBatch(await claim(await launch('invalid-' + i, message)), signal)).toBeNull();
    }
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('C11 同内容文件按自然顺序列举，保留各自的引用并隐藏目录', async () => {
    for (const file of ['10.pdf', '2.PDF']) await fs.writeFile(path.join(directory, file), '%PDF-1.7');
    await fs.writeFile(path.join(directory, '12.dxf'), 'AutoCAD Binary DXF\r\n');
    const scope = await claim(await launch('ordered', `开始批量处理\n图纸目录：“${directory}”`));
    const grant = (await api.authorizeBatch(scope, signal))!;
    const rows = await grant.listInputs(signal);
    expect(rows.map(row => row.displayName)).toEqual(['2.PDF', '10.pdf', '12.dxf']);
    expect(rows[0]!.digest).toBe(rows[1]!.digest);
    expect(new Set(rows.map(row => row.inputRef)).size).toBe(3);
    expect(JSON.stringify({ grant, rows })).not.toContain(directory);
    expect(confirmDirectory).toHaveBeenCalledOnce();
  });

  it('C12 不接管旧的目录凭证，安全存储失效时也不创建或扩大授权', async () => {
    const scope = await claim(await launch('legacy'));
    const folder = path.join(root, '.collaboration-batch-inputs');
    await fs.mkdir(folder);
    const file = path.join(folder, sha(JSON.stringify(['desktop-batch-inputs-v1', root, 'default', 'legacy', scope.runId])));
    const old = await storage.encryptStringAsync(JSON.stringify({
      binding: sha('previous installation'), attempt: sha('dispatch'), ref: randomUUID(),
      rows: [{ fileName: 'a.pdf', displayName: 'a.pdf', verified: { bytes: 8, digest: sha('%PDF-1.7'), version: sha('old') } }],
    }));
    await fs.writeFile(file, old);
    expect(await api.authorizeBatch(scope, signal)).toBeNull();
    expect(await fs.readFile(file)).toEqual(old);
    const unavailable = inputs(sessionTool, { ...storage, isAsyncEncryptionAvailable: async () => false });
    expect(await unavailable.authorizeBatch(await claim(await launch('unavailable')), signal)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });
});

describe('ACB8-T5 桌面路径交付授权', () => {
  // Publish and confirm a real board dispatch. Supply the post-acceptance rows at the reader
  // boundary so these tests cover authorization independently of the upstream model loop.
  async function delivered(template: string, names: string[]) {
    const { CollaborationExecutionStore, openPathBatchDirectory, capturePathBatch } =
      await import('@originos/core/modules/collaboration-runtime/facade');
    const initial = await launch('author', directory, [['list', 'writer'], ['edit', 'reader', 'list', true]], undefined, template);
    const claimScope = await claim(initial);
    const dispatch = { ...claimScope, toolCallId: `paths-${claimScope.sessionId}` };
    expect(await api.authorizeBatch(claimScope, signal)).toBeNull();
    expect(await api.authorizeBatch(dispatch, signal)).toBeNull();
    const { runId, scope: { definitionId } } = initial;
    const artifacts = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'artifacts');
    const output = await openPathBatchDirectory(artifacts, dispatch.sessionId);
    for (const name of names) {
      await fs.mkdir(path.dirname(path.join(output, name)), { recursive: true });
      await fs.writeFile(path.join(output, name), name);
    }
    const receipt = await capturePathBatch(artifacts, template, dispatch, signal);
    const { manifest, manifestDigest, source } = receipt;
    const { binding, ledger } = await store.inspectStandaloneRunWithBinding(definitionId, runId, 'current');
    const [upstream, parent] = ledger.workItems;
    const workItemId = parent!.id;
    const submissionId = `${dispatch.claimOperationId}:submit`;
    const now = new Date().toISOString();
    const scopes = manifest.entries.map(({ sourceKey, inputRef, digest }, i): StandaloneItemScope => ({
      userId: 'default', definitionId, runId, workItemId, assignedAgentId: parent!.assignedAgentId,
      itemId: `item-${sha(JSON.stringify([runId, workItemId, manifestDigest, sourceKey]))}`,
      claimOperationId: `child-claim-${i}`, attemptId: `attempt-${i}`, itemRevision: 1,
      sessionId: `acb-${sha(`child-${i}`).slice(0, 32)}`, toolName: sessionTool, toolCallId: 'session-input',
      executionMode: 'agent-session-v1', input: source.input, batchId: manifest.batchId, manifestDigest, sourceKey, inputRef, digest,
    }));
    const accepted: StandaloneRunLedger = {
      ...ledger,
      operations: [...ledger.operations, {
        operationId: submissionId, kind: 'submit', workItemId: upstream!.id, batchReceipt: receipt,
        payloadHash: receipt.evidenceHash, recordedAt: now,
      }],
      workItems: [{
        ...upstream!, status: 'completed', machineReceipt: { operationId: submissionId, checkedAt: now, status: 'accepted' },
      }, {
        ...parent!, status: 'running', batch: {
          submissionId, schemaVersion: 1, manifestDigest, source, batchId: manifest.batchId, exclusions: [],
          items: scopes.map((scope, i) => ({
            ...manifest.entries[i]!, itemId: scope.itemId, runId, workItemId, ordinal: i + 1, revision: 1, status: 'running',
            workerAttempts: [{
              itemId: scope.itemId, itemRevision: 1, attemptId: scope.attemptId, claimOperationId: scope.claimOperationId,
              assignedAgentId: scope.assignedAgentId, expectedSessionId: scope.sessionId, confirmedAt: now, claimedAt: now,
              toolName: sessionTool, executionMode: 'agent-session-v1', ownerId: 'host',
              leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
            }],
          })),
        },
      }],
    };
    const reader = vi.spyOn(CollaborationExecutionStore.prototype, 'inspectStandaloneRunWithBinding')
      .mockResolvedValue({ binding, ledger: accepted });
    return { dispatch, scopes, output, reader, binding, ledger: accepted, receipt };
  }

  it('只按冻结顺序重放，不枚举消息目录，不要求旧批次、图纸格式或专用模块', async () => {
    const names = ['parts/10.custom', 'parts/02.custom'];
    const { dispatch, scopes, output, receipt, reader, binding, ledger } = await delivered('parts/${index}.custom', names);
    await fs.writeFile(path.join(output, 'parts/03.custom'), 'added');
    const enumerate = vi.spyOn(fs, 'opendir');
    const service = inputs();
    const grant = (await service.authorizeBatch(dispatch, signal))!;
    expect(grant.input).toEqual(receipt.source.input);
    const listed = await grant.listInputs(signal);
    expect(listed.map(row => row.displayName)).toEqual(['02.custom', '10.custom']);
    expect(JSON.stringify(listed)).not.toContain(root);
    expect(await service.authorizeItem(scopes[0]!, 'execute', signal)).toMatchObject({
      inputRoot: path.join(output, 'parts'), primaryName: '02.custom', relativePath: '02.custom', inputBytes: names[1]!.length,
    });
    expect(await service.authorizeBatch({ ...dispatch, toolCallId: 'other' }, signal)).toBeNull();
    expect(await service.authorizeBatch({ ...dispatch, userId: 'other' }, signal)).toBeNull();
    expect(await inputs('other').authorizeBatch(dispatch, signal)).toBeNull();
    expect(await inputs('other').authorizeItem(scopes[0]!, 'read', signal)).toBeNull();
    expect(await inputs(sessionTool, { ...storage, isAsyncEncryptionAvailable: async () => false })
      .authorizeBatch(dispatch, signal)).toBeNull();
    expect(enumerate).not.toHaveBeenCalled();
    expect(confirmDirectory).not.toHaveBeenCalled();
    reader.mockResolvedValue({ binding, ledger: {
      ...ledger, workItems: [{ ...ledger.workItems[0]!, artifactPath: 'parts/0${index}.custom' }, ledger.workItems[1]!],
    } });
    expect(await service.authorizeBatch(dispatch, signal)).toBeNull();
    await expect(grant.listInputs(signal)).rejects.toThrow();
    expect(await service.authorizeItem(scopes[0]!, 'submit', signal)).toBeNull();
  });

  it('目录组只给已确认的对应子项，成员替换后撤销批次及各用途授权', async () => {
    const { dispatch, scopes, output } = await delivered('models/${index}/', ['models/1/a', 'models/1/b', 'models/2/a']);
    const a = scopes[0]!;
    const b = scopes[1]!;
    const grant = (await api.authorizeBatch(dispatch, signal))!;
    const item = await inputs().authorizeItem(a, 'execute', signal);
    expect(item).toMatchObject({
      inputRoot: path.join(output, 'models/1'), primaryName: 'a', relativePath: 'a',
      additionalFiles: [{ relativePath: 'b', displayName: 'b', bytes: 10, digest: sha('models/1/b') }],
    });
    expect((await api.authorizeItem(b, 'execute', signal))!.additionalFiles).toBeUndefined();
    for (const patch of [
      { itemId: b.itemId }, { sessionId: b.sessionId }, { claimOperationId: b.claimOperationId },
      { userId: 'other' }, { assignedAgentId: 'writer' }, { executionMode: undefined },
      { sourceKey: b.sourceKey, digest: b.digest, inputRef: b.inputRef }, { manifestDigest: sha('wrong') },
    ]) { expect(await api.authorizeItem({ ...a, ...patch }, 'execute', signal)).toBeNull(); }
    const extra = path.join(output, 'models/1/b');
    await fs.rename(extra, `${extra}.original`);
    await fs.writeFile(extra, 'models/1/b');
    for (const purpose of ['execute', 'read', 'submit'] as const) {
      expect(await inputs().authorizeItem(a, purpose, signal)).toBeNull();
    }
    expect(await inputs().authorizeBatch(dispatch, signal)).toBeNull();
    await expect(grant.listInputs(signal)).rejects.toThrow();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('已验收后缺少一组的辅助文件只阻止该项授权和整批重放，其他组仍可独立读取', async () => {
    const { dispatch, scopes, output } = await delivered('交付-${index}/', [
      '交付-2/a', '交付-2/sub/extra', '交付-10/a', '交付-10/sub/extra',
    ]);
    const batch = (await api.authorizeBatch(dispatch, signal))!;
    await fs.unlink(path.join(output, '交付-2/sub/extra'));
    const service = inputs();
    for (const purpose of ['execute', 'submit', 'read'] as const) {
      expect(await service.authorizeItem(scopes[0]!, purpose, signal)).toBeNull();
      const grant = await service.authorizeItem(scopes[1]!, purpose, signal);
      expect(grant).toMatchObject({
        scope: scopes[1], inputRoot: path.join(output, '交付-10'), relativePath: 'a',
        additionalFiles: [{ relativePath: 'sub/extra', digest: sha('交付-10/sub/extra') }],
      });
      expect(await fs.readFile(path.join(grant!.inputRoot, grant!.additionalFiles![0]!.relativePath), 'utf8'))
        .toBe('交付-10/sub/extra');
    }
    expect(await service.authorizeBatch(dispatch, signal)).toBeNull();
    await expect(batch.listInputs(signal)).rejects.toThrow();
  });
});
