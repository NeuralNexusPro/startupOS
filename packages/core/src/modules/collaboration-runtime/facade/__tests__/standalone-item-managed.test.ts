// @vitest-environment node
import { link, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getModel, streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { readManagedItemSessionResult, StandaloneBoardHost, StandaloneItemCapacity,
  type StandaloneBoardHostOptions, type StandaloneItemSessionReader } from '../index';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';
import { toolName } from './standalone-batch-fixture';
import { bytes, collect, fixture, sha, userId } from './standalone-item-fixture';

vi.unmock('@originos/pi-agent-adapter');

const hosts: StandaloneBoardHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) { host.close(); await host.drain(); }
  const { agentManager } = await import('../../../../lib/features/agent/server');
  agentManager.destroyAll();
  vi.restoreAllMocks();
});

const output = 'output/notes.md';
const read = { name: 'read_file', arguments: { filePath: '01.txt' } };
const write = (filePath = output, content = '初稿') => ({ name: 'write_file', arguments: { filePath, content } });
const edit = (oldString = '初稿') => ({
  name: 'edit_file', arguments: { filePath: output, oldString, newString: '终稿 ✓' },
});
type Call = { name: string; arguments: Record<string, unknown> };

async function setup(script: (input: string) => Call[], count = 1, options: {
  artifactPath?: string; handoff?: boolean; maxConcurrency?: number; inspectIssue?: StandaloneBoardHostOptions['inspectIssue'];
} = {}) {
  const { artifactPath = output, handoff, maxConcurrency = count, inspectIssue } = options;
  const f = await fixture(count, maxConcurrency, false, handoff ? undefined : 'parent', {
    display: 'markdown', documents: true, path: artifactPath, files: {},
  });
  const { root, materialized } = f;
  const parent = materialized.workItems[1]!;
  const definition = path.join(root, 'agents', parent.assignedAgentId);
  const downstream: Buffer[] = [];
  vi.restoreAllMocks();
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture');
  vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
  const prompts: string[] = [];
  const tools = new Set<string>();
  const results: string[] = [];
  vi.mocked(streamSimple).mockImplementation((model, context) => {
    for (const tool of context.tools ?? []) tools.add(tool.name);
    const calls = context.messages.filter(m => m.role === 'toolResult');
    if (!calls.length) prompts.push(JSON.stringify(context.messages));
    else results.push(JSON.stringify(calls.at(-1)?.content));
    const input = JSON.stringify(calls[0]?.content ?? '').includes('附件-1') ? '乙' : '甲';
    const next = script(input)[calls.length];
    const message = {
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
      stopReason: next ? 'toolUse' : 'stop', content: next
        ? [{ type: 'toolCall', id: 'call-' + calls.length, ...next }]
        : [{ type: 'text', text: '{"success":true,"filePath":"output/notes.md"}' }],
      usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      result: async () => message,
    } as unknown as AssistantMessageEventStream;
  });
  const target = { definitionId: materialized.scope.definitionId, runId: materialized.runId };
  const contracts = new SolutionExecutionContractStore(root);
  const capacity = new StandaloneItemCapacity(maxConcurrency);
  const reader = vi.fn(readManagedItemSessionResult);
  const record = vi.fn(async () => {});
  const onError = vi.fn();
  const host = new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async value => contracts.verifyIntegrity(value),
  }, {
    root, capabilities: { supportsForEach: true }, capacity, recordItemCompletion: record, onError, inspectIssue,
    ports: { resolveIdentity: f.ports.resolveIdentity!, worker: {
      async execute(request) {
        const sessionId = standaloneWorkerSessionId(request);
        await request.onSessionStarted!(sessionId);
        const collection = request.upstreamArtifacts[0]!.collection!;
        for (const { itemId, artifacts } of collection.manifest.items) {
          downstream.push(await collection.readFile(itemId, artifacts[0]!.ref, collect));
        }
        await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), '已完成汇总');
        return { sessionId, evidenceText: '已完成汇总' };
      },
    } },
    dependencies: {
      standaloneBatchHost: { userId, toolName, authorize: async scope => ({
        scope, input: parent.batch!.source.input, batchId: parent.batch!.batchId, listInputs: f.listInputs,
      }) },
      standaloneItemHost: {
        userId, toolName: 'managed-files-v1', executionMode: 'agent-session-v1', authorize: f.authorize,
        readSessionResult: reader, isSessionReader: value => value === reader,
      },
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) => ({
        attempt, ownerId, state: 'exited', proofDigest: sha('confirmed exit'),
      }),
    },
  });
  hosts.push(host);
  const current = () => host.store.inspectStandaloneRun(target.definitionId, target.runId);
  const run = async () => {
    await host.advance(target);
    await host.drain();
    expect(onError.mock.calls).toEqual([]);
    return (await current()).workItems[1]!.batch!.items;
  };
  return {
    inputs: f.inputs, inputFile: path.join(f.inputRoot, f.names[0]!), definition,
    downstream, host, run, current, target, capacity, reader, record, prompts, results, tools, authorize: f.authorize,
  };
}

