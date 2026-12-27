// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  boardAttachmentFileName, boardAttachmentsSchema, boardRequestDigest, BoardRequestConflictError,
  getAgentCollaborationRunDirectory, normalizeBoardRequest, openBoardWorkerInputs, prepareBoardRunBinding,
  publishAgentCollaboration, readAgentCollaborationRunBinding, readBoardRequestIndex, reviseAgentCollaboration,
  saveAgentCollaboration, stageBoardAttachment, type BoardAttachment, type BoardLaunchRequest,
} from '..';

const agents = [{ id: 'worker', agentType: 'assistant' }] as const;
const caps = { supportsForEach: true };
const ids = new Set(['worker']);
const target = { definitionId: 'writing', version: 1 };
const hash = (content: string) => createHash('sha256').update(content).digest('hex');
let root: string;
let uploads: string;
let request: BoardLaunchRequest;
const prepare = (input: BoardLaunchRequest) => prepareBoardRunBinding(input, root, agents, caps);
function stage(name = '图纸.PDF', content = '%PDF-1', definitionId = target.definitionId) {
  return stageBoardAttachment({ ...target, definitionId, name, bytes: Buffer.from(content) }, root);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-attachments-'));
  uploads = path.join(root, 'agent-collaborations', '.board-uploads');
  request = { ...target, requestId: randomUUID(), message: '请处理所附的 2 个文件。' };
  for (const id of [target.definitionId, 'batch']) {
    const step = {
      id: 'first', title: '整理', agentId: 'worker', artifactName: '提纲', externalInputs: ['文件'], dependsOn: [],
      criteria: [{ id: 'review', check: 'human' as const, description: '准确' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    };
    await saveAgentCollaboration({
      id, name: '整理资料', goal: '整理', finalDeliverable: '记录', status: 'draft',
      deliveries: [step, { ...step, id: 'next', artifactName: '记录', dependsOn: ['first'],
        ...(id === 'batch' ? { execution: { mode: 'forEach' as const, maxConcurrency: 1 } } : {}) }],
    }, root);
    await publishAgentCollaboration(id, root, ids, caps);
  }
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

describe('ACB5-T2 F3 看板受控上传', () => {
  it('只接纳正字节、合法名称与回执，保留旧摘要及不带附件的输入语义', async () => {
    const receipt = await stage();
    expect(receipt).toStrictEqual({ id: expect.any(String), name: '图纸.PDF', size: 6, sha256: hash('%PDF-1') });
    expect(boardAttachmentFileName(receipt)).toBe(receipt.id + '.pdf');
    const many = Array.from({ length: 100 }, () => ({ ...receipt, id: randomUUID(), size: 32 * 1024 * 1024 }));
    expect(boardAttachmentsSchema.safeParse(many).success).toBe(true);
    for (const attachments of [[], null, [...many, receipt], [receipt, receipt], [{ ...receipt, path: '/tmp/fake' }],
      [{ ...receipt, id: '../bad' }], [{ ...receipt, size: 0 }], [{ ...receipt, sha256: receipt.sha256.toUpperCase() }]]) {
      expect(boardAttachmentsSchema.safeParse(attachments).success).toBe(false);
    }
    expect(() => boardAttachmentFileName({ ...receipt, name: '../bad.pdf' })).toThrow(TypeError);
    expect(boardRequestDigest(request)).toBe(hash(JSON.stringify([request.requestId, 'writing', 1, request.message])));
    expect(normalizeBoardRequest(request)).toStrictEqual(request);
    for (const message of ['目录：“/tmp/input”', '/tmp/work', '输入目录: C:\\input', '批次号：bm-' + 'a'.repeat(24),
      'bm-' + 'a'.repeat(24)]) {
      await expect(prepare({ ...request, message, attachments: [receipt] })).rejects.toThrow('附件不能与输入目录或批次号同时使用');
      expect(normalizeBoardRequest({ ...request, message }).message).toBe(message);
    }
    expect(await readBoardRequestIndex(request.requestId, root)).toBeNull();
    for (const name of ['../a.pdf', '.hidden.pdf', 'dir\\a.pdf', 'a\n.pdf', '图纸\u202e.pdf', 'a.exe']) {
      await expect(stage(name)).rejects.toThrow(TypeError);
    }
    await expect(stage('a.pdf', '')).rejects.toThrow(TypeError);
    await expect(stage('a.pdf', 'text')).rejects.toThrow(TypeError);
    await expect(stage('a.pdf', '%PDF-1', 'unpublished')).rejects.toThrow(TypeError);
    await expect(stageBoardAttachment({ ...target, name: 'large.txt', bytes: new Uint8Array(32 * 1024 * 1024 + 1) }, root))
      .rejects.toThrow(TypeError);
  });

  it('按发布类型检查格式、图纸文件头和批量文本边界', async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(await stageBoardAttachment({ ...target, name: 'photo.png', bytes: png }, root)).toMatchObject({ size: 8 });
    await expect(stageBoardAttachment({ definitionId: 'batch', version: 1, name: 'photo.png', bytes: png }, root))
      .rejects.toThrow(TypeError);
    for (const [name, data] of [['01.dwg', 'AC1020'], ['02.dxf', '0\nSECTION\n'], ['03.pdf', '%PDF-2'],
      ['04.jsonl', '{}'], ['说明.txt', '说明']]) {
      expect(await stage(name, data, 'batch')).toMatchObject({ name });
    }
    for (const [name, data] of [['a.dwg', 'bad'], ['a.dxf', 'bad'], ['说明.txt', '#!/bin/sh'],
      ['notes.md', 'token: private'], ['config.json', '{}'], ['note.txt', 'a\0b']]) {
      await expect(stage(name, data, 'batch')).rejects.toThrow(TypeError);
    }
  });

  it('拒绝伪造和跨目标或版本引用，整批失败不预留请求', async () => {
    const receipt = await stage();
    const other = await stage('图纸.PDF', '%PDF-1', 'batch');
    await reviseAgentCollaboration('writing', root);
    await publishAgentCollaboration('writing', root, ids);
    for (const attachment of [other, { ...receipt, name: '改名.pdf' }, { ...receipt, id: randomUUID() },
      { ...receipt, sha256: hash('another') }, { ...receipt, size: 9 }]) {
      await expect(prepare({ ...request, attachments: [await stage(), attachment] })).rejects.toThrow(TypeError);
    }
    await expect(prepare({ ...request, version: 2, attachments: [receipt] })).rejects.toThrow(TypeError);
    expect(await readBoardRequestIndex(request.requestId, root)).toBeNull();
    expect(await readdir(path.join(root, 'agent-collaborations', 'writing', 'runs'))).toEqual([]);
    expect((await prepare({ ...request, attachments: [receipt] })).replayed).toBe(false);
  });

  it.each(['file', 'folder', 'link', 'replace', 'same bytes', 'runs'])('拒绝暂存或目标路径变更 %s', async change => {
    const receipt = await stage();
    const folder = path.join(uploads, receipt.id);
    const file = path.join(folder, boardAttachmentFileName(receipt));
    if (change === 'file' || change === 'folder') {
      const origin = change === 'file' ? file : folder;
      await rename(origin, origin + '.moved');
      await symlink(origin + '.moved', origin);
    } else if (change === 'link') await link(file, path.join(root, 'link'));
    else if (change === 'runs') {
      await mkdir(path.join(root, 'outside'));
      await symlink(path.join(root, 'outside'), path.join(root, 'agent-collaborations', 'writing', 'runs'));
    } else {
      await rename(file, file + '.moved');
      await writeFile(file, change === 'replace' ? '%PDF-2' : '%PDF-1');
    }
    await expect(prepare({ ...request, attachments: [receipt] })).rejects.toThrow(TypeError);
    expect(await readBoardRequestIndex(request.requestId, root)).toBeNull();
    if (change === 'runs') expect(await readdir(path.join(root, 'outside'))).toEqual([]);
  });
});

describe('ACB8-T5 编号路径与固定目录的附件授权', () => {
  const sourceText = '请按下列文字写作\n输入目录：“/原始资料”\n批次号：bm-0123456789abcdef01234567';
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const batch = { definitionId: 'batch', version: 2 };
  const image = (): Promise<BoardAttachment> => stageBoardAttachment({ ...batch, name: '插图.png', bytes: png }, root);

  it.each(['文稿/第${index}章.md', '文稿/'])('首步读取本次普通附件，不从任务文字推断其他输入 %s', async artifactPath => {
    const draft = await reviseAgentCollaboration('batch', root);
    draft.deliveries[0]!.artifactPath = artifactPath;
    draft.deliveries.push({ ...draft.deliveries[0]!, id: 'last', dependsOn: ['next'], artifactPath: 'summary.md' });
    await saveAgentCollaboration(draft, root);
    await publishAgentCollaboration('batch', root, ids, caps);
    const receipt = await image();
    const orphan = await image();
    const input = { ...request, ...batch, attachments: [receipt], message: sourceText };
    for (const extra of [{ directory: '/tmp' }, { inputDirectory: 'x' }, { batchId: 'bm-1' }]) {
      await expect(prepare({ ...input, ...extra })).rejects.toThrow('附件不能');
    }
    await expect(prepareBoardRunBinding(input, root, agents, { ...caps, permitsBatch: () => false }))
      .rejects.toThrow('授权');
    expect(await readBoardRequestIndex(input.requestId, root)).toBeNull();
    const { binding: { runId, boardRequest } } = await prepare(normalizeBoardRequest(input));
    expect(boardRequest?.message).toBe(sourceText);
    expect((await prepare(input)).replayed).toBe(true);
    for (const id of ['next', 'last', 'unknown']) {
      expect(await openBoardWorkerInputs('batch', runId, id, root)).toBeUndefined();
    }
    const reader = await openBoardWorkerInputs('batch', runId, 'first', root);
    expect(reader?.attachments).toEqual([receipt]);
    expect(await reader!.read(receipt.id)).toEqual(png);
    await expect(reader!.read(orphan.id)).rejects.toThrow(TypeError);
    await replaceWithCopy(path.join(getAgentCollaborationRunDirectory('batch', runId, root), 'inputs'), receipt);
    await expect(reader!.read(receipt.id)).rejects.toThrow(TypeError);
    await expect(openBoardWorkerInputs('batch', runId, 'first', root)).rejects.toThrow(TypeError);
  });

  it('中间节点的模板不获得首步附件读取权', async () => {
    const draft = await reviseAgentCollaboration('batch', root);
    draft.deliveries.unshift({ ...draft.deliveries[0]!, id: 'start' });
    Object.assign(draft.deliveries[1]!, { dependsOn: ['start'], artifactPath: '${index}.txt' });
    await saveAgentCollaboration(draft, root);
    await publishAgentCollaboration('batch', root, ids, caps);
    const { binding: { runId } } = await prepare({ ...request, ...batch, attachments: [await image()] });
    expect(await openBoardWorkerInputs('batch', runId, 'start', root)).toBeDefined();
    expect(await openBoardWorkerInputs('batch', runId, 'first', root)).toBeUndefined();
  });

  it('含旧清单来源时保持格式和混合来源限制，模板分支不能豁免旧协议', async () => {
    const draft = await reviseAgentCollaboration('batch', root);
    draft.deliveries.push({ ...draft.deliveries[0]!, id: 'split', artifactPath: '${index}.md' },
      { ...draft.deliveries[1]!, id: 'edit', dependsOn: ['split'] });
    await saveAgentCollaboration(draft, root);
    await publishAgentCollaboration('batch', root, ids, caps);
    await expect(image()).rejects.toThrow('批量协作不支持');
    for (const version of [1, 2]) {
      const receipt = await stageBoardAttachment({ ...batch, version, name: '材料.md', bytes: Buffer.from('材料') }, root);
      await expect(prepare({ ...request, ...batch, version, attachments: [receipt], message: sourceText })).rejects.toThrow('附件不能');
      expect(await readBoardRequestIndex(request.requestId, root)).toBeNull();
    }
  });
});

describe('ACB5-T2 F4 冻结资料与恢复', () => {
  it('Windows 暂存和冻结都以写句柄关闭后确定的时间戳为准', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    const open = fs.open;
    let finalized = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (flags === 'wx' && String(file).endsWith('.pdf')) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
          await close();
          const stamp = new Date(Date.now() + 10_000);
          await fs.utimes(file, stamp, stamp);
          finalized++;
        });
      }
      return handle;
    });
    const receipt = await stage();
    const { binding: { runId } } = await prepare({ ...request, attachments: [receipt] });
    const reader = await openBoardWorkerInputs('writing', runId, 'first', root);
    expect((await reader!.read(receipt.id)).toString()).toBe('%PDF-1');
    expect(finalized).toBe(2);
  });

  it('绑定发布失败会释放新预留，重试可复用已完整复制的输入', async () => {
    const input = { ...request, attachments: [await stage()] };
    const publish = fs.link;
    const failure = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(to).endsWith('binding.json')) throw new Error('write failure');
      return publish(from, to);
    });
    await expect(prepare(input)).rejects.toThrow(TypeError);
    failure.mockRestore();
    expect(await readBoardRequestIndex(input.requestId, root)).toBeNull();
    await rm(uploads, { recursive: true });
    const { binding, replayed } = await prepare(input);
    expect(replayed).toBe(false);
    expect(binding.boardRequest?.attachments).toEqual(input.attachments);
  });

  it('保留同名输入的顺序，拒绝换件、乱序、删除附件与篡改绑定，清单与逐项都无普通读取授权', async () => {
    const attachments = [await stage('图纸.PDF', '%PDF-B', 'batch'), await stage('图纸.PDF', '%PDF-A', 'batch')];
    const input = { ...request, definitionId: 'batch', attachments };
    const snapshot = path.join(root, 'agent-collaborations', 'batch', 'versions', 'v1.json');
    const original = await readFile(snapshot);
    const { binding: { runId, plan, boardRequest } } = await prepare(input);
    expect(boardRequest?.attachments).toStrictEqual(attachments);
    const directory = getAgentCollaborationRunDirectory('batch', runId, root);
    const files = await Promise.all(attachments.map(row => readFile(path.join(directory, 'inputs', boardAttachmentFileName(row)), 'utf8')));
    expect(files).toEqual(['%PDF-B', '%PDF-A']);
    expect(await readFile(snapshot)).toEqual(original);
    expect(JSON.stringify(plan)).not.toContain('图纸.PDF');
    expect(await readBoardRequestIndex(request.requestId, root)).toStrictEqual({
      definitionId: 'batch', version: 1, runId, digest: boardRequestDigest(input),
    });
    for (const order of [[...attachments].reverse(), attachments.slice(1), undefined]) {
      await expect(prepare({ ...input, attachments: order })).rejects.toBeInstanceOf(BoardRequestConflictError);
    }
    await rm(uploads, { recursive: true });
    expect((await prepare(input)).replayed).toBe(true);
    for (const id of ['first', 'next']) expect(await openBoardWorkerInputs('batch', runId, id, root)).toBeUndefined();
    const file = path.join(directory, 'binding.json');
    await rm(file);
    expect((await prepare(input)).binding.boardRequest).toEqual(boardRequest);
    const tampered = JSON.parse(await readFile(file, 'utf8'));
    tampered.boardRequest.attachments.reverse();
    await writeFile(file, JSON.stringify(tampered));
    await expect(readAgentCollaborationRunBinding('batch', runId, root)).rejects.toThrow('不一致');
  });

  it('清理过期孤儿，已受理运行独立可读，不能从目录推断额外文件的权限', async () => {
    const receipt = await stage('说明.md', '内容');
    const orphan = await stage();
    const input = { ...request, attachments: [receipt] };
    const { binding: { runId } } = await prepare(input);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await expect(prepare({ ...request, requestId: randomUUID(), attachments: [orphan] })).rejects.toThrow(TypeError);
    const current = await stage();
    expect(await readdir(uploads)).toEqual([current.id]);
    expect((await prepare(input)).replayed).toBe(true);
    const folder = path.join(getAgentCollaborationRunDirectory('writing', runId, root), 'inputs');
    await writeFile(path.join(folder, boardAttachmentFileName(current)), '%PDF-1');
    const reader = await openBoardWorkerInputs('writing', runId, 'first', root);
    expect((await reader!.read(receipt.id)).toString()).toBe('内容');
    await expect(reader!.read(current.id)).rejects.toThrow(TypeError);
    expect(await openBoardWorkerInputs('writing', runId, 'next', root)).toBeUndefined();
    await replaceWithCopy(folder, receipt);
    await expect(reader!.read(receipt.id)).rejects.toThrow(TypeError);
    await expect(openBoardWorkerInputs('writing', runId, 'first', root)).rejects.toThrow(TypeError);
  });
});

async function replaceWithCopy(folder: string, receipt: BoardAttachment) {
  const file = path.join(folder, boardAttachmentFileName(receipt));
  const bytes = await readFile(file);
  await rename(file, file + '.old');
  await writeFile(file, bytes);
}
