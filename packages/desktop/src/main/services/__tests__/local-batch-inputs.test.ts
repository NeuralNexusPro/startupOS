import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getAgentCollaborationRunDirectory, prepareBoardRunBinding, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { createLocalBatchInputs } from '../local-batch-inputs';

import type { DesktopProofStorage } from '../collaboration-standalone-recovery';
import type {
  StandaloneBatchCandidate, StandaloneBatchGrant, StandaloneBatchScope, StandaloneItemScope,
} from '@originos/core/modules/collaboration-runtime/facade';

const dispatch = 'batch-drawing-dispatch';
const modeler = 'engine-3d';
const agents = [dispatch, modeler, 'batch-model-report'].map(id => ({ id, agentType: 'assistant' as const }));
const definitionId = 'drawings';
const capabilities = { supportsForEach: true };
const signal = new AbortController().signal;
const batchId = 'bm-0123456789abcdef01234567';
const pdf = '%PDF-1.7\n样图';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const hash = (input: unknown): string => sha(JSON.stringify(input));

// Stub only the OS keychain. The binding, request index, input files and encrypted record all use disk.
const storage: DesktopProofStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async text => Buffer.from(Buffer.from(text).toString('base64')),
  decryptStringAsync: async data => ({ result: Buffer.from(data.toString(), 'base64').toString(), shouldReEncrypt: false }),
};
let base: string;
let root: string;
let directory: string;
let confirmDirectory: Mock<[string], Promise<boolean>>;
const host = (store = storage): ReturnType<typeof createLocalBatchInputs> =>
  createLocalBatchInputs({ root, definitionId, confirmDirectory, storage: store, dispatchAgentId: dispatch, itemAgentId: modeler });

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'acb-local-')));
  root = path.join(base, 'data');
  directory = path.join(base, '图纸 01');
  confirmDirectory = vi.fn(async (_directory: string) => true);
  await fs.mkdir(directory);
  const ids = ['dispatch', 'model', 'report'];
  await saveAgentCollaboration({
    id: definitionId, status: 'draft', name: '制图', goal: '建模', finalDeliverable: '报告',
    deliveries: agents.map(({ id: agentId }, i) => ({
      id: ids[i]!, agentId, title: agentId, artifactName: agentId, artifactPath: `output/${ids[i]}.json`,
      dependsOn: i ? [ids[i - 1]!] : [], externalInputs: i ? [] : ['图纸'],
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      requiresHitl: false, notificationConnectorIds: [],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(agents.map(a => a.id)), capabilities);
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

async function request(message = directory): Promise<StandaloneBatchScope> {
  const { binding: { runId } } = await prepareBoardRunBinding({
    definitionId, version: 1, requestId: randomUUID(), message,
  }, root, agents, capabilities);
  return {
    userId: 'default', runId, workItemId: `${runId}:dispatch`, assignedAgentId: dispatch, attemptId: 'dispatch-1',
    claimOperationId: 'dispatch-1', sessionId: `acb-${'a'.repeat(32)}`, toolName: 'dispatch', toolCallId: 'call-1',
  };
}

function item(grant: StandaloneBatchGrant, row: StandaloneBatchCandidate): StandaloneItemScope {
  const { input, batchId, scope: { runId } } = grant;
  const workItemId = `${runId}:model`;
  const sourceKey = hash([input.kind, input.ref, row.inputRef]);
  const manifestDigest = hash({ schemaVersion: 1, batchId, entries: [{ sourceKey, ...row }], exclusions: [] });
  const itemId = `item-${hash([runId, workItemId, manifestDigest, sourceKey])}`;
  return {
    userId: 'default', definitionId, runId, workItemId, itemId, itemRevision: 1, assignedAgentId: modeler,
    attemptId: 'attempt', claimOperationId: 'claim', sessionId: `acb-${'b'.repeat(32)}`, toolName: 'model',
    toolCallId: 'call-2', input, batchId, sourceKey, manifestDigest, inputRef: row.inputRef, digest: row.digest!,
  };
}

async function freeze(scope: StandaloneBatchScope): Promise<{
  grant: StandaloneBatchGrant; rows: readonly StandaloneBatchCandidate[]; first: StandaloneItemScope;
}> {
  const grant = await host().authorizeBatch(scope, signal);
  expect(grant).toBeTruthy();
  const rows = await grant!.listInputs(signal);
  return { grant: grant!, rows, first: item(grant!, rows[0]!) };
}

async function prepareAttachment(): Promise<{
  file: string; engine: string; row: { fileName: string; originalName: string; bytes: number; sha256: string };
  write(changes?: Record<string, unknown>): Promise<void>;
}> {
  const engine = path.join(root, 'agents', modeler);
  const folder = path.join(root, 'agents', dispatch, 'viewer', 'batches');
  await fs.mkdir(engine, { recursive: true });
  await fs.mkdir(folder, { recursive: true });
  const fileName = `${batchId}-001-${sha(pdf).slice(0, 12)}.pdf`;
  const row = {
    id: '001', fileName, originalName: '原图纸.PDF', sessionId: `agent-engine-3d-${batchId}-001`,
    bytes: Buffer.byteLength(pdf), sha256: `sha256:${sha(pdf)}`,
  };
  await fs.writeFile(path.join(engine, fileName), pdf);
  const file = path.join(folder, `${batchId}.json`);
  const write = (changes = {}): Promise<void> => fs.writeFile(file,
    JSON.stringify({ version: '1.0', data: { batchId, items: [{ ...row, ...changes }] } }));
  await write();
  return { file, engine, row, write };
}

describe('本机图纸输入授权', () => {
  it('仅首次列举弹窗，顺序稳定、保留重复候选，重启按原映射逐份核验', async () => {
    await fs.writeFile(path.join(directory, '10.pdf'), pdf);
    await fs.writeFile(path.join(directory, '2.PDF'), pdf);
    await fs.writeFile(path.join(directory, '11.DWG'), 'AC1027drawing');
    await fs.writeFile(path.join(directory, '12.dxf'), '0\r\nSECTION\r\n2\r\nHEADER\r\n');
    await fs.writeFile(path.join(directory, '13.dxf'), 'AutoCAD Binary DXF\r\n');
    const scope = await request(`开始批量建模\n图纸目录：“${directory}”\n要求 保留孔位`);
    const api = host();
    const grant = (await api.authorizeBatch(scope, signal))!;
    expect(confirmDirectory).not.toHaveBeenCalled();
    const [rows, again] = await Promise.all([grant.listInputs(signal), grant.listInputs(signal)]);
    expect(again).toEqual(rows);
    expect(rows.map(r => r.displayName)).toEqual(['2.PDF', '10.pdf', '11.DWG', '12.dxf', '13.dxf']);
    expect(rows.every(r => r.digest && r.inputRef.endsWith(path.extname(r.displayName).toLowerCase()))).toBe(true);
    expect(rows[0]?.digest).toBe(sha(pdf));
    expect(rows[1]?.digest).toBe(sha(pdf));
    expect(new Set(rows.map(r => r.inputRef)).size).toBe(5);
    expect(JSON.stringify({ grant, rows })).not.toContain(directory);
    await fs.writeFile(path.join(directory, '1.pdf'), pdf);
    await fs.unlink(path.join(directory, '10.pdf'));
    const restarted = host();
    const replay = await restarted.authorizeBatch({ ...scope }, signal);
    expect(replay?.input).toEqual(grant.input);
    expect(await replay?.listInputs(signal)).toEqual(rows);
    expect(confirmDirectory.mock.calls).toEqual([[directory]]);
    const first = item(grant, rows[0]!);
    for (const purpose of ['execute', 'submit', 'read'] as const) {
      expect(await restarted.authorizeItem(first, purpose, signal)).toEqual({
        scope: first, inputRoot: directory, relativePath: '2.PDF', inputBytes: Buffer.byteLength(pdf),
      });
    }
    expect(await restarted.displayName(first, signal)).toBe('2.PDF');
    expect(await restarted.authorizeItem(item(grant, rows[1]!), 'execute', signal)).toBeNull();
    await fs.rename(path.join(directory, '1.pdf'), path.join(directory, '2.PDF'));
    expect(await restarted.authorizeItem(first, 'read', signal)).toBeNull();
    await expect(restarted.displayName(first, signal)).rejects.toThrow('未获准');
  });

  it('只读取首层常规图纸，不给伪造文件头、目录、硬链接或软链接签发可用摘要', async () => {
    const outside = path.join(base, 'outside.pdf');
    await fs.writeFile(outside, pdf);
    await fs.link(outside, path.join(directory, 'hard.pdf'));
    await fs.symlink(outside, path.join(directory, 'link.pdf'));
    await fs.mkdir(path.join(directory, 'nested.dwg'));
    await fs.writeFile(path.join(directory, 'nested.dwg', 'deep.pdf'), pdf);
    for (const name of ['a.pdf', '.hidden.pdf', 'bad:name.pdf', 'evil\u202e.pdf', 'b.dxf', 'c.dwg', 'd.txt']) {
      await fs.writeFile(path.join(directory, name), pdf);
    }
    const { rows } = await freeze(await request());
    expect(rows.filter(x => x.digest).map(x => x.displayName)).toEqual(['a.pdf']);
    expect(rows.filter(x => !x.digest).map(x => x.displayName).sort())
      .toEqual(['b.dxf', 'c.dwg', 'hard.pdf', 'link.pdf', 'nested.dwg']);
  });

  it('目录确认被拒绝、取消或目录换位时不生成映射', async () => {
    await fs.writeFile(path.join(directory, 'a.pdf'), pdf);
    const grant = (await host().authorizeBatch(await request(), signal))!;
    confirmDirectory.mockResolvedValueOnce(false);
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    await expect(grant.listInputs(signal)).rejects.toThrow('未获准');
    expect(confirmDirectory).toHaveBeenCalledTimes(1);
    const canceled = (await host().authorizeBatch(await request(), signal))!;
    await expect(canceled.listInputs(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    confirmDirectory.mockImplementationOnce(async () => {
      await fs.rename(directory, `${directory}-old`);
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, 'new.pdf'), pdf);
      return true;
    });
    const swapped = (await host().authorizeBatch(await request(), signal))!;
    await expect(swapped.listInputs(signal)).rejects.toThrow('未获准');
    expect(await fs.readdir(root)).not.toContain('.collaboration-batch-inputs');
  });

  it('拒绝混合来源、相对路径、叙述内路径、应用数据目录、跳转及篡改后的绑定', async () => {
    const link = path.join(base, 'link');
    await fs.symlink(directory, link);
    for (const message of [
      `请使用 ${directory}`, '图纸目录：../图纸', `${directory}\n${batchId}`, `${directory}\n${root}`,
      `${directory}/../图纸 01`, `${directory}/*`, `文件夹：${root}`, '/', link, 'bm-1234', `打开批次 ${batchId}`,
    ]) { expect(await host().authorizeBatch(await request(message), signal)).toBeNull(); }
    const scope = await request();
    const file = path.join(getAgentCollaborationRunDirectory(definitionId, scope.runId, root), 'binding.json');
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(directory, base));
    expect(await host().authorizeBatch(scope, signal)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('冻结后复核分发尝试、建模主体、运行、来源和摘要，安全存储失效时关闭授权', async () => {
    await fs.writeFile(path.join(directory, 'a.pdf'), pdf);
    const scope = await request();
    const { first } = await freeze(scope);
    const api = host();
    for (const changed of [
      { userId: 'guest' }, { assignedAgentId: modeler }, { workItemId: `${scope.runId}:report` },
      { attemptId: 'foreign' }, { toolCallId: 'call-x' }, { sessionId: `acb-${'c'.repeat(32)}` },
    ]) { expect(await api.authorizeBatch({ ...scope, ...changed }, signal)).toBeNull(); }
    const other = await freeze(await request());
    for (const changed of [
      { userId: 'guest' }, { assignedAgentId: dispatch }, { definitionId: 'foreign' }, { runId: other.first.runId },
      { workItemId: scope.workItemId }, { input: other.first.input }, { inputRef: other.first.inputRef },
      { sourceKey: other.first.sourceKey }, { itemId: other.first.itemId }, { manifestDigest: 'a'.repeat(64) },
      { input: { ...first.input, kind: 'attachment' as const } }, { batchId }, { digest: sha('tamper') },
    ]) { expect(await api.authorizeItem({ ...first, ...changed }, 'read', signal)).toBeNull(); }
    const unavailable = host({ ...storage, isAsyncEncryptionAvailable: async () => false });
    expect(await unavailable.authorizeBatch(scope, signal)).toBeNull();
    expect(await unavailable.authorizeItem(first, 'execute', signal)).toBeNull();
    await expect(unavailable.displayName(first, signal)).rejects.toThrow('未获准');
  });

  it('另一运行的完整密文和改名后的映射都不能替代原授权', async () => {
    await fs.writeFile(path.join(directory, 'a.pdf'), pdf);
    const scope = await request();
    const { first } = await freeze(scope);
    const folder = path.join(root, '.collaboration-batch-inputs');
    const [original] = await fs.readdir(folder);
    const file = path.join(folder, original!);
    const { result } = await storage.decryptStringAsync(await fs.readFile(file));
    await fs.writeFile(file, await storage.encryptStringAsync(result.replace('"displayName":"a.pdf"', '"displayName":"b.pdf"')));
    expect(await host().authorizeItem(first, 'execute', signal)).toBeNull();
    await expect(host().displayName(first, signal)).rejects.toThrow('未获准');
    await freeze(await request());
    const foreign = (await fs.readdir(folder)).find(name => name !== original)!;
    await fs.copyFile(path.join(folder, foreign), file);
    expect(await host().authorizeBatch(scope, signal)).toBeNull();
    expect(await host().authorizeItem(first, 'read', signal)).toBeNull();
    expect(confirmDirectory).toHaveBeenCalledTimes(2);
  });

  it('损坏或丢失的安全存储记录不能恢复原授权', async () => {
    await fs.writeFile(path.join(directory, 'a.pdf'), pdf);
    const scope = await request();
    const { first } = await freeze(scope);
    const folder = path.join(root, '.collaboration-batch-inputs');
    const file = path.join(folder, (await fs.readdir(folder))[0]!);
    expect(await fs.readFile(file, 'utf8')).not.toContain(directory);
    await fs.writeFile(file, 'corrupt');
    expect(await host().authorizeBatch(scope, signal)).toBeNull();
    expect(await host().authorizeItem(first, 'read', signal)).toBeNull();
    await fs.unlink(file);
    expect((await host().authorizeBatch(scope, signal))?.input).not.toEqual(first.input);
    expect(await host().authorizeItem(first, 'read', signal)).toBeNull();
    expect(confirmDirectory).toHaveBeenCalledTimes(1);
  });

  it('已准备批次只从分发助手目录读取，建模只获准访问指定副本，重启保留原显示名', async () => {
    const { engine, row, file } = await prepareAttachment();
    const scope = await request(`批次号：${batchId}`);
    const { grant, first } = await freeze(scope);
    expect(grant.input.kind).toBe('attachment');
    expect(grant.batchId).toBe(batchId);
    await fs.rm(file);
    expect((await host().authorizeBatch(scope, signal))?.input).toEqual(grant.input);
    expect(await host().displayName(first, signal)).toBe(row.originalName);
    expect(await host().authorizeItem(first, 'execute', signal)).toEqual({
      scope: first, inputRoot: engine, relativePath: row.fileName, inputBytes: row.bytes,
    });
    await fs.writeFile(path.join(engine, row.fileName), pdf.replace('7', '5'));
    expect(await host().authorizeItem(first, 'submit', signal)).toBeNull();
    expect(confirmDirectory).not.toHaveBeenCalled();
  });

  it('拒绝错序、跨会话、文件名越界、字节数或摘要不符的批次以及链接清单', async () => {
    const { write, file, row } = await prepareAttachment();
    const scope = await request(batchId);
    for (const change of [
      { id: '002' }, { sessionId: 'other' }, { fileName: `../${row.fileName}` }, { originalName: '../a.pdf' },
      { originalName: 'photo.png' }, { originalName: 'a.dwg' }, { bytes: row.bytes + 1 },
      { sha256: row.sha256.slice(0, 19) + 'a'.repeat(52) },
    ]) {
      await write(change);
      const grant = await host().authorizeBatch(scope, signal);
      await expect(grant?.listInputs(signal)).rejects.toThrow('未获准');
    }
    await write();
    await fs.rename(file, `${file}.original`);
    await fs.symlink(`${file}.original`, file);
    const grant = await host().authorizeBatch(scope, signal);
    await expect(grant?.listInputs(signal)).rejects.toThrow('未获准');
    expect(confirmDirectory).not.toHaveBeenCalled();
  });
});

it('C7/C9 binds the frozen V2 authorization to the installed Agent IDs and reader version, preserving V1 identity', async () => {
  await fs.writeFile(path.join(directory, 'first.pdf'), pdf);
  const scope = await request();
  const setup = (sessionTool?: string, itemAgentId = modeler) => createLocalBatchInputs({
    root, definitionId, storage, confirmDirectory, dispatchAgentId: dispatch, itemAgentId, sessionTool,
  });
  const v2 = setup('native-v1');
  const grant = (await v2.authorizeBatch(scope, signal))!;
  const rows = await grant.listInputs(signal);
  const first = item(grant, rows[0]!);
  expect(await setup('native-v1').authorizeItem(first, 'read', signal)).toBeTruthy();
  expect(await setup().authorizeBatch(scope, signal)).toBeNull();
  expect(await setup('native-v2').authorizeItem(first, 'execute', signal)).toBeNull();
  expect(await setup('native-v1', 'different').authorizeBatch(scope, signal)).toBeNull();
  expect(confirmDirectory).toHaveBeenCalledOnce();
});
