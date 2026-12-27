// @vitest-environment node
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  prepareStandaloneBatchTool, verifyStandaloneBatchReceipt, type StandaloneBatchReceipt, type StandaloneBatchScope,
} from '../standalone-batch-manifest';
import { hashJson, type StandaloneItemScope } from '../standalone-item-receipt';
import { prepareSessionInputs } from '../standalone-item-tool';
import {
  capturePathBatch, checkPathBatch, openPathBatchDirectory, reopenPathBatch, reopenPathBatchItem,
} from '../standalone-path-batch';
import { standaloneWorkerSessionId } from '../standalone-worker-attempt';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const signal = new AbortController().signal;
const files = '文稿/第${index}章.md';
const directories = 'models/device_${index}/';

function attempt(operationId: string): StandaloneBatchScope {
  const runId = 'run-example';
  const workItemId = 'run-example:dispatch';
  const sessionId = standaloneWorkerSessionId({ runId, item: { id: workItemId }, operationId });
  return {
    userId: 'default', runId, workItemId, assignedAgentId: 'writer', claimOperationId: operationId,
    attemptId: operationId, sessionId, toolName: 'batch-tool', toolCallId: `paths-${sessionId}`,
  };
}

function itemScope(receipt: StandaloneBatchReceipt, i: number): StandaloneItemScope {
  const { source: { userId, runId, input }, manifest: { entries, batchId }, manifestDigest } = receipt;
  const { sourceKey, digest, inputRef } = entries[i]!;
  const workItemId = `${runId}:edit`;
  return {
    definitionId: 'story', userId, runId, workItemId, assignedAgentId: 'reader', input, batchId,
    itemId: `item-${hashJson([runId, workItemId, manifestDigest, sourceKey])}`,
    attemptId: 'child', claimOperationId: 'claim', itemRevision: 1, sessionId: `acb-${sha('child').slice(0, 32)}`,
    manifestDigest, sourceKey, digest, inputRef, executionMode: 'agent-session-v1', toolName: 'reader', toolCallId: 'session-input',
  };
}

const source = attempt('claim-first');
let base: string;
let root: string;
let output: string;
const capture = (template = files): Promise<StandaloneBatchReceipt> => capturePathBatch(root, template, source, signal);
const snapshot = (): string => path.join(path.dirname(output), 'snapshot.json');

async function put(relative: string, content = relative): Promise<string> {
  const file = path.join(output, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  return file;
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'path-deliveries-')));
  root = path.join(base, 'artifacts');
  output = await openPathBatchDirectory(root, source.sessionId);
});

afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

