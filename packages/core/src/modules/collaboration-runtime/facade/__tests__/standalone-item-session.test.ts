// @vitest-environment node
import { mkdir, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getModel, streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { NotificationManager } from '../../../../lib/integrations/pi-agent/notification-system';
import { StandaloneBoardHost, StandaloneItemCapacity, type StandaloneBoardHostOptions } from '../standalone-board-host';
import type { StandaloneItemCompletionProof } from '../standalone-execution-supervision';
import { readStandaloneDeliverableFile, readStandaloneDeliverables } from '../standalone-deliverables';
import { checkResumeInputs, checkStandaloneItemFiles } from '../standalone-item-tool';
import type { StandaloneItemSessionReader, StandaloneItemSessionHost } from '../index';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { toolName } from './standalone-batch-fixture';
import { bytes, collect, fixture, sha, userId } from './standalone-item-fixture';

vi.unmock('@originos/pi-agent-adapter');

const rows = (ledger: StandaloneRunLedger) => ledger.workItems[1]!.batch!.items;
const hosts: StandaloneBoardHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) { host.close(); await host.drain(); }
  const { agentManager } = await import('../../../../lib/features/agent/server');
  agentManager.destroyAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(
  count = 1, question = false, variant: 'normal' | 'preview' | 'duplicate' | 'text' | 'length' | 'toolStop' | 'group' = 'normal',
  boardMessage?: (inputRoot: string) => string,
) {
  const f = await fixture(count, count, false, 'parent', undefined, boardMessage);
  const { root } = f;
  // Remove the dispatcher fixture's session spies. Use the real Agent manager, launcher and Pi tool loop.
  vi.restoreAllMocks();
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture');
  const dir = path.join(root, 'agents/modeler');
  await mkdir(path.join(dir, 'runtime'), { recursive: true });
  await writeFile(path.join(dir, 'Tool.md'), '---\nruntimeModule: runtime/native.cjs\nallowedTools: [inspect_note, save_note, preview_note]\n---\n');
  await writeFile(path.join(dir, 'runtime/native.cjs'), `
    const fs = require('node:fs/promises'), path = require('node:path'), crypto = require('node:crypto');
    exports.createTools = async ({agentBaseDir, dataRoot}) => ['inspect_note','save_note','preview_note'].map(name => ({
      name, label:name, description:name, category:'system', enabled:true, parameters:{type:'object',properties:{}},
      async execute(callId) {
        const files = await fs.readdir(agentBaseDir);
        const input = await fs.readFile(path.join(agentBaseDir, files.find(file => file.endsWith('.dwg'))));
        const notes = {};
        for (const file of files.filter(file => file.endsWith('.txt'))) {
          notes[file] = await fs.readFile(path.join(agentBaseDir, file), 'utf8');
        }
        const digest = crypto.createHash('sha256').update(input).digest('hex');
        if (name === 'preview_note') return {content:[], details:{presentationAction:{view:'preview'}}};
        if (name === 'inspect_note' && callId === 'pause-0') return {
          terminate: true, content: [{type:'text',text:'PRIVATE'}],
          details: {execution_control: {requires_new_request:true, userSuggestion:'PRIVATE'}}
        };
        if (name === 'save_note') await fs.writeFile(path.join(dataRoot, 'result'), input);
        return { content:[{type:'text',text:'Done'}], details:{ digest, buildId:'edition-2', callId, notes } };
      }
    }));`);
  const prompts: string[] = [];
  vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
  const send = vi.mocked(streamSimple).mockImplementation((model, context) => {
    const calls = context.messages.filter(m => m.role === 'toolResult');
    const cut = variant === 'length' && calls.length === 1 && !JSON.stringify(context.messages).includes('分段完成');
    const ask = question && calls.length === 1;
    const done = variant === 'text' || calls.length >= (question ? 3 : variant === 'preview' ? 1 : 2);
    if (!calls.length) prompts.push(JSON.stringify(context.messages));
    const call = { type: 'toolCall', id: (variant === 'toolStop' ? 'pause-' : 'call-') + (variant === 'duplicate' ? 0 : calls.length),
      name: variant === 'preview' ? 'preview_note' : !calls.length ? 'inspect_note' : ask ? 'ask_user_question' : 'save_note',
      arguments: ask ? { question: '继续吗？', options: [{ label: '好', description: '继续' }], multiSelect: false } : {} };
    const message = {
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
      stopReason: cut ? 'length' : done ? 'stop' : 'toolUse', content: cut ? [] : done ? [{ type: 'text', text: '已完成。' }] : [call],
      usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      result: async () => message,
    } as unknown as AssistantMessageEventStream;
  });
  const reader: StandaloneItemSessionReader = async ({ attempt, input, calls, dataRoot, agentBaseDir }) => {
    if ((variant === 'length' || variant === 'toolStop') && calls.length === 1) return null;
    const first = calls[0]!;
    const last = calls.at(-1)!;
    expect(first.toolName).toBe('inspect_note');
    expect(last.toolName).toBe('save_note');
    expect(input.displayName).toBe(variant === 'group' ? 'part.dwg' : '01.dwg');
    expect(agentBaseDir).toBe(path.join(dataRoot, 'agents/modeler'));
    const data = await readFile(path.join(dataRoot, 'result'));
    expect(sha(data)).toBe(input.digest);
    const { digest: inputDigest, buildId } = last.details as { digest: string; buildId: string };
    const source = { toolName: last.toolName, callId: last.callId, inputDigest, buildId };
    const expectedFiles = ['note.bin', 'note.txt'];
    return { attempt, stopped: true, source, expectedFiles,
      files: expectedFiles.map((displayName, i) => {
        const buffer = i ? Buffer.from(inputDigest) : data;
        return { ...source, displayName, digest: sha(buffer), bytes: buffer.length, read: () => bytes(buffer) };
      }) };
  };
  const read = vi.fn(reader);
  const item: StandaloneItemSessionHost = {
    userId, toolName: 'notes-reader', executionMode: 'agent-session-v1',
    authorize: f.authorize, readSessionResult: read, isSessionReader: fn => fn === read,
  };
  const target = { definitionId: f.materialized.scope.definitionId, runId: f.materialized.runId };
  const contracts = new SolutionExecutionContractStore(root);
  const journal = new Map<string, StandaloneItemCompletionProof>();
  const capacity = new StandaloneItemCapacity(count);
  const onError = vi.fn();
  type Options = StandaloneBoardHostOptions<StandaloneItemSessionHost>;
  const dependencies: Options['dependencies'] = {
    standaloneBatchHost: { userId, toolName, authorize: async scope => ({
      scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs: f.listInputs,
    }) },
    standaloneItemHost: item,
    inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
      journal.get(attempt.claimOperationId) ?? { state: 'unknown', attempt, ownerId },
  };
  function create(extra: Partial<Options> = {}) {
    const host = new StandaloneBoardHost({
      load: input => contracts.load(input), verifyIntegrity: async value => contracts.verifyIntegrity(value),
    }, {
      root, capabilities: { supportsForEach: true }, dependencies, capacity, onError,
      recordItemCompletion: async proof => { journal.set(proof.attempt.claimOperationId, structuredClone(proof)); },
      ports: { resolveIdentity: f.ports.resolveIdentity!, worker: { execute: async () => { throw new Error('不应执行汇总'); } } },
      ...extra,
    });
    hosts.push(host);
    return host;
  }
  const current = () => f.store.inspectStandaloneRun(target.definitionId, target.runId);
  const locator = (ledger: StandaloneRunLedger, i = 0) => {
    const row = rows(ledger)[i]!;
    return { ...target, workItemId: row.workItemId, itemId: row.itemId, attemptId: row.workerAttempts!.at(-1)!.attemptId };
  };
  return { ...f, current, target, access: { ...target, userId }, locator, create, reader, read, send, journal,
    capacity, item, dependencies, onError, prompts };
}

