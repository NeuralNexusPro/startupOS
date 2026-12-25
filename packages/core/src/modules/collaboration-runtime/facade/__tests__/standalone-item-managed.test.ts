// @vitest-environment node
import { link, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getModel, streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { readManagedItemSessionResult, StandaloneBoardHost, StandaloneItemCapacity,
  type StandaloneItemSessionReader } from '../index';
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
type Call = { name: string; arguments: Record<string, string> };

async function setup(script: (input: string) => Call[], count = 1, artifactPath = output, handoff = false) {
  const f = await fixture(count, count, false, handoff ? undefined : 'parent', {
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
  const results: string[] = [];
  vi.mocked(streamSimple).mockImplementation((model, context) => {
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
  const capacity = new StandaloneItemCapacity(count);
  const reader = vi.fn(readManagedItemSessionResult);
  const record = vi.fn(async () => {});
  const onError = vi.fn();
  const host = new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async value => contracts.verifyIntegrity(value),
  }, {
    root, capabilities: { supportsForEach: true }, capacity, recordItemCompletion: record, onError,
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
    downstream, host, run, current, target, capacity, reader, record, prompts, results,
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

describe('ACB.8 C11 普通助手逐项文件交付', () => {
  it('无 Tool.md，按冻结的相对路径在隔离目录创建交付并回读', async () => {
    const f = await setup(() => [write('output/notes/result.md', '中文交付')], 1, 'notes/result.md');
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
    const f = await setup(() => [write(), write(output, '最终文件')], 1, output, true);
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
  ] as const)('%s 不提交旧文件、不提前释放名额', async (_case, calls) => {
    const f = await setup(() => [...calls]);
    await expectUnconfirmed(f);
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

  it('原生工具失败时不提示另写占位文件，不接纳普通文件替代', async () => {
    const f = await setup(() => [write(), { name: 'export_note', arguments: {} }]);
    const dir = f.definition;
    await mkdir(path.join(dir, 'runtime'));
    await writeFile(path.join(dir, 'Tool.md'), '---\nruntimeModule: runtime/native.cjs\nallowedTools: [export_note]\n---\n');
    await writeFile(path.join(dir, 'runtime/native.cjs'), `
      exports.createTools = async () => [{
        name:'export_note', label:'Export', description:'Export', category:'system', enabled:true,
        parameters:{type:'object',properties:{}},
        async execute() { return {content:[], details:{success:false}}; }
      }];`);
    try {
      await expectUnconfirmed(f);
      expect(f.prompts[0]).not.toContain('output/');
      expect(f.reader.mock.calls[0]![0].calls.map(call => call.toolName)).toEqual(['write_file', 'export_note']);
    } finally {
      await rm(path.join(dir, 'Tool.md'));
      await rm(path.join(dir, 'runtime'), { recursive: true });
    }
  });

  it('已读到真实回执后取消，迟到结果不提交', async () => {
    const f = await setup(() => [write()]);
    let canceled = false;
    f.reader.mockImplementation(async request => {
      const result = await readManagedItemSessionResult(request);
      await f.host.cancel({ ...f.target, expectedRunRevision: (await f.current()).revision, operationId: 'cancel' });
      canceled = !!result && request.signal.aborted;
      return result;
    });
    await expectUnconfirmed(f);
    expect(canceled).toBe(true);
  });
});