describe('ACB8-T5 按尝试收取路径交付', () => {
  it('只匹配 ASCII 数字，保留原名、跳号和超过浮点精度的相邻编号，复用 v1 回执', async () => {
    const numbers = ['0', '002', '10', '9007199254740992', '9007199254740993', '99999999999999999999999999'];
    for (const n of [...numbers].reverse()) { await put(`文稿/第${n}章.md`, n); }
    for (const skip of ['第１２章.md', '第1.5章.md', '第3章.txt', '第章.md', '草稿.md']) { await put(`文稿/${skip}`); }
    await fs.symlink(base, path.join(output, '无关目录'));
    const receipt = await capture();
    expect(receipt.source).toMatchObject({ ...source, input: { kind: 'directory', ref: expect.stringMatching(/^paths-/) } });
    expect(receipt.manifest.schemaVersion).toBe(1);
    expect(receipt.manifest.exclusions).toEqual([]);
    expect(receipt.manifest.entries.map(entry => [entry.displayName, entry.digest]))
      .toEqual(numbers.map(n => [`第${n}章.md`, sha(n)]));
    expect(JSON.stringify(receipt)).not.toContain(base);
    const { toolCallId: _call, toolName: _tool, ...expected } = source;
    expect(verifyStandaloneBatchReceipt(JSON.parse(JSON.stringify(receipt)), {
      ...expected, evidenceHash: receipt.evidenceHash,
    })).toEqual(receipt);
    const granted = await reopenPathBatch(root, files, receipt, signal);
    expect(granted.item(itemScope(receipt, 1))).toMatchObject({
      primaryName: '第002章.md', relativePath: '第002章.md', inputBytes: 3, inputRoot: path.join(output, '文稿'),
    });
  });

  it('目录独立成组，主文件按相对路径确定，组内嵌套文件与兄弟同名文件互不串用', async () => {
    await put('models/device_10/sub/extra.bin', 'Z');
    await put('models/device_10/a.txt', 'primary');
    await put('models/device_02/a.txt', 'primary');
    await put('models/notes/readme.txt');
    const receipt = await capture(directories);
    const [one, two] = receipt.manifest.entries;
    expect(one).toMatchObject({ displayName: 'device_02', digest: sha('primary') });
    expect(two).toMatchObject({ displayName: 'device_10', digest: sha('primary') });
    expect(two!.inputRef).not.toBe(one!.inputRef);
    expect(JSON.stringify(receipt)).not.toContain('extra.bin');
    const access = await reopenPathBatch(root, directories, receipt, signal);
    const first = itemScope(receipt, 0);
    const second = itemScope(receipt, 1);
    expect(access.item(first).additionalFiles).toBeUndefined();
    expect(access.item(second)).toEqual({
      scope: second, inputRoot: path.join(output, 'models/device_10'), primaryName: 'a.txt',
      relativePath: 'a.txt', inputBytes: 7,
      additionalFiles: [{ relativePath: 'sub/extra.bin', displayName: 'extra.bin', bytes: 1, digest: sha('Z') }],
    });
    for (const patch of [
      { inputRef: second.inputRef }, { sourceKey: second.sourceKey }, { itemId: second.itemId },
      { digest: sha('fake') }, { userId: 'other' }, { executionMode: undefined }, { runId: 'other' },
      { manifestDigest: sha('fake') }, { batchId: 'other' }, { input: { ...first.input, ref: 'other' } },
    ]) {
      const wrong = { ...first, ...patch };
      expect(() => access.item(wrong)).toThrow();
      await expect(reopenPathBatchItem(root, directories, receipt, wrong, signal)).rejects.toThrow();
    }
  });

  it('固定目录仅产生一项，重启后只读冻结文件，不吸收新增成员或相邻目录', async () => {
    const fixed = 'models/device_002/';
    await put(`${fixed}a.bin`);
    await put(`${fixed}b.bin`);
    const receipt = await capture(fixed);
    expect(receipt.manifest.entries).toHaveLength(1);
    await put(`${fixed}new.bin`);
    await put('models/device_3/c.bin');
    vi.resetModules();
    const restarted = await import('../standalone-path-batch');
    const enumerate = vi.spyOn(fs, 'opendir');
    const saved = JSON.parse(JSON.stringify(receipt));
    const check = await restarted.checkPathBatch(root, fixed, saved);
    const access = await restarted.reopenPathBatch(root, fixed, saved, signal);
    expect(await access.grant.listInputs(signal)).toHaveLength(1);
    expect(access.item(itemScope(receipt, 0)).additionalFiles).toHaveLength(1);
    await check();
    expect(enumerate).not.toHaveBeenCalled();
    await expect(restarted.checkPathBatch(root, directories, saved)).rejects.toThrow();
  });

  it('禁止复用旧尝试、越权调用标识和替换过的空交付根', async () => {
    await put('文稿/第1章.md');
    await expect(openPathBatchDirectory(root, source.sessionId)).rejects.toThrow();
    await expect(openPathBatchDirectory(root, '../other')).rejects.toThrow();
    const next = attempt('claim-second');
    const second = await openPathBatchDirectory(root, next.sessionId);
    expect(second).not.toBe(output);
    await expect(capturePathBatch(root, files, next, signal)).rejects.toThrow(/没有匹配/);
    await expect(capturePathBatch(root, files, { ...source, toolCallId: 'call' }, signal)).rejects.toThrow();
    await fs.rename(output, `${output}-old`);
    await put('文稿/第2章.md', 'fake');
    await expect(capture()).rejects.toThrow();
    await expect(capturePathBatch(root, files, source, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('同一尝试只允许一次发现，并发收取不会覆盖快照或重新列举', async () => {
    await put('1');
    const enumerate = vi.spyOn(fs, 'opendir');
    const attempts = await Promise.allSettled([capture('${index}'), capture('${index}')]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await put('2');
    await expect(capture('${index}')).rejects.toThrow();
    expect(enumerate.mock.calls).toEqual([[output]]);
  });

  it('不在身份校验之前打开文件，调用方不能传递额外的路径或冒用工具调用', async () => {
    await put('文稿/第1章.md');
    const enumerate = vi.spyOn(fs, 'opendir');
    for (const patch of [{ userId: '' }, { root: base }, { toolCallId: 'other' }, { claimOperationId: '../other' }]) {
      await expect(capturePathBatch(root, files, { ...source, ...patch }, signal)).rejects.toThrow();
    }
    expect(enumerate).not.toHaveBeenCalled();
    expect((await capture()).manifest.entries).toHaveLength(1);
  });

  it.each(['empty', 'duplicate', 'wrong-type', 'zero-bytes', 'oversize', 'empty-group', 'executable'])(
    '拒绝空集或不安全的匹配，不收取部分结果 %s', async fault => {
      if (fault !== 'empty') { await put('文稿/第2章.md'); }
      if (fault === 'duplicate') { await put('文稿/第002章.md'); }
      if (fault === 'wrong-type') { await fs.mkdir(path.join(output, '文稿/第10章.md')); }
      if (fault === 'zero-bytes') { await put('文稿/第10章.md', ''); }
      if (fault === 'oversize') { await fs.truncate(await put('文稿/第10章.md'), 32 * 1024 * 1024 + 1); }
      if (fault === 'executable') { await fs.chmod(await put('文稿/第10章.md'), 0o755); }
      if (fault === 'empty-group') {
        await put('models/device_1/content');
        await fs.mkdir(path.join(output, 'models/device_2'));
      }
      await expect(capture(fault === 'empty-group' ? directories : files)).rejects.toThrow(/路径|交付/);
      await expect(fs.stat(snapshot())).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('限制单组文件数，子目录不能绕过限制', async () => {
    await Promise.all(Array.from({ length: 101 }, (_, n) => put(`group/${n % 2}/${n}.txt`)));
    await expect(capture('group/')).rejects.toThrow(/过多/);
  });

  it.each(['../${index}', '/${index}', '.batch/${index}', 'evidence/', 'a.md', '${bad}', '${index}/${index}'])(
    '拒绝非法或普通文件模板 %s', async template => {
      await expect(capture(template)).rejects.toThrow();
    },
  );

  it.each(['ancestor', 'folder', 'file', 'internal-link', 'hard-link', 'artifact-root'])(
    '拒绝父路径、匹配项和成员链接 %s', async fault => {
      const sibling = await put('models/device_1/one.txt');
      const group = path.join(output, 'models/device_2');
      if (fault === 'ancestor') {
        await fs.rename(path.dirname(group), path.join(base, 'moved'));
        await fs.symlink(path.join(base, 'moved'), path.dirname(group));
      } else if (fault === 'folder') { await fs.symlink(path.dirname(sibling), group); }
      else if (fault === 'artifact-root') {
        await fs.rename(root, `${root}-old`);
        await fs.symlink(`${root}-old`, root);
      } else {
        await fs.mkdir(group);
        const target = path.join(group, 'two.txt');
        if (fault === 'hard-link') { await fs.link(sibling, target); }
        else { await fs.symlink(fault === 'file' ? path.join(base, 'outside') : sibling, target); }
      }
      await expect(capture(directories)).rejects.toThrow(/路径|交付/);
    },
  );
});

describe('ACB8-T5 已冻结路径回执重验', () => {
  it('同一会话取得整组快照，来源仍是按相对路径冻结的首文件', async () => {
    const extra = await put('models/device_2/sub/notes.txt', 'notes');
    await put('models/device_2/main.dxf', 'drawing');
    const sibling = await put('models/device_1/main.dxf', 'other');
    const receipt = await capture(directories);
    const scope = itemScope(receipt, 1);
    await fs.unlink(sibling);
    const session = await prepareSessionInputs({
      userId: scope.userId, toolName: scope.toolName,
      authorize: (claim, _purpose, active) => reopenPathBatchItem(root, directories, receipt, claim, active),
    }, scope, receipt.manifest.entries[1]!.displayName, signal);
    try {
      expect(session.input).toMatchObject({ displayName: 'main.dxf', bytes: 7, digest: sha('drawing') });
      expect(session.attachments.map(file => file.name)).toEqual(['main.dxf', 'notes.txt']);
      const contents = await Promise.all(session.attachments.map(async file =>
        Buffer.concat(await Array.fromAsync(file.read())).toString()));
      expect(contents).toEqual(['drawing', 'notes']);
      await session.recheck();
      await fs.unlink(extra);
      await expect(session.recheck()).rejects.toThrow();
    } finally { await session.close(); }
  });

  it('单项复核只访问本组目录和成员，不探测兄弟项', async () => {
    const sibling = await put('models/device_1/a.txt', 'same');
    const primary = await put('models/device_2/a.txt', 'same');
    const extra = await put('models/device_2/nested/b.txt');
    const receipt = await capture(directories);
    const scope = itemScope(receipt, 1);
    const stat = vi.spyOn(fs, 'lstat');
    const grant = await reopenPathBatchItem(root, directories, receipt, scope, signal);
    expect(grant.inputRoot).toBe(path.dirname(primary));
    const inspected = stat.mock.calls.map(([file]) => file);
    expect(inspected).toEqual(expect.arrayContaining([primary, extra]));
    expect(inspected).not.toContain(path.dirname(sibling));
    expect(inspected).not.toContain(sibling);
  });

  it('拒绝改签后的乱序、错认领和不同原模板，即使展示名与主文件完全相同', async () => {
    await put('文稿/第002章.md', 'A');
    await put('文稿/第010章.md', 'A');
    const receipt = await capture();
    const { grant } = await reopenPathBatch(root, files, receipt, signal);
    for (const scope of [source, { ...source, attemptId: 'other' }, { ...source, userId: 'other' }]) {
      const { parameters, accept } = await prepareStandaloneBatchTool({
        userId: scope.userId, toolName: scope.toolName, authorize: async () => ({ ...grant, scope }),
      }, scope, signal);
      const entries = [...parameters.inputs];
      if (scope === source) { entries.reverse(); }
      const forged = accept({ source: parameters.source, manifest: { ...receipt.manifest, entries } });
      await expect(checkPathBatch(root, files, forged)).rejects.toThrow();
      await expect(reopenPathBatchItem(root, files, forged, itemScope(forged, 0), signal)).rejects.toThrow();
    }
    await expect(checkPathBatch(root, '文稿/第0${index}章.md', receipt)).rejects.toThrow();
    await expect(checkPathBatch(root, files, { ...receipt, evidenceHash: sha('fake') })).rejects.toThrow();
    await expect(checkPathBatch(root, files, receipt)).resolves.toBeTypeOf('function');
    await put('文稿/第3章.md');
    await expect(capture()).rejects.toThrow();
    expect(await grant.listInputs(signal)).toHaveLength(2);
  });

  it.each(['same-bytes', 'missing', 'hard-link', 'member', 'snapshot', 'snapshot-copy', 'directory'])(
    '锁内版本复查和重放均拒绝替换 %s', async fault => {
      const folder = 'models/device_002/';
      const primary = await put(`${folder}a.txt`);
      const extra = await put(`${folder}b.txt`, 'source');
      const receipt = await capture(directories);
      const recheck = await checkPathBatch(root, directories, receipt);
      if (fault === 'same-bytes') {
        await fs.rename(extra, `${extra}.old`);
        await fs.writeFile(extra, 'source');
      }
      if (fault === 'missing') { await fs.unlink(primary); }
      if (fault === 'hard-link') { await fs.link(extra, `${extra}.alias`); }
      if (fault === 'member') { await fs.writeFile(extra, 'change'); }
      if (fault === 'snapshot') { await fs.writeFile(snapshot(), '{}'); }
      if (fault === 'snapshot-copy') {
        await fs.rename(snapshot(), `${snapshot()  }.old`);
        await fs.copyFile(`${snapshot()  }.old`, snapshot());
      }
      if (fault === 'directory') {
        const before = path.dirname(extra);
        await fs.rename(before, `${before}-old`);
        await fs.symlink(`${before}-old`, before);
      }
      await expect(recheck()).rejects.toThrow();
      await expect(checkPathBatch(root, directories, receipt)).rejects.toThrow();
      await expect(reopenPathBatch(root, directories, receipt, signal)).rejects.toThrow();
      await expect(reopenPathBatchItem(root, directories, receipt, itemScope(receipt, 0), signal)).rejects.toThrow();
    },
  );
});