async function expectUnconfirmed(f: Awaited<ReturnType<typeof setup>>) {
  const rows = await f.run();
  expect(rows.map(row => row.status)).toEqual(rows.map(() => 'unknown'));
  expect(f.record).not.toHaveBeenCalled();
  expect(f.capacity.available).toBe(0);
  // Only the fixture's independent exit report can free the leases and temporary workspaces.
  await f.host.recover({ ...f.target, operationId: 'exit' });
  expect(f.capacity.available).toBe(rows.length);
}

async function withPrivateTool(dir: string, name: 'lookup_units' | 'export_note', run: () => Promise<void>) {
  await mkdir(path.join(dir, 'runtime'));
  try {
    await writeFile(path.join(dir, 'Tool.md'), `---\nruntimeModule: runtime/${name}.cjs\nallowedTools: [${name}]\n---\n`);
    await writeFile(path.join(dir, 'runtime', name + '.cjs'), `
      exports.createTools = async () => [{
        name:'${name}', label:'Test', description:'Test', category:'system', enabled:true,
        parameters:{type:'object',properties:{}},
        async execute() { return {content:[], details:{success:${name === 'lookup_units'}}}; }
      }];`);
    await run();
  } finally {
    await rm(path.join(dir, 'Tool.md'));
    await rm(path.join(dir, 'runtime'), { recursive: true });
  }
}

