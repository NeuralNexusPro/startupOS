// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { agentManager } from '@originos/core/lib/features/agent/server';
import { publishAgentCollaboration, saveAgentCollaboration, type BoardLaunchRequest } from '@originos/core/lib/features/agent-collaboration';
import { launch as launchAgent } from '@originos/core/lib/features/services/launcher';
import {
  StandaloneBoardHost, StandaloneItemCapacity, type StandaloneBatchGrant, type StandaloneBatchItem,
  type StandaloneItemAnswer, type StandaloneItemCompletionProof, type StandaloneItemLocator,
  type StandaloneItemSessionHost, type StandaloneItemSessionReader, type StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';
import { streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { afterEach, beforeEach, describe, expect, it, vi, type MockedFunction } from 'vitest';

import {
  boardDefinitionHost, boardStore, registerWebBoardHost, type WebBoardHostOptions,
} from '@/services/agent-collaboration/board-host';

import { GET, PATCH, POST } from '../route';

vi.mock('@originos/pi-agent-adapter/ai', () => ({
  getModel: vi.fn(() => { throw new Error('offline'); }), streamSimple: vi.fn(), completeSimple: vi.fn(),
}));

const origin = 'http://localhost';
const url = `${origin  }/api/agent-collaborations/runs`;
const definitionId = 'notes';
const userId = 'default';
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const question = { question: '保留原文吗？', options: [{ label: '保留', description: '沿用原文' }], multiSelect: false };
const questionId = 'call-1';
const unavailable = { status: 'unavailable' };
const post = (command: object, headers: HeadersInit = { origin }, suffix = ''): Promise<Response> =>
  POST(new Request(url + suffix, { method: 'POST', headers, body: JSON.stringify(command) }));
const get = (target: StandaloneItemLocator, headers: HeadersInit = { origin }, suffix = ''): Promise<Response> =>
  GET(new Request(`${url}?${new URLSearchParams({ view: 'itemQuestion', ...target })}${suffix}`, { headers }));
const answer = (target: StandaloneItemLocator): StandaloneItemAnswer & { action: 'answerItemQuestion' } =>
  ({ ...target, action: 'answerItemQuestion', questionId, answer: '保留' });
const launch = (): BoardLaunchRequest & { action: 'launch' } =>
  ({ action: 'launch', definitionId, version: 1, requestId: randomUUID(), message: '处理便笺' });
const supportsItems = (): boolean => boardDefinitionHost(userId).capabilities.supportsForEach;
const rows = (ledger: StandaloneRunLedger): readonly StandaloneBatchItem[] => ledger.workItems[1]!.batch!.items;
const locator = (ledger: StandaloneRunLedger, index = 0): StandaloneItemLocator => {
  const row = rows(ledger)[index]!;
  return { definitionId, runId: ledger.runId, workItemId: row.workItemId, itemId: row.itemId,
    attemptId: row.workerAttempts!.at(-1)!.attemptId };
};

async function reply(response: Response, status = 200): Promise<unknown> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  const text = await response.text();
  expect(text).not.toMatch(/PRIVATE|acb-[a-f0-9]{32}|sessionId|inputRef|toolName|ownerId|agentBaseDir|"answer"/);
  return JSON.parse(text).data;
}

let root: string;
let service: ReturnType<typeof registerWebBoardHost> | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-web-notes-')));
  vi.stubEnv('DATA_ROOT', root);
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture');
  for (const id of ['list', 'writer']) {
    const dir = path.join(root, 'agents', id);
    await mkdir(path.join(dir, 'runtime'), { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), `---\nagentType: assistant\n---\n${  id}`);
    const tools = id === 'list' ? ['list_notes'] : ['inspect_note', 'save_note'];
    await writeFile(path.join(dir, 'Tool.md'), `---\nruntimeModule: runtime/tools.cjs\nallowedTools: [${tools}]\n---\n`);
    const execute = id === 'list' ? `
      return { content: [], details: { source: params.source, manifest: {
        schemaVersion: 1, batchId: params.batchId, entries: params.inputs, exclusions: [],
      } } };` : `
      const input = await fs.readFile(path.join(agentBaseDir, 'note.txt'));
      if (name === 'save_note') await fs.writeFile(path.join(dataRoot, 'result'), input);
      return { content: [{ type: 'text', text: '完成' }], details: {
        digest: crypto.createHash('sha256').update(input).digest('hex'), buildId: 'edition-1',
      } };`;
    await writeFile(path.join(dir, 'runtime/tools.cjs'), `
      const fs = require('node:fs/promises'), path = require('node:path'), crypto = require('node:crypto');
      exports.createTools = async ({ agentBaseDir, dataRoot }) => ${JSON.stringify(tools)}.map(name => ({
        name, label: name, description: name, category: 'system', enabled: true, parameters: { type: 'object', properties: {} },
        async execute(callId, params) { ${execute} }
      }));`);
  }
  await saveAgentCollaboration({
    id: definitionId, name: '便笺', status: 'draft', goal: '处理便笺', finalDeliverable: '归档',
    deliveries: ['list', 'writer'].map((id, i) => ({
      id, title: id, artifactName: id, agentId: id, externalInputs: i ? [] : ['便笺'],
      dependsOn: i ? ['list'] : [], requiresHitl: false, artifactPath: `output/${id}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      ...(i ? { execution: { mode: 'forEach' as const, maxConcurrency: 2 } } : {}),
      notificationConnectorIds: [],
    })),
  });
  await publishAgentCollaboration(definitionId, root, undefined, { supportsForEach: true });

  // Use real Pi sessions and tool events. Only the provider's reply stream is scripted.
  vi.mocked(streamSimple).mockReset().mockImplementation((model, context) => {
    const n = context.messages.filter(m => m.role === 'toolResult').length;
    const name = context.tools?.some(t => t.name === 'list_notes') ? 'list_notes'
      : ['inspect_note', 'ask_user_question', 'save_note'][n];
    const message = {
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
      stopReason: name ? 'toolUse' : 'stop',
      content: name ? [{ type: 'toolCall', id: `call-${  n}`, name, arguments: n === 1 ? question : {} }]
        : [{ type: 'text', text: '已完成。' }],
      usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      result: async () => message,
    } as unknown as AssistantMessageEventStream;
  });
});

afterEach(async () => {
  service?.close();
  await service?.drain();
  service = undefined;
  agentManager.destroyAll();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

interface NativeHost {
  options: WebBoardHostOptions<StandaloneItemSessionHost>;
  item: StandaloneItemSessionHost;
  reader: MockedFunction<StandaloneItemSessionReader>;
  authorize: MockedFunction<StandaloneItemSessionHost['authorize']>;
  listInputs: StandaloneBatchGrant['listInputs'];
  capacity: StandaloneItemCapacity;
  journal: Map<string, StandaloneItemCompletionProof>;
  errors: MockedFunction<WebBoardHostOptions['onError']>;
  trust(value: boolean): void;
}

async function nativeHost(count = 1): Promise<NativeHost> {
  const inputs = ['first', 'second'].slice(0, count);
  for (const input of inputs) {await writeFile(path.join(root, input), input);}
  const listInputs = vi.fn(async () => inputs.map(inputRef => ({ inputRef, displayName: 'note.txt', digest: sha(inputRef) })));
  const read: StandaloneItemSessionReader = async ({ attempt, input, calls, dataRoot }) => {
    const last = calls.at(-1)!;
    const { digest: inputDigest, buildId } = last.details as { digest: string; buildId: string };
    const data = await readFile(path.join(dataRoot, 'result'));
    if (last.toolName !== 'save_note' || inputDigest !== input.digest || sha(data) !== input.digest) {return null;}
    const source = { toolName: last.toolName, callId: last.callId, buildId, inputDigest };
    return { attempt, stopped: true, source, expectedFiles: ['note.txt'], files: [{
      ...source, displayName: 'note.txt', digest: sha(data), bytes: data.length, async *read(): AsyncIterable<Uint8Array> { yield data; },
    }] };
  };
  const reader = vi.fn(read);
  const grant: StandaloneItemSessionHost['authorize'] = async scope => ({
    scope, inputRoot: root, relativePath: scope.inputRef, inputBytes: scope.inputRef.length,
  });
  const authorize = vi.fn(grant);
  let trusted = true;
  const item: StandaloneItemSessionHost = {
    executionMode: 'agent-session-v1', userId, toolName: 'notes-reader',
    readSessionResult: reader, isSessionReader: fn => trusted && fn === reader, authorize,
  };
  const journal = new Map<string, StandaloneItemCompletionProof>();
  const capacity = new StandaloneItemCapacity(count);
  const errors = vi.fn();
  const options: WebBoardHostOptions<StandaloneItemSessionHost> = {
    capacity, onError: errors, capabilities: { supportsForEach: true },
    async recordItemCompletion(proof) { journal.set(proof.attempt.claimOperationId, structuredClone(proof)); },
    dependencies: {
      standaloneItemHost: item, standaloneBatchHost: {
        toolName: 'list_notes', userId, authorize: async scope => ({
          scope, batchId: 'notes', input: { kind: 'directory', ref: 'grant' }, listInputs,
        }),
      },
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        journal.get(attempt.claimOperationId) ?? { attempt, ownerId, state: 'unknown' },
    },
  };
  return { options, item, reader, journal, authorize, capacity, listInputs, errors, trust(value): void { trusted = value; } };
}

async function start(count = 1): Promise<NativeHost & {
  target: StandaloneItemLocator; runId: string; current(): Promise<StandaloneRunLedger>;
}> {
  const f = await nativeHost(count);
  service = registerWebBoardHost(f.options);
  await service.ready;
  expect(supportsItems()).toBe(true);
  const launched = await post(launch());
  expect(launched.status).toBe(201);
  const { data: { runId } }: { data: { runId: string } } = await launched.json();
  const current = (): Promise<StandaloneRunLedger> => boardStore().inspectStandaloneRun(definitionId, runId);
  await vi.waitFor(async () => {
    expect(f.errors.mock.calls).toEqual([]);
    const ledger = await current();
    expect(ledger.workItems[1]?.batch?.items.filter(r => r.workerAttempts?.[0]?.confirmedAt)).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      const target = locator(ledger, i);
      expect(await reply(await get(target, { 'sec-fetch-site': 'same-origin' }))).toEqual({
        ...target, ...question, type: 'ask_user_question', questionId, status: 'available',
      });
    }
  }, { timeout: 4000 });
  return { ...f, current, target: locator(await current()), runId };
}

describe('ACB.8 Web 逐项原生会话', () => {
  it('C7 同一助手的普通会话沿用原目录与工具，不占用宿主容量或写入回执', async () => {
    const f = await nativeHost();
    const dir = path.join(root, 'agents', 'writer');
    await writeFile(path.join(dir, 'note.txt'), 'first');
    const opened = await launchAgent({ entryId: 'writer', entryType: 'agent', userId });
    expect(opened.baseDir).toBe(dir);
    const ordinary = agentManager.getAgent(opened.sessionId)!;
    const inspect = ordinary.getTools().find(tool => tool.name === 'inspect_note')!;
    expect((await inspect.execute('before', {})).details).toMatchObject({ digest: sha('first') });
    service = registerWebBoardHost(f.options);
    await service.ready;
    expect(agentManager.getAgent(opened.sessionId)).toBe(ordinary);
    expect((await ordinary.getTools().find(tool => tool.name === 'save_note')!.execute('after', {})).details)
      .toMatchObject({ digest: sha('first') });
    expect(await readFile(path.join(root, 'result'), 'utf8')).toBe('first');
    expect(f.reader).not.toHaveBeenCalled();
    expect(f.journal.size).toBe(0);
    expect(f.capacity.available).toBe(1);
  });

  it('C7 宿主限制的流程不列为可发起，登记后替换授权函数也不能放行', async () => {
    const { options } = await nativeHost();
    const capabilities = { supportsForEach: true, permitsBatch: (): boolean => false };
    service = registerWebBoardHost({ ...options, capabilities });
    expect(await boardDefinitionHost(userId).launchable()).toEqual([]);
    expect((await post(launch())).status).toBe(400);
    capabilities.permitsBatch = (): boolean => true;
    expect(supportsItems()).toBe(false);
    expect((await post(launch())).status).toBe(400);
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('C7 仅显式受信且具备恢复、日志、容量和实际读取器的宿主可发起，不能切回旧工具', async () => {
    const { options, item, reader } = await nativeHost();
    const { dependencies } = options;
    for (const invalid of [
      { capabilities: undefined }, { capacity: undefined }, { recordItemCompletion: undefined },
      { dependencies: { ...dependencies, inspectStandaloneItemRecovery: undefined } },
      ...[{ readSessionResult: undefined }, { readSessionResult: vi.fn() }, { isSessionReader: undefined }, { authorizeSupplement: 'invalid' },
        { executionTool: { execute: vi.fn() } }, { executionMode: undefined, isIsolatedTool: (): boolean => true },
      ].map(fields => ({ dependencies: { ...dependencies, standaloneItemHost: { ...item, ...fields } } })),
      { isolatedItemTool: vi.fn() },
    ]) {
      service = registerWebBoardHost(Object.assign({ ...options }, invalid));
      await service.ready;
      expect(supportsItems()).toBe(false);
      expect((await post(launch())).status).toBe(400);
      service.close();
    }
    expect(() => registerWebBoardHost({ ...options, dependencies: {
      ...dependencies, standaloneItemHost: { ...item, userId: 'other' },
    } })).toThrow('授权');
    service = registerWebBoardHost(options);
    expect(supportsItems()).toBe(true);
    expect(boardDefinitionHost('other').capabilities.supportsForEach).toBe(false);
    for (const [object, key, replacement] of [
      [item, 'readSessionResult', vi.fn()], [item, 'isSessionReader', (): boolean => true], [item, 'userId', 'other'],
      [item, 'toolName', 'other'], [item, 'executionMode', undefined], [item, 'authorize', vi.fn()],
      [dependencies, 'standaloneItemHost', { ...item }], [dependencies, 'standaloneBatchHost', { ...dependencies.standaloneBatchHost }],
      [dependencies, 'inspectStandaloneItemRecovery', vi.fn()], [options, 'recordItemCompletion', vi.fn()],
      [options, 'capacity', new StandaloneItemCapacity(1)],
    ] as const) {
      const original = Reflect.get(object, key);
      Reflect.set(object, key, replacement);
      expect(supportsItems()).toBe(false);
      expect((await post(launch())).status).toBe(400);
      Reflect.set(object, key, original);
    }
    expect((await post({ ...launch(), executionMode: item.executionMode, readSessionResult: 'fake' })).status).toBe(400);
    expect(reader).not.toHaveBeenCalled();
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('C8 严格校验同源、字段和尝试，拒绝请求指定会话、执行模式或主体', async () => {
    const target = { definitionId, runId: 'run', workItemId: 'run:writer', itemId: `item-${  sha('x')}`, attemptId: 'attempt' };
    const command = answer(target);
    for (const headers of [{}, { origin: 'https://other.example' }, { origin, 'x-user-id': 'other' },
      { origin, 'sec-fetch-site': 'cross-site' }, { origin, 'x-forwarded-for': '192.0.2.1' }] as HeadersInit[]) {
      await reply(await get(target, headers), 403);
      await reply(await post(command, headers), 403);
    }
    await reply(await post(command, { 'sec-fetch-site': 'same-origin' }), 403);
    for (const extra of ['sessionId', 'userId', 'executionMode', 'readSessionResult', 'extra']) {
      await reply(await get(target, { origin }, `&${  extra  }=PRIVATE`), 400);
      await reply(await post({ ...command, [extra]: 'PRIVATE' }), 400);
    }
    await reply(await get(target, { origin }, '&attemptId=other'), 400);
    await reply(await get({ ...target, workItemId: 'other:writer' }), 400);
    await reply(await post(command, { origin }, '?sessionId=PRIVATE'), 400);
    for (const fields of [{ workItemId: 'other:writer' }, { answer: ' ' }, { questionId: '../secret' }, { attemptId: undefined }]) {
      await reply(await post({ ...command, ...fields }), 400);
    }
    expect(await reply(await get(target))).toEqual(unavailable);
    expect(await reply(await post(command))).toEqual(unavailable);
  });

  it('C9 等待容量期间更换读取器，自动唤醒和显式推进均不能认领或重发', async () => {
    const f = await nativeHost();
    f.capacity.setLimit(0);
    service = registerWebBoardHost(f.options);
    const launched = await post(launch());
    expect(launched.status).toBe(201);
    const { data: { runId } }: { data: { runId: string } } = await launched.json();
    await service.drain();
    const before = await boardStore().inspectStandaloneRun(definitionId, runId);
    expect(rows(before)[0]?.status).toBe('pending');
    const replacement = vi.fn();
    Object.assign(f.item, { readSessionResult: replacement });
    f.capacity.setLimit(1);
    await service.drain();
    expect(supportsItems()).toBe(false);
    const advance = new Request(url, { method: 'PATCH', headers: { origin },
      body: JSON.stringify({ action: 'advance', definitionId, runId }) });
    expect((await PATCH(advance)).status).toBe(400);
    expect(await boardStore().inspectStandaloneRun(definitionId, runId)).toEqual(before);
    expect(f.reader).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    expect(streamSimple).toHaveBeenCalledOnce();
  });

  it('C7/C8 两个同名输入独立提问、逆序交付，撤权和旧尝试无效，并发应答只续原会话一次', async () => {
    const f = await start(2);
    const second = locator(await f.current(), 1);
    expect(f.capacity.available).toBe(0);
    expect(f.journal.size).toBe(0);
    const read = vi.spyOn(StandaloneBoardHost.prototype, 'readItemQuestion');
    const send = vi.spyOn(StandaloneBoardHost.prototype, 'answerItemQuestion');
    for (const invalid of [{ attemptId: 'old' }, { itemId: second.itemId }, { definitionId: 'another' }]) {
      expect(await reply(await get({ ...f.target, ...invalid }))).toEqual(unavailable);
      expect(await reply(await post(answer({ ...f.target, ...invalid })))).toEqual(unavailable);
    }
    expect(await reply(await post({ ...answer(second), questionId: 'other' }))).toEqual(unavailable);
    f.authorize.mockRejectedValueOnce(new Error('PRIVATE')).mockResolvedValueOnce(null);
    expect(await reply(await get(f.target))).toEqual(unavailable);
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    expect(f.authorize).toHaveBeenLastCalledWith(expect.objectContaining(f.target), 'execute', expect.any(AbortSignal));
    f.trust(false);
    expect(supportsItems()).toBe(false);
    expect(await reply(await get(f.target))).toEqual(unavailable);
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    f.trust(true);
    vi.stubEnv('DATA_ROOT', path.join(root, 'another'));
    expect(await reply(await get(f.target))).toEqual(unavailable);
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    vi.stubEnv('DATA_ROOT', root);
    expect(streamSimple).toHaveBeenCalledTimes(5);
    const replies = await Promise.all([post(answer(second)), post(answer(second))]);
    const results = await Promise.all(replies.map(response => reply(response)));
    expect(results).toEqual(expect.arrayContaining([unavailable, { ...second, questionId, status: 'accepted' }]));
    await vi.waitFor(async () => expect(rows(await f.current()).map(row => row.status)).toEqual(['running', 'submitted']));
    expect(await reply(await get(second))).toEqual(unavailable);
    expect(await reply(await get(f.target))).toMatchObject({ ...f.target, questionId, status: 'available' });
    expect(await reply(await post(answer(f.target)))).toEqual({ ...f.target, questionId, status: 'accepted' });
    await service!.drain();
    const access = { definitionId, runId: f.runId, userId };
    expect(read).toHaveBeenLastCalledWith(access, f.target);
    expect(send).toHaveBeenLastCalledWith(access, { ...f.target, questionId, answer: '保留' });
    expect(f.errors.mock.calls).toEqual([]);
    expect(f.journal.size).toBe(2);
    expect(f.listInputs).toHaveBeenCalledOnce();
    expect(f.reader.mock.calls.map(([req]) => req.attempt.itemId)).toEqual([second.itemId, f.target.itemId]);
    expect(new Set(f.reader.mock.calls.map(([req]) => req.dataRoot)).size).toBe(2);
    for (const [req] of f.reader.mock.calls) {
      expect(req.calls.map(c => c.toolName)).toEqual(['inspect_note', 'ask_user_question', 'save_note']);
      expect(req.attempt.executionMode).toBe('agent-session-v1');
    }
    const done = await f.current();
    expect(rows(done).map(row => row.workerAttempts?.[0]?.submission?.receipt.outputs[0]?.digest)).toEqual([sha('first'), sha('second')]);
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    expect(streamSimple).toHaveBeenCalledTimes(9);
  }, 10000);

  it('C9 读取途中关闭宿主不泄露问题，重启核对保留历史且不代答或重发', async () => {
    const f = await start();
    const { attemptId: _attempt, ...history } = f.target;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = StandaloneBoardHost.prototype.readItemQuestion;
    vi.spyOn(StandaloneBoardHost.prototype, 'readItemQuestion').mockImplementationOnce(
      async function (this: StandaloneBoardHost, ...args: Parameters<typeof read>) {
        const result = await read.apply(this, args);
        entered.resolve();
        await release.promise;
        return result;
      },
    );
    const pending = get(f.target);
    try {
      await entered.promise;
      service!.close();
    } finally { release.resolve(); }
    expect(await reply(await pending)).toEqual(unavailable);
    await service!.drain();
    const params = new URLSearchParams({ ...history, view: 'itemHistory' });
    expect(await reply(await GET(new Request(`${url}?${params}`, { headers: { origin } })))).toMatchObject({ status: 'available' });
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    const startup = [{ definitionId, runId: f.runId, operationId: randomUUID() }];
    service = registerWebBoardHost({ ...f.options, startup });
    expect(supportsItems()).toBe(false);
    await service.ready;
    await service.drain();
    expect(supportsItems()).toBe(true);
    expect(await reply(await get(f.target))).toEqual(unavailable);
    expect(await reply(await post(answer(f.target)))).toEqual(unavailable);
    expect(f.reader).not.toHaveBeenCalled();
    expect(streamSimple).toHaveBeenCalledTimes(3);
    expect(f.capacity.available).toBe(0);
    expect(rows(await f.current())[0]?.workerAttempts).toHaveLength(1);
  }, 10000);
});
