// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { agentManager } from '@originos/core/lib/features/agent/server';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import {
  CollaborationExecutionStore, StandaloneBoardHost, type StandaloneBatchProgress, type StandaloneBatchProgressQuery,
  type StandaloneBatchToolParameters, type StandaloneBoardHostOptions,
  type StandaloneItemAccess, type StandaloneItemToolParameters, type StandaloneBatchCandidateQuery,
} from '@originos/core/modules/collaboration-runtime/facade';
import { Agent, type AgentEvent, type AgentTool, type AgentToolResult } from '@originos/pi-agent-adapter';
import { Type } from '@sinclair/typebox';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerWebBatchProgress, type WebBatchProgressRegistration } from '@/services/agent-collaboration/batch-progress-access';

import { POST } from '../route';

import type { AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';

const origin = 'http://localhost:3125';
const url = `${origin}/api/collaboration/task-board/batch-progress`;
const definitionId = 'flow';
const agentId = 'reporter';
const pageId = 'trusted-viewer';
const viewer = '<html>Test agent</html>';
const sha = (data: string): string => createHash('sha256').update(data).digest('hex');
const input = 'PRIVATE_INPUT';
const toolName = 'drawings';
const userId = 'default';
const denied = { status: 'unavailable' };
const files: StandaloneItemAccess = {
  userId, toolName,
  authorize: async scope => ({ scope, inputRoot: root, relativePath: 'input', inputBytes: input.length }),
};
let root: string;
let page: string;
let first: string;
let other: string;
let registration: ReturnType<typeof registerWebBatchProgress>;
const target = (runId: string): StandaloneBatchProgressQuery => ({
  definitionId, runId, workItemId: `${runId}:model`, observerWorkItemId: `${runId}:report`,
});
const options = (runId = first): WebBatchProgressRegistration => ({
  scope: { ...target(runId), userId, definitionVersion: 1, agentId, agentType: 'assistant' },
  pageId, capability: 'batch-progress', viewerSha256: sha(viewer), standaloneItemAccess: files,
});
const progress = (runId = first): { action: 'progress'; query: StandaloneBatchProgressQuery } => ({ action: 'progress', query: target(runId) });
const request = (command: unknown, headers: Record<string, string> = {}, endpoint = url): Promise<Response> =>
  POST(new Request(endpoint, {
    method: 'POST', body: JSON.stringify(command), headers: { origin, 'Content-Type': 'application/json', ...headers },
  }));

async function reject(response: Promise<Response>): Promise<void> {
  const reply = await response;
  expect(reply.ok).toBe(false);
  expect(reply.headers.get('Cache-Control')).toContain('no-store');
  expect(await reply.json()).toEqual(denied);
}

async function select(runId = first, index = 0): Promise<StandaloneBatchCandidateQuery> {
  const reply = await request(progress(runId));
  expect(reply.status).toBe(200);
  const view = await reply.json() as StandaloneBatchProgress;
  const row = view.items[0]!;
  return { ...target(runId), batchKey: view.batchKey, itemId: row.itemId, itemRevision: row.revision,
    attemptId: row.attemptId!, ref: row.artifactRefs[index]! };
}

async function issue(query: StandaloneBatchCandidateQuery): Promise<{ expiresAt: number; ticket: string }> {
  const reply = await request({ action: 'grant', query });
  const result = await reply.json();
  expect(result).toEqual({ status: 'available', expiresAt: expect.any(Number), ticket: expect.stringMatching(/^[0-9a-f]{64}$/) });
  return result;
}
const file = ({ ticket }: { ticket: string }): { action: 'file'; ticket: string } => ({ action: 'file', ticket });

// Exercise real Core capture, replay, evidence and file snapshots. Only the model and private tool are controlled.
async function prepare(): Promise<string[]> {
  const capabilities = { supportsForEach: true };
  const agent = path.join(root, 'agents', agentId);
  await mkdir(path.join(agent, 'viewer'), { recursive: true });
  await writeFile(page, viewer);
  await writeFile(path.join(agent, 'Agent.md'), '---\nagentType: assistant\n---\n');
  await writeFile(path.join(root, 'input'), input);
  await saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '建模', finalDeliverable: '汇总', status: 'draft',
    deliveries: ['list', 'model', 'report'].map((id, i, ids) => ({
      id, agentId, title: id, artifactName: id, externalInputs: i ? [] : ['图纸'], requiresHitl: false,
      dependsOn: i ? [ids[i - 1]!] : [], notificationConnectorIds: [], artifactPath: `output/${id}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查产物' }],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 1 } } : {}),
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set([agentId]), capabilities);
  async function execute(_id: string, raw: unknown): Promise<AgentToolResult<unknown>> {
    const params = raw as StandaloneBatchToolParameters | StandaloneItemToolParameters;
    const { source } = params;
    if (params.mode === 'manifest-only') {
      const manifest = { schemaVersion: 1, batchId: params.batchId, entries: params.inputs, exclusions: [] };
      return { content: [], details: { source, manifest } };
    }
    const glb = await params.writeOutput('model.glb', params.readInput());
    const step = await params.writeOutput('model.step', (async function* (): AsyncGenerator<Buffer> { yield Buffer.from([0, 255, 1]); })());
    return { content: [], details: { source, input: params.input, outputs: [glb, step] } };
  }
  type Session = NonNullable<ReturnType<typeof agentManager.getAgent>>;
  const sessions = new Map<string, Session>();
  vi.spyOn(agentManager, 'getAgent').mockImplementation(id => sessions.get(id) ?? null);
  vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(async sessionId => {
    let initial = true;
    const pi = new Agent({
      sessionId, initialState: { tools: [{ name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute }] },
      streamFn: (): AssistantMessageEventStream => {
        const call = { type: 'toolCall', id: 'call', name: toolName, arguments: {} };
        const message = { role: 'assistant', stopReason: initial ? 'toolUse' : 'stop',
          content: initial ? [call] : [{ type: 'text', text: '完成' }] };
        initial = false;
        return { async *[Symbol.asyncIterator]() { yield { type: 'done' }; }, result: async () => message } as unknown as AssistantMessageEventStream;
      },
    });
    const session = {
      getSessionState: async () => ({ sessionId, messages: pi.state.messages }),
      getTools: () => pi.state.tools, setTools: (tools: AgentTool[]) => { pi.state.tools = tools; },
      isBusy: () => pi.state.isStreaming, subscribe: (fn: (event: AgentEvent) => void) => pi.subscribe(fn),
      prompt: (prompt: string) => pi.prompt(prompt),
    } as unknown as Session;
    sessions.set(sessionId, session);
    return session;
  });
  const contracts = new SolutionExecutionContractStore(root);
  const onError = vi.fn();
  const hostOptions: StandaloneBoardHostOptions = {
    root, capabilities, onError, dependencies: {
      standaloneItemHost: { ...files, isIsolatedTool: fn => fn === execute },
      standaloneBatchHost: { userId, toolName, authorize: async scope => ({
        scope, batchId: 'PRIVATE_BATCH', input: { kind: 'directory', ref: 'PRIVATE_GRANT' },
        listInputs: async () => [{ inputRef: 'source', displayName: 'item.dwg', digest: sha(input) }],
      }) },
    },
  };
  const port: SolutionExecutionContractPort = {
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  };
  const host = new StandaloneBoardHost(port, hostOptions);
  const ids: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const { ledger } = await host.launch({ requestId: randomUUID(), definitionId, version: 1, message: 'PRIVATE_MESSAGE' });
      await host.drain();
      expect(onError).not.toHaveBeenCalled();
      const done = await host.store.inspectStandaloneRun(definitionId, ledger.runId);
      expect(done.workItems[1]?.batch?.items[0]?.status).toBe('submitted');
      ids.push(ledger.runId);
    }
    return ids;
  } finally {
    host.close();
    vi.restoreAllMocks();
  }
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb10-web-')));
  vi.stubEnv('DATA_ROOT', root);
  page = path.join(root, 'agents', agentId, 'viewer', 'index.html');
  const ids = await prepare();
  first = ids[0]!;
  other = ids[1]!;
}, 30000);

beforeEach(() => { registration = registerWebBatchProgress(options()); });
afterEach(() => {
  registration.close();
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('ACB.10-C6 Web 受控观察与文件读取', () => {
  it('只返回已登记的当前页面、受控元数据和二进制，重放票据无效，不启动或写入', async () => {
    const ledger = path.join(getAgentCollaborationRunDirectory(definitionId, first, root), 'ledger.json');
    const before = await readFile(ledger);
    const launch = vi.spyOn(agentManager, 'getOrCreateAgent');
    const authorize = vi.spyOn(files, 'authorize');
    const reply = await request(progress());
    expect(reply.headers.get('Cache-Control')).toContain('no-store');
    expect(reply.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    const view = await reply.json();
    expect(view).toMatchObject({ status: 'available', agentId, pageId, mode: 'full', counts: { submitted: 1 } });
    expect(JSON.stringify(view)).not.toMatch(/PRIVATE|acb-[a-f0-9]{32}|userId|toolName|receipt|sessionId|inputRef|inputRoot/);
    const cursor = { revision: view.revision, batchKey: view.batchKey };
    const delta = await request({ action: 'progress', query: { ...target(first), cursor } });
    expect(await delta.json()).toMatchObject({ ...cursor, mode: 'delta', items: [] });
    expect(authorize).not.toHaveBeenCalled();
    const cmd = file(await issue(await select()));
    const data = await request(cmd);
    expect(data.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(data.headers.get('Cache-Control')).toContain('no-store');
    expect(await data.text()).toBe(input);
    await reject(request(cmd));
    expect(authorize.mock.calls.every(([, purpose]) => purpose === 'read')).toBe(true);
    expect(await readFile(ledger)).toEqual(before);
    expect(launch).not.toHaveBeenCalled();
  });

  it('本机同源 JSON 之外、伪造授权、URL 传票与多余字段全部拒绝', async () => {
    const invalidHeaders: Record<string, string>[] = [
      { origin: 'null' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' },
      { 'x-forwarded-for': '192.0.2.1' }, { 'x-user-id': 'default' }, { authorization: 'owner' },
      { 'Content-Type': 'text/plain' },
    ];
    for (const headers of invalidHeaders) { await reject(request(progress(), headers)); }
    await reject(request(progress(), {}, `${url}?ticket=hidden`));
    await reject(request(progress(), { origin: 'http://example.org' }, 'http://example.org'));
    for (const invalid of [null, [], { action: 'launch' }, { ...progress(), capability: 'batch-progress' },
      { action: 'file', ticket: 'x'.repeat(64), path: '../ledger.json' },
      ...['userId', 'agentId', 'sessionId', 'pageId', 'url', 'path', 'toolReceipt', 'capability'].map(key => ({
        action: 'progress', query: { ...target(first), [key]: 'untrusted' },
      }))]) { await reject(request(invalid)); }
  });

  it('跨主体、跨运行、跨尝试、越权路径和错误来源无法取得正文', async () => {
    const query = await select();
    await reject(request(progress(other)));
    const second = registerWebBatchProgress(options(other));
    try {
      const foreign = await select(other);
      for (const invalid of [foreign.ref, '../input']) { await reject(request({ action: 'grant', query: { ...query, ref: invalid } })); }
      for (const change of [target(other), { attemptId: 'new' }, { itemRevision: query.itemRevision + 1 }, { path: '/tmp' }]) {
        await reject(request({ action: 'grant', query: { ...query, ...change } }));
      }
      const cmd = file(await issue(query));
      await reject(request(cmd, { 'x-user-id': 'other' }));
      await reject(request(cmd, { origin: 'http://127.0.0.1:3125' }, url.replace('localhost', '127.0.0.1')));
      await reject(request({ ...cmd, query: foreign }));
      expect(await (await request(cmd)).text()).toBe(input);
    } finally { second.close(); }
    expect(() => registerWebBatchProgress({ ...options(other), scope: { ...options(other).scope, userId: 'other' } })).toThrow();
  });

  it('已登记同一 Agent 也不能绕过冻结依赖和版本，普通观察者不获得文件权限', async () => {
    const authorize = vi.spyOn(files, 'authorize');
    registration.close();
    const upstream = { ...target(first), observerWorkItemId: `${first}:list` };
    registration = registerWebBatchProgress({ ...options(), scope: { ...options().scope, ...upstream } });
    await reject(request({ action: 'progress', query: upstream }));
    registration.close();
    registration = registerWebBatchProgress({ ...options(), scope: { ...options().scope, definitionVersion: 2 } });
    await reject(request(progress()));
    expect(authorize).not.toHaveBeenCalled();
  });

  it('授权默认关闭，重登记不恢复旧票据，受信入口被替换、链接或移除即不可用', async () => {
    const cmd = file(await issue(await select()));
    registration.close();
    await reject(request(progress()));
    registration = registerWebBatchProgress(options());
    await reject(request(cmd));
    const next = file(await issue(await select()));
    const backup = `${page}.saved`;
    await rename(page, backup);
    try {
      await reject(request(progress()));
      await symlink(backup, page);
      await reject(request(progress()));
      await rm(page);
      await writeFile(page, 'untrusted');
      await reject(request(progress()));
      await reject(request(next));
    } finally { await rename(backup, page); }
    expect((await request(progress())).ok).toBe(true);
  });

  it('丢失或替换单个文件不影响同次提交的另一文件', async () => {
    registration.close();
    registration = registerWebBatchProgress(options(other));
    const firstFile = await select(other);
    const sibling = await select(other, 1);
    const cmd = file(await issue(firstFile));
    const entries = await readdir(root, { recursive: true });
    const original = path.join(root, entries.find(relative => relative.endsWith(`/${firstFile.ref}`))!);
    const backup = `${original}.saved`;
    await rename(original, backup);
    try {
      await reject(request(cmd));
      await writeFile(original, input);
      await reject(request(file(await issue(firstFile))));
      const data = await request(file(await issue(sibling)));
      expect([...new Uint8Array(await data.arrayBuffer())]).toEqual([0, 255, 1]);
    } finally { await rename(backup, original); }
  });

  it('过期、授权变更或读取中撤销时，即使快照校验成功也不返回正文', async () => {
    const query = await select(first, 1);
    const expired = await issue(query);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expired.expiresAt);
    await reject(request(file(expired)));
    clock.mockRestore();
    const cmd = file(await issue(query));
    const original = files.authorize;
    const authorize = vi.spyOn(files, 'authorize').mockResolvedValue(null);
    await reject(request(cmd));
    await reject(request({ action: 'grant', query }));
    authorize.mockImplementation(original);
    const pending = file(await issue(query));
    authorize.mockClear().mockImplementation(async (...args: Parameters<typeof original>) => {
      if (authorize.mock.calls.length === 3) { registration.close(); }
      return original(...args);
    });
    await reject(request(pending));
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it('异步授权期间页面被替换时不发票，读取期间到期时不返回字节', async () => {
    const query = await select();
    const original = files.authorize;
    const authorize = vi.spyOn(files, 'authorize');
    authorize.mockImplementationOnce(async (...args: Parameters<typeof original>) => {
      await writeFile(page, 'replaced');
      return original(...args);
    });
    try {
      await reject(request({ action: 'grant', query }));
    } finally { await writeFile(page, viewer); }
    const ticket = await issue(query);
    authorize.mockClear().mockImplementation(async (...args: Parameters<typeof original>) => {
      if (authorize.mock.calls.length === 3) { vi.spyOn(Date, 'now').mockReturnValue(ticket.expiresAt); }
      return original(...args);
    });
    await reject(request(file(ticket)));
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it('在 consume 时旧尝试已被重试替换，拒绝已核验的历史快照', async () => {
    const query = await select(first, 1);
    const cmd = file(await issue(query));
    const inspect = CollaborationExecutionStore.prototype.inspectStandaloneRunWithBinding;
    const spy = vi.spyOn(CollaborationExecutionStore.prototype, 'inspectStandaloneRunWithBinding');
    const original = files.authorize;
    const authorize = vi.spyOn(files, 'authorize').mockImplementation(async (...args: Parameters<typeof original>) => {
      // Advance only the verified projection at the last read, without modifying the fixture ledger.
      if (authorize.mock.calls.length === 3) {
        spy.mockImplementationOnce(async function (this: CollaborationExecutionStore, ...params: Parameters<typeof inspect>) {
          const result = await inspect.apply(this, params);
          const row = result.ledger.workItems[1]!.batch!.items[0]!;
          Object.assign(row, { status: 'running', revision: row.revision + 1 });
          return result;
        });
      }
      return original(...args);
    });
    await reject(request(cmd));
    expect(authorize).toHaveBeenCalledTimes(3);
  });
});