describe('ACB.8 C11 普通助手逐项文件交付', () => {
  it('无 Tool.md，按冻结的相对路径在隔离目录创建交付并回读', async () => {
    const f = await setup(() => [write('output/notes/result.md', '中文交付')], 1, { artifactPath: 'notes/result.md' });
    const [row] = await f.run();
    expect(f.prompts[0]).toContain('output/notes/result.md');
    expect(f.prompts[0]).not.toMatch(/write_file|edit_file|managed-files-v1/);
    expect(row!.status, f.results.join('\n')).toBe('submitted');
    const entry = row!.workerAttempts![0]!;
    const receipt = entry.submission!.receipt;
    expect(receipt.source).toMatchObject({ toolCallId: 'call-0', sessionResult: { toolName: 'write_file' } });
    const buffer = Buffer.from('中文交付');
    expect(receipt.outputs).toEqual([expect.objectContaining({ displayName: 'result.md', bytes: buffer.length, digest: sha(buffer) })]);
    const locator = { ...f.target, workItemId: row!.workItemId, itemId: row!.itemId, attemptId: receipt.source.attemptId };
    expect(await f.host.store.readStandaloneItemFile(locator, receipt.outputs[0]!.ref, collect)).toEqual(buffer);
    expect(await readManagedItemSessionResult(f.reader.mock.calls[0]![0])).toBeNull();
  });

  it('仅有内置工具，两项并发读取同名文档并写入、编辑同一路径，只交付最终版本', async () => {
    const f = await setup(input => [read, write(output, input + ' 初稿'), edit(), write('output/draft.md', '草稿')], 2);
    const config = path.join(f.definition, 'Tool.md');
    await writeFile(config, '---\nallowedTools: [read_file, write_file, edit_file]\n---\n');
    const rows = await f.run();
    expect(rows.map(row => row.status), f.results.join('\n')).toEqual(['submitted', 'submitted']);
    expect(new Set(f.reader.mock.calls.map(([r]) => r.agentBaseDir)).size).toBe(2);
    for (const [index, row] of rows.entries()) {
      const receipt = row.workerAttempts![0]!.submission!.receipt;
      const buffer = Buffer.from((index ? '乙' : '甲') + ' 终稿 ✓');
      expect(receipt.source).toMatchObject({
        digest: sha(f.inputs[index]!), toolCallId: 'call-2', sessionResult: { toolName: 'edit_file' },
      });
      expect(receipt.outputs).toEqual([expect.objectContaining({ displayName: 'notes.md', digest: sha(buffer), bytes: buffer.length })]);
      const locator = { ...f.target, workItemId: row.workItemId, itemId: row.itemId, attemptId: receipt.source.attemptId };
      expect(await f.host.store.readStandaloneItemFile(locator, receipt.outputs[0]!.ref, collect)).toEqual(buffer);
    }
    expect(f.prompts.every(prompt => prompt.includes(output) && !prompt.includes('output/output/'))).toBe(true);
    await rm(config);
  });

  it('同一路径覆盖后，普通下游从已验收集合读到最后写入的字节', async () => {
    const f = await setup(() => [write(), write(output, '最终文件')], 1, { handoff: true });
    const [row] = await f.run();
    expect(row!.workerAttempts![0]!.submission!.receipt.source.toolCallId).toBe('call-1');
    expect(f.downstream).toEqual([Buffer.from('最终文件')]);
    expect((await f.current()).status).toBe('completed');
  });

  it.each([
    ['伪造成功回复', []],
    ['越界', [write('output/../notes.md')]],
    ['缺件', [write('output/other/notes.md')]],
    ['空文件', [write(output, '')]],
    ['最后编辑失败', [write(), edit('不存在')]],
    ['删除', [write(), { name: 'delete_file', arguments: { filePath: output } }]],
  ] as const)('%s 仅内置工具正常退出后可重试，不提交旧文件', async (_case, calls) => {
    const f = await setup(() => [...calls]);
    const [row] = await f.run();
    expect(row!.status).toBe('failed');
    expect(row!.workerAttempts![0]!.issue).toMatchObject({ status: 'failed', stopped: true });
    expect(f.record).not.toHaveBeenCalled();
    expect(f.capacity.available).toBe(1);
  });

  it('仅阅读后正常结束，释放唯一名额让后项补位，重试只重开原失败项', async () => {
    let retry = false;
    const f = await setup(input => input === '甲' && !retry ? [read] : [read, write(output, input)],
      2, { maxConcurrency: 1 });
    const [first, second] = await f.run();
    expect([first!.status, second!.status]).toEqual(['failed', 'submitted']);
    const prior = first!.workerAttempts![0]!;
    expect(prior.issue).toMatchObject({ status: 'failed', stopped: true });
    expect(f.reader.mock.calls[0]![0].calls.map(call => call.toolName)).toEqual(['read_file']);
    expect(f.capacity.available).toBe(1);
    expect(f.record).toHaveBeenCalledOnce();
    retry = true;
    await f.host.resumeItem({ ...f.target, userId }, {
      ...f.target, workItemId: first!.workItemId, itemId: first!.itemId, action: 'retryItem',
      expectedItemRevision: first!.revision, attemptId: prior.attemptId, operationId: 'retry-first',
    });
    await f.host.drain();
    const after = (await f.current()).workItems[1]!.batch!.items;
    expect(after.map(row => row.status)).toEqual(['submitted', 'submitted']);
    expect(after[0]!.workerAttempts).toHaveLength(2);
    expect(after[0]!.workerAttempts![1]!.expectedSessionId).not.toBe(prior.expectedSessionId);
    expect(after[1]!.workerAttempts).toEqual(second!.workerAttempts);
    expect(f.record).toHaveBeenCalledTimes(2);
  });

  it('仅阅读后受信宿主的缺料报告优先于本地失败', async () => {
    const issue = { status: 'needs_input', stopped: true, reason: '需补充资料' } as const;
    const f = await setup(() => [read], 1, { inspectIssue: async attempt => ({ attempt, issue }) });
    const [row] = await f.run();
    expect(row!.workerAttempts![0]!.issue).toMatchObject(issue);
    expect(f.capacity.available).toBe(1);
  });

  it('退出报告引用其他尝试时不能用本地失败覆盖', async () => {
    const f = await setup(() => [read], 1, { inspectIssue: async attempt => ({
      attempt: { ...attempt, attemptId: 'foreign' }, issue: { status: 'failed', stopped: true, reason: '执行失败' },
    }) });
    await expectUnconfirmed(f);
  });

  it.each(['reject', 'discard', 'throw', 'revoke'] as const)('读取器 %s 不能推定交付安全失败', async fault => {
    const f = await setup(() => fault === 'throw' || fault === 'revoke' ? [read] : [write()]);
    f.reader.mockImplementation(async request => {
      if (fault === 'reject') return null;
      if (fault === 'throw') throw new Error('读取异常');
      const group = await readManagedItemSessionResult(request);
      if (fault === 'revoke') f.authorize.mockRejectedValueOnce(new Error('授权失效'));
      return fault === 'discard' ? null : group;
    });
    await expectUnconfirmed(f);
    expect(f.reader).toHaveBeenCalledOnce();
  });

  it('中间文件回执和同名残留文件不能拼成交付', async () => {
    const f = await setup(() => [write('output/draft.md')]);
    f.reader.mockImplementation(async request => {
      await writeFile(path.join(request.agentBaseDir, output), '初稿');
      return readManagedItemSessionResult(request);
    });
    await expectUnconfirmed(f);
    expect(f.reader).toHaveBeenCalledOnce();
  });

  it.each(['empty', 'failed-edit'] as const)('%s 遗留版本被替换时不认定为已核验的失败', async fault => {
    const f = await setup(() => fault === 'empty' ? [write(output, '')] : [write(), edit('不存在')]);
    f.reader.mockImplementation(async request => {
      const file = path.join(request.agentBaseDir, output);
      await writeFile(file + '.new', await readFile(file));
      await rename(file + '.new', file);
      return readManagedItemSessionResult(request);
    });
    await expectUnconfirmed(f);
    expect(f.reader).toHaveBeenCalledOnce();
  });

  it.each(['rewrite', 'replace', 'hardlink', 'symlink', 'parent', 'late'] as const)(
    '%s 工具结束后换件、改写或增加链接不交付',
    async fault => {
      const f = await setup(() => [write()]);
      let changed = false;
      f.reader.mockImplementation(async request => {
        const file = path.join(request.agentBaseDir, output);
        const other = path.join(request.dataRoot, 'other');
        const group = fault === 'late' ? await readManagedItemSessionResult(request) : null;
        if (fault === 'parent') {
          await rename(path.dirname(file), other);
          await symlink(other, path.dirname(file));
        } else if (fault === 'hardlink') await link(file, other);
        else if (fault === 'symlink') {
          await rename(file, other);
          await symlink(other, file);
        } else if (fault === 'replace') {
          await writeFile(other, await readFile(file));
          await rename(other, file);
        } else await writeFile(file, '改写');
        changed = fault !== 'late' || !!group;
        return group ?? readManagedItemSessionResult(request);
      });
      await expectUnconfirmed(f);
      expect(changed).toBe(true);
    },
  );

  it('归档字节流结束后、确认交付前原文件被更换时拒绝提交', async () => {
    const f = await setup(() => [write()]);
    let replaced = false;
    f.reader.mockImplementation(async request => {
      const group = await readManagedItemSessionResult(request);
      if (!group) return null;
      return { ...group, files: group.files.map(file => ({
        ...file,
        async *read() {
          yield* file.read();
          await writeFile(path.join(request.agentBaseDir, output), '替换');
          replaced = true;
        },
      })) };
    });
    await expectUnconfirmed(f);
    expect(replaced).toBe(true);
  });

  it('读取器转接时不能用自洽的字节和摘要替换真实工具写入', async () => {
    const f = await setup(() => [write()]);
    const fake = Buffer.from('伪造');
    f.reader.mockImplementation(async request => {
      const group = await readManagedItemSessionResult(request);
      if (!group) return null;
      return { ...group, files: group.files.map(file => ({
        ...file, bytes: fake.length, digest: sha(fake), read: () => bytes(fake),
      })) };
    });
    await expectUnconfirmed(f);
    expect(f.reader).toHaveBeenCalledOnce();
  });

  it('工具已完成后，原获准输入被同名同内容的新版本替换也不能交付', async () => {
    const f = await setup(() => [write()]);
    let replaced = false;
    f.reader.mockImplementation(async request => {
      const group = await readManagedItemSessionResult(request);
      await writeFile(f.inputFile + '.new', f.inputs[0]!);
      await rename(f.inputFile + '.new', f.inputFile);
      replaced = !!group;
      return group;
    });
    await expectUnconfirmed(f);
    expect(replaced).toBe(true);
  });

  it('相同调用号下跨项交换工具事件和工作区仍被拒绝', async () => {
    const f = await setup(input => [read, write(output, input)], 2);
    const first = Promise.withResolvers<Parameters<StandaloneItemSessionReader>[0]>();
    const second = Promise.withResolvers<Parameters<StandaloneItemSessionReader>[0]>();
    f.reader.mockImplementation(async request => {
      const [own, other] = request.input.digest === sha(f.inputs[0]!) ? [first, second] : [second, first];
      own.resolve(request);
      const { agentBaseDir, dataRoot, calls } = await other.promise;
      return readManagedItemSessionResult({ ...request, agentBaseDir, dataRoot, calls });
    });
    await expectUnconfirmed(f);
    expect(f.reader).toHaveBeenCalledTimes(2);
    expect(await Promise.all(f.reader.mock.results.map(result => result.value))).toEqual([null, null]);
  });

  it('未调用的私有工具不阻断普通交付，仍只提交真实的最后一次编辑', async () => {
    const f = await setup(() => [read, write(), edit()]);
    await withPrivateTool(f.definition, 'lookup_units', async () => {
      const [row] = await f.run();
      expect(f.tools.has('lookup_units')).toBe(true);
      expect(f.reader.mock.calls[0]![0].calls.map(call => call.toolName)).toEqual(['read_file', 'write_file', 'edit_file']);
      expect(row!.status).toBe('submitted');
      const receipt = row!.workerAttempts![0]!.submission!.receipt;
      expect(receipt.source).toMatchObject({ toolCallId: 'call-2', sessionResult: { toolName: 'edit_file' } });
      expect(receipt.outputs).toEqual([expect.objectContaining({ displayName: 'notes.md', digest: sha('终稿 ✓') })]);
      expect(f.capacity.available).toBe(1);
    });
  });

  it.each(['export_note', 'lookup_units'] as const)('私有工具 %s 已调用时不提示占位文件，不接纳普通文件替代', async name => {
    const native = { name, arguments: {} };
    const f = await setup(() => name === 'export_note' ? [write(), native] : [native, write()]);
    await withPrivateTool(f.definition, name, async () => {
      await expectUnconfirmed(f);
      expect(f.prompts[0]).not.toContain('output/');
      expect(f.reader.mock.calls[0]![0].calls.map(call => call.toolName))
        .toEqual(name === 'export_note' ? ['write_file', name] : [name, 'write_file']);
    });
  });

  it.each(['read', 'lookup_units'] as const)('提问前调用 %s，等待应答不释放，应答后按整段会话判定', async first => {
    const ask = { name: 'ask_user_question', arguments: {
      question: '继续处理吗？', options: [{ label: '继续', description: '继续处理' }], multiSelect: false,
    } };
    const f = await setup(() => first === 'read' ? [read, ask] : [{ name: first, arguments: {} }, ask, write()]);
    await withPrivateTool(f.definition, 'lookup_units', async () => {
      const access = { ...f.target, userId };
      await f.host.advance(f.target);
      await vi.waitFor(() => expect(f.tools.has('lookup_units')).toBe(true));
      const [row] = (await f.current()).workItems[1]!.batch!.items;
      const target = { ...f.target, workItemId: row!.workItemId, itemId: row!.itemId,
        attemptId: row!.workerAttempts![0]!.attemptId };
      await vi.waitFor(async () => expect(await f.host.readItemQuestion(access, target))
        .toMatchObject({ status: 'available', questionId: 'call-1' }));
      expect(f.capacity.available).toBe(0);
      expect(f.reader).not.toHaveBeenCalled();
      expect(await f.host.answerItemQuestion(access, { ...target, questionId: 'call-1', answer: '继续' }))
        .toMatchObject({ status: 'accepted' });
      await f.host.drain();
      const [after] = (await f.current()).workItems[1]!.batch!.items;
      expect(after!.workerAttempts).toHaveLength(1);
      expect(after!.status).toBe(first === 'read' ? 'failed' : 'unknown');
      expect(f.capacity.available).toBe(first === 'read' ? 1 : 0);
      expect(f.record).not.toHaveBeenCalled();
      if (first !== 'read') await f.host.recover({ ...f.target, operationId: 'exit' });
    });
  });

  it.each(['written', 'read-only'] as const)('%s 取消时不提交迟到结果，不能按正常退出释放', async action => {
    const f = await setup(() => action === 'written' ? [write()] : [read]);
    let canceled = false;
    f.reader.mockImplementation(async request => {
      const result = await readManagedItemSessionResult(request);
      await f.host.cancel({ ...f.target, expectedRunRevision: (await f.current()).revision, operationId: 'cancel' });
      canceled = !!result === (action === 'written') && request.signal.aborted;
      return result;
    });
    await expectUnconfirmed(f);
    expect(canceled).toBe(true);
  });
});