async function grouped(count = 1) {
  const f = await setup(count, false, 'group');
  const members = await Promise.all(f.names.map(async (name, i) => {
    const folder = path.posix.dirname(name);
    return Promise.all(['left', 'right'].map(async side => {
      const relativePath = `${folder}/${side}/detail.txt`;
      const data = Buffer.from(`${side}-${i}`);
      await mkdir(path.join(f.inputRoot, folder, side));
      await writeFile(path.join(f.inputRoot, relativePath), data);
      return { relativePath, displayName: 'detail.txt', bytes: data.length, digest: sha(data) };
    }));
  }));
  f.item.authorize = async scope => {
    const grant = await f.authorize(scope);
    return { ...grant, primaryName: 'part.dwg', additionalFiles: members[f.names.indexOf(grant.relativePath)]! };
  };
  return { ...f, members, member: path.join(f.inputRoot, members[0]![0]!.relativePath) };
}

describe('ACB8-T5 逐项会话的目录材料', () => {
  it('目录仅有一份文件仍使用首文件名，保持首件摘要', async () => {
    const f = await grouped();
    f.members[0] = [];
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    expect(rows(await f.current())[0]!.status).toBe('submitted');
    expect(f.prompts[0]).toContain('[附件: part.dwg (part.dwg)]');
    expect(f.read.mock.calls[0]![0].input).toMatchObject({ displayName: 'part.dwg', digest: sha(f.inputs[0]!) });
  });

  it('两个目录各启动一次原生会话，同名成员内容互不串用，回执仍绑定首文件', async () => {
    const f = await grouped(2);
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    const ledger = await f.current();
    expect(rows(ledger).map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(new Set(f.read.mock.calls.map(([req]) => req.agentBaseDir)).size).toBe(2);
    expect(f.prompts).toHaveLength(2);
    for (const prompt of f.prompts) {
      expect(prompt).toContain('[附件: part.dwg (part.dwg)、detail.txt (detail.txt)、2-detail.txt (2-detail.txt)]');
      expect(prompt).not.toContain(f.inputRoot);
      expect(prompt).not.toContain('01.dwg');
    }
    for (const [req] of f.read.mock.calls) {
      const i = rows(ledger).findIndex(row => row.itemId === req.attempt.itemId);
      expect(req.input).toMatchObject({ displayName: 'part.dwg', digest: sha(f.inputs[i]!) });
      for (const call of req.calls) expect(call.details).toEqual(expect.objectContaining({
        notes: { 'detail.txt': `left-${i}`, '2-detail.txt': `right-${i}` },
      }));
      const receipt = rows(ledger)[i]!.workerAttempts![0]!.submission!.receipt;
      expect(receipt.input).toEqual({ bytes: req.input.bytes, digest: req.input.digest, version: req.input.version });
      expect(JSON.stringify(receipt)).not.toContain('detail.txt');
      await expect(realpath(req.agentBaseDir)).rejects.toThrow();
    }
    await writeFile(f.member, 'swap-0');
    expect(await host.store.readStandaloneItemResult(f.locator(ledger))).toEqual({ status: 'unavailable' });
    const output = rows(ledger)[0]!.workerAttempts![0]!.submission!.receipt.outputs[0]!;
    const consumer = vi.fn(collect);
    await expect(host.store.readStandaloneItemFile(f.locator(ledger), output.ref, consumer)).rejects.toThrow();
    expect(consumer).not.toHaveBeenCalled();
    expect((await host.store.readStandaloneItemResult(f.locator(ledger, 1))).status).toBe('available');
  });

  it('组内文件不能充当补料，授权的新补料与原组在新工作区完整交付', async () => {
    const f = await grouped();
    const data = Buffer.from('separate');
    await writeFile(path.join(f.inputRoot, 'extra.txt'), data);
    f.read.mockResolvedValueOnce(null);
    f.item.authorizeSupplement = async scope => {
      const member = f.members[0]![0]!;
      const file = scope.reference === 'alias' ? member : { relativePath: 'extra.txt', bytes: data.length, digest: sha(data) };
      return { scope, inputRoot: f.inputRoot, relativePath: file.relativePath, inputBytes: file.bytes,
        digest: file.digest, displayName: 'detail.txt' };
    };
    const host = f.create({
      inspectIssue: async attempt => ({ attempt, issue: { status: 'needs_input', stopped: true, reason: '需要补充资料' } }),
    });
    await host.advance(f.target);
    await host.drain();
    const before = await f.current();
    const command = { ...f.locator(before), expectedItemRevision: rows(before)[0]!.revision,
      operationId: 'materials', action: 'supplementItem' as const, reference: 'separate' };
    await expect(host.resumeItem(f.access, { ...command, reference: 'alias' })).rejects.toThrow();
    expect(await f.current()).toEqual(before);
    await host.resumeItem(f.access, command);
    await host.drain();
    const row = rows(await f.current())[0]!;
    expect(row.status).toBe('submitted');
    expect(row.workerAttempts).toHaveLength(2);
    const first = f.read.mock.calls[0]![0];
    const next = f.read.mock.calls[1]![0];
    expect(next.agentBaseDir).not.toBe(first.agentBaseDir);
    expect(next.attempt.sessionId).not.toBe(first.attempt.sessionId);
    expect(next.attempt.supplement).toEqual({ reference: 'separate', digest: sha(data) });
    expect(next.calls[0]!.details).toMatchObject({
      notes: { 'detail.txt': 'left-0', '2-detail.txt': 'right-0', '3-detail.txt': 'separate' },
    });
    expect(f.prompts[0]).not.toContain('3-detail.txt');
    expect(f.prompts[1]).toContain('3-detail.txt');
  });

  it.each(['摘要', '长度', '重复路径', '越界', '链接', '附件名'])('任一成员的%s异常时整组不派发', async fault => {
    const f = await grouped();
    const member = f.members[0]![1]!;
    if (fault === '摘要') member.digest = sha('other');
    if (fault === '长度') member.bytes++;
    if (fault === '重复路径') Object.assign(member, f.members[0]![0]!);
    if (fault === '越界') member.relativePath = 'A/../' + member.relativePath;
    if (fault === '链接') {
      await symlink(path.join(f.inputRoot, member.relativePath), path.join(f.inputRoot, 'link'));
      member.relativePath = 'link';
    }
    if (fault === '附件名') member.displayName = '../escape.txt';
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    expect(rows(await f.current())[0]!.status).toBe('failed');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.capacity.available).toBe(1);
  });

  it.each(['原件', '工作区副本', '授权顺序'])('原生读取器检查时更换%s，拒绝登记或推断退出', async fault => {
    const f = await grouped();
    f.read.mockImplementation(async req => {
      const result = await f.reader(req);
      if (fault === '授权顺序') f.members[0]!.reverse();
      else {
        const file = fault === '原件' ? f.member : path.join(req.agentBaseDir, 'detail.txt');
        await rename(file, file + '.old');
        await writeFile(file, 'left-0');
      }
      return result;
    });
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    expect(f.read).toHaveBeenCalledOnce();
    expect(rows(await f.current())[0]!.status).toBe('unknown');
    expect(f.journal.size).toBe(0);
    expect(f.capacity.available).toBe(0);
    const restarted = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
      attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
    }) } });
    expect(rows(await restarted.recover({ ...f.target, operationId: 'exit' }))[0]!.status).toBe('failed');
  });

  it('提交、重试与补料锁前固定全部成员，锁内复核授权和文件版本', async () => {
    const f = await grouped();
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    const { attempt, receipt, evidenceHash } = [...f.journal.values()][0]!;
    const signal = new AbortController().signal;
    const submit = await checkStandaloneItemFiles(f.root, f.item, receipt, attempt, evidenceHash);
    const resume = await checkResumeInputs(f.item, attempt, undefined, signal);
    const member = f.members[0]![0]!;
    member.displayName = 'swapped.txt';
    await expect(submit.recheck()).rejects.toThrow();
    await expect(resume.recheck()).rejects.toThrow();
    member.displayName = 'detail.txt';
    await rename(f.member, f.member + '.old');
    await writeFile(f.member, 'left-0');
    await expect(submit.recheck()).rejects.toThrow();
    await expect(resume.recheck()).rejects.toThrow();
  });

  it('恢复时非首文件已变化则不晋升已捕获的结果，也不重发', async () => {
    const f = await grouped();
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = f.create();
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockRejectedValueOnce(new Error('中断'));
    await host.advance(f.target);
    await host.drain();
    host.close();
    expect(f.journal.size).toBe(1);
    await writeFile(f.member, 'swap-0');
    vi.setSystemTime(Date.now() + 300_000);
    const restarted = f.create();
    const blocked = await restarted.recover({ ...f.target, operationId: 'changed' });
    expect(rows(blocked)[0]!.workerAttempts![0]!.submission).toBeUndefined();
    expect(f.capacity.available).toBe(0);
    const stopped = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
      attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
    }) } });
    expect(rows(await stopped.recover({ ...f.target, operationId: 'exit' }))[0]!.status).toBe('failed');
    expect(f.prompts).toHaveLength(1);
  });
});

describe('ACB.8 原生会话逐项交付', () => {
  it('C7 两个原生会话收到完整的共同要求，目录和引用只留在原看板请求', async () => {
    const instructions = ['保留原有编号', '请按 A/B 分组，速度统一为 km/h', '比例 1/2，日期 2026/12/26'];
    const message = (dir: string) => [
      `输入目录：“${dir}”`, ...instructions, '授权 grant-1', '批次 drawings', '输入 drawing-0 和 drawing-1',
      '请参照/Users/private/notes.txt处理', '会话 acb-' + 'f'.repeat(32), '旧批次 bm-' + 'a'.repeat(24),
    ].join('\r\n');
    const f = await setup(2, false, 'normal', message);
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    const { binding, ledger } = await f.store.inspectStandaloneRunWithBinding(f.target.definitionId, f.target.runId);
    expect(binding.boardRequest?.message).toBe(message(f.inputRoot));
    expect(rows(ledger).map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(f.prompts).toHaveLength(2);
    for (const text of f.prompts) {
      expect(text).toContain(instructions.join('\\n'));
      expect(text).not.toContain(f.inputRoot);
      expect(text).not.toMatch(/输入目录|grant-1|drawings|drawing-[01]|private\/notes|acb-[a-f0-9]{32}|bm-[a-f0-9]{24}/);
    }
  });

  it('历史预览只读取当前尝试的原提交版本，其他尝试或构建不能复用引用', async () => {
    const f = await setup();
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    const { attemptId, ...row } = f.locator(await f.current());
    const query = { ...row, workerBuild: { attemptId, buildId: 'edition-2' } };
    const access = { ...f.access, standaloneItemAccess: f.item, approverName: '审核员', authorize: async () => true };
    expect((await readStandaloneDeliverables({ ...access, approverName: undefined }, query)).status).toBe('unavailable');
    const list = await readStandaloneDeliverables(access, query);
    if (list.status !== 'available') throw new Error('未找到原提交');
    const request = { ...query, ref: list.files[0]!.ref, purpose: 'preview' as const };
    const result = await readStandaloneDeliverableFile(access, request);
    expect(result.status === 'available' && Buffer.from(result.bytes)).toEqual(f.inputs[0]);
    for (const stale of [{ attemptId: 'stale' }, { buildId: 'edition-1' }]) {
      const workerBuild = { ...query.workerBuild, ...stale };
      expect((await readStandaloneDeliverables(access, { ...query, workerBuild })).status).toBe('unavailable');
      expect((await readStandaloneDeliverableFile(access, { ...request, workerBuild })).status).toBe('unavailable');
    }
  });

  it.each([
    ['length', 3, '长度上限'],
    ['toolStop', 1, '工具已暂停'],
  ] as const)('%s 中断时提醒并保留原尝试，人工补充后只执行未完成步骤', async (variant, calls, reason) => {
    const f = await setup(1, false, variant);
    const host = f.create();
    await host.advance(f.target);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(calls));
    const target = f.locator(await f.current());
    const query = () => host.readItemQuestion(f.access, target);
    await vi.waitFor(async () => expect(await query()).toMatchObject({
      status: 'available', question: expect.stringContaining(reason), options: [{ label: '继续执行' }],
    }));
    const question = await query();
    if (question.status !== 'available') throw new Error('缺少中断问题');
    const notices = await new NotificationManager(f.root).listNotifications({ sessionId: target.runId });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ payload: { kind: 'batch-item-issue', activationTarget: {
      entryId: target.definitionId, runId: target.runId,
      batchItem: { itemId: target.itemId, attemptId: target.attemptId, workItemId: target.workItemId },
    } } });
    expect(JSON.stringify([notices, question])).not.toMatch(/PRIVATE|acb-[a-f0-9]{32}|01\.dwg/);
    expect(f.capacity.available).toBe(0);
    expect(f.journal.size).toBe(0);
    const answer = { ...target, questionId: question.questionId, answer: '分段完成' };
    expect((await host.answerItemQuestion(f.access, answer)).status).toBe('accepted');
    expect((await host.answerItemQuestion(f.access, answer)).status).toBe('unavailable');
    await host.drain();
    const row = rows(await f.current())[0]!;
    expect(row.status).toBe('submitted');
    expect(row.workerAttempts).toHaveLength(1);
    expect(f.read.mock.calls[0]![0].dataRoot).toBe(f.read.mock.calls[1]![0].dataRoot);
    expect(f.read.mock.calls[1]![0].calls.map(c => c.toolName)).toEqual(['inspect_note', 'save_note']);
    expect(f.capacity.available).toBe(1);
  });

  it('C7/C8 真实工具可多次调用，同名附件按项隔离，整组回读且历史无重复', async () => {
    const f = await setup(2);
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    const ledger = await f.current();
    expect(f.onError.mock.calls).toEqual([]);
    expect(rows(ledger).map(r => r.status)).toEqual(['submitted', 'submitted']);
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.prompts).toHaveLength(2);
    for (const text of f.prompts) {
      expect(text).toContain('01.dwg');
      expect(text).toContain('检查交付');
      expect(text).not.toMatch(/仅调用一次|grant-1|处理目录|notes-reader/);
      expect(text).not.toContain(f.inputRoot);
    }
    for (const [i, row] of rows(ledger).entries()) {
      const locator = f.locator(ledger, i);
      const entry = row.workerAttempts![0]!;
      expect(entry.executionMode).toBe('agent-session-v1');
      const receipt = entry.submission!.receipt;
      expect(receipt.schemaVersion).toBe(2);
      expect(receipt.source).toMatchObject({ toolCallId: 'call-1', sessionResult: { toolName: 'save_note', buildId: 'edition-2' } });
      expect(receipt.outputs).toHaveLength(2);
      expect(await host.store.readStandaloneItemFile(locator, receipt.outputs[0]!.ref, collect)).toEqual(f.inputs[i]);
      const { readStandaloneWorkerSession } = await import('../standalone-worker-session');
      const history = await readStandaloneWorkerSession(f.access, locator);
      expect(history.status === 'available' && history.events.filter(e => e.type === 'tool').length).toBe(4);
    }
    for (const [req] of f.read.mock.calls) await expect(realpath(req.dataRoot)).rejects.toThrow();
    expect(f.capacity.available).toBe(2);
  });

  it('C8 仅当前有权用户能应答真实问题一次，等待时保留名额和原会话', async () => {
    const f = await setup(1, true);
    const host = f.create();
    await host.advance(f.target);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
    const locator = f.locator(await f.current());
    const query = () => host.readItemQuestion(f.access, locator);
    await vi.waitFor(async () => expect(await query()).toMatchObject({ status: 'available', questionId: 'call-1', question: '继续吗？' }));
    expect(f.capacity.available).toBe(0);
    expect(f.read).not.toHaveBeenCalled();
    const answer = { ...locator, questionId: 'call-1', answer: '好' };
    for (const invalid of [{ attemptId: 'old' }, { questionId: 'wrong' }, { sessionId: 'injected' }, { answer: '' }]) {
      expect(await host.answerItemQuestion(f.access, { ...answer, ...invalid })).toEqual({ status: 'unavailable' });
    }
    expect(await host.answerItemQuestion({ ...f.access, userId: 'other' }, answer)).toEqual({ status: 'unavailable' });
    expect(await f.create().answerItemQuestion(f.access, answer)).toEqual({ status: 'unavailable' });
    const replies = await Promise.all([host.answerItemQuestion(f.access, answer), host.answerItemQuestion(f.access, answer)]);
    expect(replies.map(r => r.status).sort()).toEqual(['accepted', 'unavailable']);
    await host.drain();
    expect(await query()).toEqual({ status: 'unavailable' });
    expect(rows(await f.current())[0]!.status).toBe('submitted');
    expect(f.read.mock.calls[0]![0].calls.map(c => c.callId)).toEqual(['call-0', 'call-1', 'call-2']);
    expect(f.capacity.available).toBe(1);
  });

  it('C7 未登记读取器、独立容量或恢复端口一律拒绝，不回退到工具模式', async () => {
    const f = await setup();
    expect(() => f.create({ capacity: undefined })).toThrow();
    expect(() => f.create({ recordItemCompletion: undefined })).toThrow();
    expect(() => f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: undefined } })).toThrow();
    expect(() => f.create({ dependencies: { ...f.dependencies, standaloneItemHost: {
      ...f.item, readSessionResult: vi.fn(),
    } } })).toThrow();
    const host = f.create();
    Object.assign(f.item, { readSessionResult: vi.fn() });
    await expect(host.advance(f.target)).rejects.toThrow();
    await host.drain();
    expect(rows(await f.current())[0]!.workerAttempts).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(['attempt', 'session', 'input', 'tool', 'call', 'build', 'missing', 'bytes', 'digest', 'exit', 'no-result'])(
    'C9 拒绝不可信的 %s，不登记任何文件，核实原执行退出后才释放',
    async fault => {
      const f = await setup();
      f.read.mockImplementation(async request => {
        const group = (await f.reader(request))!;
        const { source, attempt } = group;
        if (fault === 'no-result') return null;
        if (fault === 'attempt') return { ...group, attempt: { ...attempt, attemptId: 'earlier' } };
        if (fault === 'session') return { ...group, attempt: { ...attempt, sessionId: 'acb-' + 'a'.repeat(32) } };
        if (fault === 'input') return { ...group, source: { ...source, inputDigest: sha('other') } };
        if (fault === 'tool') return { ...group, source: { ...source, toolName: 'inspect_note' } };
        if (fault === 'call') return { ...group, source: { ...source, callId: 'unseen' } };
        if (fault === 'exit') return { ...group, stopped: false } as unknown as typeof group;
        if (fault === 'missing') return { ...group, files: group.files.slice(0, 1) };
        return { ...group, files: group.files.map((file, i) => !i ? file : {
          ...file, ...(fault === 'build' ? { buildId: 'edition-1' }
            : fault === 'bytes' ? { bytes: file.bytes + 1 } : { digest: sha('old') }),
        }) };
      });
      const host = f.create();
      await host.advance(f.target);
      await host.drain();
      const ledger = await f.current();
      expect(rows(ledger)[0]!.status).toBe('unknown');
      expect(f.capacity.available).toBe(0);
      expect(f.journal.size).toBe(0);
      expect(await host.store.readStandaloneItemResult(f.locator(ledger))).toEqual({ status: 'unavailable' });
      const { dataRoot } = f.read.mock.calls[0]![0];
      await expect(realpath(dataRoot)).resolves.toBe(dataRoot);
      const restarted = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
        attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
      }) } });
      const after = await restarted.recover({ ...f.target, operationId: 'exit' });
      expect(rows(after)[0]!.status).toBe('failed');
      expect(f.capacity.available).toBe(1);
      await expect(realpath(dataRoot)).rejects.toThrow();
    },
  );

  it('C9 取消后迟到的有效读取结果不晋升，停止确认不能释放执行名额', async () => {
    const f = await setup();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.read.mockImplementation(async request => {
      entered.resolve();
      await finish.promise;
      return f.reader(request);
    });
    const stop = vi.fn(async () => {});
    const host = f.create({ requestItemStop: stop });
    await host.advance(f.target);
    await entered.promise;
    const { dataRoot, signal } = f.read.mock.calls[0]![0];
    try {
      await host.cancel({ ...f.target, expectedRunRevision: (await f.current()).revision, operationId: 'cancel' });
      expect(stop).toHaveBeenCalledOnce();
      expect(signal.aborted).toBe(true);
      expect(f.capacity.available).toBe(0);
      await expect(realpath(dataRoot)).resolves.toBe(dataRoot);
    } finally { finish.resolve(); }
    await host.drain();
    const after = await f.current();
    expect(rows(after)[0]!.status).toBe('unknown');
    expect(f.journal.size).toBe(0);
    expect(f.capacity.available).toBe(0);
    const restarted = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
      attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
    }) } });
    const proof = await restarted.recover({ ...f.target, operationId: 'after-stop' });
    expect(rows(proof)[0]!.status).toBe('canceled');
    await expect(realpath(dataRoot)).rejects.toThrow();
    expect(f.capacity.available).toBe(1);
  });

  it('C9 取消或撤销授权后不允许通过历史应答，查询不重发', async () => {
    const f = await setup(1, true);
    const host = f.create();
    await host.advance(f.target);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
    const ledger = await f.current();
    const target = f.locator(ledger);
    const query = () => host.readItemQuestion(f.access, target);
    await vi.waitFor(async () => expect((await query()).status).toBe('available'));
    f.authorize.mockRejectedValueOnce(new Error('撤销'));
    const answer = { ...target, questionId: 'call-1', answer: '好' };
    expect((await host.answerItemQuestion(f.access, answer)).status).toBe('unavailable');
    await host.cancel({ ...f.target, expectedRunRevision: ledger.revision, operationId: 'cancel' });
    await host.drain();
    expect(await query()).toEqual({ status: 'unavailable' });
    expect((await host.answerItemQuestion(f.access, answer)).status).toBe('unavailable');
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.capacity.available).toBe(0);
    const restarted = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
      attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
    }) } });
    expect(rows(await restarted.recover({ ...f.target, operationId: 'proof' }))[0]!.status).toBe('canceled');
  });

  it('C9 已核验多次工具调用的回执在原提交中断后可恢复，重启不重发', async () => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = f.create();
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockRejectedValueOnce(new Error('中断'));
    await host.advance(f.target);
    await host.drain();
    host.close();
    expect(f.journal.size).toBe(1);
    const { dataRoot } = f.read.mock.calls[0]![0];
    await expect(realpath(dataRoot)).resolves.toBe(dataRoot);
    vi.setSystemTime(Date.now() + 300_000);
    const restarted = f.create();
    const result = await restarted.recover({ ...f.target, operationId: 'resume' });
    expect(rows(result)[0]!.status).toBe('submitted');
    expect(await restarted.recover({ ...f.target, operationId: 'again' })).toEqual(result);
    expect(f.prompts).toHaveLength(1);
    expect(f.capacity.available).toBe(1);
    expect((await restarted.store.readStandaloneItemResult(f.locator(result))).status).toBe('available');
    await expect(realpath(dataRoot)).rejects.toThrow();
  });

  it('C8 同名并发且问题编号相同，后项先应答先交付，首项保持原会话', async () => {
    const f = await setup(2, true);
    const host = f.create();
    await host.advance(f.target);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(4));
    const ledger = await f.current();
    const first = f.locator(ledger);
    const second = f.locator(ledger, 1);
    const ask = (index: number) => host.readItemQuestion(f.access, f.locator(ledger, index));
    await vi.waitFor(async () => expect([(await ask(0)).status, (await ask(1)).status]).toEqual(['available', 'available']));
    const answer = { ...second, questionId: 'call-1', answer: '好' };
    expect((await host.answerItemQuestion(f.access, { ...answer, itemId: first.itemId })).status).toBe('unavailable');
    expect((await host.answerItemQuestion(f.access, answer)).status).toBe('accepted');
    await vi.waitFor(async () => expect(rows(await f.current()).map(row => row.status)).toEqual(['running', 'submitted']));
    expect(f.read.mock.calls[0]![0].attempt.attemptId).toBe(second.attemptId);
    expect((await ask(0)).status).toBe('available');
    expect((await host.answerItemQuestion(f.access, { ...answer, ...first })).status).toBe('accepted');
    await host.drain();
    expect(rows(await f.current()).map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(f.read.mock.calls[1]![0].attempt.attemptId).toBe(first.attemptId);
  });

  it('C8 缺料经宿主证明已停止后才可重新认领，新会话同时收到原输入和本项补充', async () => {
    const f = await setup();
    const extra = Buffer.from('supplement');
    await writeFile(path.join(f.inputRoot, 'extra.txt'), extra);
    f.read.mockResolvedValueOnce(null);
    f.read.mockImplementation(async request => {
      expect(await readFile(path.join(request.agentBaseDir, '附件.txt'))).toEqual(extra);
      return f.reader(request);
    });
    const host = f.create({
      dependencies: { ...f.dependencies, standaloneItemHost: {
        ...f.item, authorizeSupplement: async scope => ({
          scope, digest: sha(extra), inputRoot: f.inputRoot, relativePath: 'extra.txt',
          inputBytes: extra.length, displayName: '附件.txt',
        }),
      } },
      inspectIssue: async attempt => ({ attempt, issue: { status: 'needs_input', stopped: true, reason: '需要补充资料' } }),
    });
    await host.advance(f.target);
    await host.drain();
    const before = await f.current();
    const original = rows(before)[0]!;
    expect(original.status).toBe('needs_input');
    await host.resumeItem(f.access, {
      ...f.locator(before), expectedItemRevision: original.revision, operationId: 'supplement',
      action: 'supplementItem', note: '本项补充说明', reference: 'extra-note',
    });
    await host.drain();
    const row = rows(await f.current())[0]!;
    expect(row.status).toBe('submitted');
    expect(row.workerAttempts).toHaveLength(2);
    expect(f.prompts[1]).toContain('本项补充说明');
    expect(f.prompts[1]).toContain('附件.txt');
    expect(f.read.mock.calls[0]![0].attempt.sessionId).not.toBe(f.read.mock.calls[1]![0].attempt.sessionId);
  });

  it('C9 关闭服务会停止补位，但已派发的受信交付仍能写回', async () => {
    const f = await setup();
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    f.read.mockImplementation(async request => {
      entered.resolve();
      await release.promise;
      return f.reader(request);
    });
    const host = f.create();
    await host.advance(f.target);
    await entered.promise;
    host.close();
    release.resolve();
    await host.drain();
    expect(rows(await f.current())[0]!.status).toBe('submitted');
    expect(f.capacity.available).toBe(1);
  });

  it.each(['text', 'preview', 'duplicate'] as const)('C9 %s 不能提供有效的出件来源', async variant => {
    const f = await setup(1, false, variant);
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.journal.size).toBe(0);
    const ledger = await f.current();
    expect(rows(ledger)[0]!.status).toBe('unknown');
    const next = f.create({ dependencies: { ...f.dependencies, inspectStandaloneItemRecovery: async ticket => ({
      attempt: ticket.attempt, ownerId: ticket.ownerId, state: 'exited', proofDigest: sha('exit'),
    }) } });
    expect(rows(await next.recover({ ...f.target, operationId: 'proof' }))[0]!.status).toBe('failed');
  });

  it('C9 附件快照前拒绝已换件的主输入，没有开始派发便能安全释放', async () => {
    const f = await setup();
    await writeFile(path.join(f.inputRoot, f.names[0]!), 'changed');
    const host = f.create();
    await host.advance(f.target);
    await host.drain();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(rows(await f.current())[0]!.status).toBe('failed');
    expect(f.capacity.available).toBe(1);
  });

  it('C9 即便授权名相同也不能切换旧尝试或替旧宿主核对', async () => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const legacy = f.restart({ standaloneItemHost: f.host });
    const parent = f.materialized.workItems[1]!;
    const grant = await legacy.claimStandaloneItems({
      ...f.target, workItemId: parent.id, expectedRunRevision: f.materialized.revision,
      expectedWorkItemRevision: parent.revision,
    });
    expect(rows(grant.ledger)[0]!.workerAttempts![0]!.executionMode).toBeUndefined();
    vi.setSystemTime(Date.now() + 300_000);
    const inspect = vi.fn(async ({ ownerId, attempt }: Parameters<NonNullable<typeof f.dependencies.inspectStandaloneItemRecovery>>[0]) =>
      ({ ownerId, attempt, state: 'not_dispatched' as const, proofDigest: sha('no dispatch') }));
    const host = f.create({ dependencies: {
      ...f.dependencies, standaloneItemHost: { ...f.item, toolName: f.host.toolName }, inspectStandaloneItemRecovery: inspect,
    } });
    const recovered = await host.recover({ ...f.target, operationId: 'old' });
    expect(recovered).toEqual(grant.ledger);
    expect(f.capacity.available).toBe(0);
    expect(inspect).not.toHaveBeenCalled();
    const prior = f.restart({ standaloneItemHost: f.host, inspectStandaloneItemRecovery: inspect });
    const previous = await prior.reconcileStandaloneItem({
      claim: grant.claims[0]!, expectedItemRevision: rows(recovered)[0]!.revision, operationId: 'legacy',
    });
    expect(rows(previous.ledger)[0]!.status).toBe('pending');
    await host.advance(f.target);
    await host.drain();
    expect(f.send).not.toHaveBeenCalled();
    expect(rows(await f.current())[0]!.workerAttempts).toHaveLength(1);
  });

  it('C9 已登记的多调用回执不可篡改调用凭据后重放', async () => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = f.create();
    vi.spyOn(host.store, 'submitStandaloneItemResult').mockRejectedValueOnce(new Error('中断'));
    await host.advance(f.target);
    await host.drain();
    vi.setSystemTime(Date.now() + 300_000);
    const proof = [...f.journal.values()][0]!;
    const fake = f.create({ dependencies: {
      ...f.dependencies, inspectStandaloneItemRecovery: async () => ({ ...proof, proofDigest: sha('foreign') }),
    } });
    const invalid = await fake.recover({ ...f.target, operationId: 'invalid' });
    expect(rows(invalid)[0]!.workerAttempts![0]!.submission).toBeUndefined();
    expect(f.capacity.available).toBe(0);
    expect(rows(await host.recover({ ...f.target, operationId: 'original' }))[0]!.status).toBe('submitted');
  });
});
