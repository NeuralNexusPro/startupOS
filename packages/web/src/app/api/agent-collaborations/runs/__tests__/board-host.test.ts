// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';

import { agentManager } from '@originos/core/lib/features/agent/server';
import {
  getAgentCollaborationRunDirectory, prepareBoardRunBinding, publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import {
  CollaborationExecutionStore, StandaloneBoardHost, StandaloneItemCapacity, launchStandaloneBoardRun,
  type StandaloneBatchToolParameters, type StandaloneItemCompletionProof, type StandaloneItemRecoveryTicket,
  type StandaloneBatchItemAttempt, type StandaloneBoardReconciliationRequest, type StandaloneItemHistoryQuery,
  type StandaloneBatchItem, type StandaloneItemToolParameters, type StandaloneRunLedger, type StandaloneBoardHostOptions,
  type StandaloneTaskRetryRequest, type StandaloneWorkerRequest, type StandaloneWorkerResult,
  type SupervisorTaskBoardProjection,
} from '@originos/core/modules/collaboration-runtime/facade';
import { Agent, type AgentEvent, type AgentTool, type AgentToolResult } from '@originos/pi-agent-adapter';
import { Type } from '@sinclair/typebox';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardStore, registerWebBoardHost, type WebBoardHostOptions } from '@/services/agent-collaboration/board-host';

import { GET as detail } from '../../../collaboration/task-board/route';
import { GET as getDefinition, PATCH as versionDefinition } from '../../route';
import { GET, PATCH, POST } from '../route';

import type { AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';

const origin = 'http://localhost';
const url = `${origin}/api/agent-collaborations/runs`;
const definitionId = 'drawings';
const request = { definitionId, requestId: randomUUID(), message: 'PRIVATE_TASK', version: 1 };
const launch = { ...request, action: 'launch' };
const capabilities = { supportsForEach: true };
const toolName = 'authorized_drawings';
const userId = 'default';
const inputs = Array.from({ length: 20 }, (_, i) => {
  const inputRef = `PRIVATE_${i + 1}`;
  return { inputRef, displayName: `${inputRef}.dwg`, digest: createHash('sha256').update(inputRef).digest('hex') };
});
const get = (query: Record<string, string>): Promise<Response> => GET(new Request(`${url}?${new URLSearchParams(query)}`));
const send = (body: { action: string } & Record<string, unknown>, headers: Record<string, string> = { origin }): Promise<Response> => {
  const method = ['launch', 'cancel', 'reconcile', 'recover', 'retry', 'retryTask', 'retryItem', 'supplementItem']
    .includes(body.action) ? 'POST' : 'PATCH';
  return (method === 'POST' ? POST : PATCH)(new Request(url, { method, headers, body: JSON.stringify(body) }));
};
const definitionUrl = url.slice(0, -'/runs'.length);
const view = (name: string, headers: Record<string, string> = { origin }): Promise<Response> =>
  getDefinition(new Request(`${definitionUrl}?view=${name}`, { headers }));
const publish = (headers: Record<string, string> = { origin }): Promise<Response> =>
  versionDefinition(new Request(definitionUrl, {
    method: 'PATCH', headers, body: JSON.stringify({ id: definitionId, action: 'publish' }),
  }));
async function expectAvailability(supported: boolean, version?: number): Promise<void> {
  const response = await view('capabilities');
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ data: { supportsForEach: supported } });
  const list = await view('launchable');
  expect(list.headers.get('cache-control')).toContain('no-store');
  expect(await list.json()).toMatchObject({ data: version ? [{ id: definitionId, version }] : [] });
}
const lookup = (): Promise<Response> => get({ requestId: request.requestId });
const rows = (ledger: StandaloneRunLedger): readonly StandaloneBatchItem[] => ledger.workItems[1]!.batch!.items;
let root: string;
let service: ReturnType<typeof registerWebBoardHost> | undefined;
let gates: PromiseWithResolvers<void>[];

async function snapshot(): Promise<Record<string, Buffer | null>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.map(async entry => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), entry.isFile() ? await readFile(file) : null];
  })));
}

async function receipt(response: Response, status = 200, definitionVersion = 1): Promise<StandaloneRunLedger> {
  expect(response.status).toBe(status);
  const json = await response.text();
  expect(json).not.toMatch(/PRIVATE_|acb-[a-f0-9]{32}|workerAttempts|sessionId|batchId|sourceKey|inputRef|toolName|manifestDigest|itemId/);
  const { data } = JSON.parse(json);
  expect(data).toMatchObject({ scope: { definitionId }, operations: [], definitionVersion });
  return data;
}

async function writeSummary(request: StandaloneWorkerRequest): Promise<StandaloneWorkerResult> {
  const sessionId = request.item.workerAttempts!.at(-1)!.expectedSessionId;
  await request.onSessionStarted!(sessionId);
  const collection = request.upstreamArtifacts[0]!.collection!;
  await collection.recheck();
  const evidenceText = JSON.stringify({ count: collection.manifest.items.length, round: collection.manifest.roundId });
  await writeFile(path.join(request.artifactRoot, request.item.artifactPath!), evidenceText);
  return { sessionId, evidenceText };
}

// Manifest and item workers use a real Pi loop and tool capture. The formal worker
// confirms its own attempt and writes the frozen report file for machine acceptance.
function controlledHost(limit: number, count = inputs.length, withIssues = false): {
  starts: number[]; active: Set<number>; peak: () => number; options: WebBoardHostOptions;
  errors: StandaloneBoardHostOptions['onError']; listInputs: () => Promise<typeof inputs>; capacity: StandaloneItemCapacity;
  summarize: typeof writeSummary;
  supplements: string[];
} {
  const active = new Set<number>();
  const starts: number[] = [];
  const supplements: string[] = [];
  const errors = vi.fn();
  const capacity = new StandaloneItemCapacity(limit);
  const listInputs = vi.fn(async () => inputs.slice(0, count));
  let peak = 0;
  async function execute(_call: string, raw: unknown): Promise<AgentToolResult<unknown>> {
    const params = raw as StandaloneBatchToolParameters | StandaloneItemToolParameters;
    if (params.mode === 'manifest-only') {
      const manifest = { schemaVersion: 1, batchId: params.batchId, entries: params.inputs, exclusions: [] };
      return { content: [], details: { source: params.source, manifest } };
    }
    const i = inputs.findIndex(entry => entry.inputRef === params.source.inputRef) + 1;
    starts.push(i);
    active.add(i);
    peak = Math.max(peak, active.size);
    await gates[i - 1]!.promise;
    if (withIssues && params.source.itemRevision === 1 && (i === 3 || i === 7)) {
      await buffer(params.readInput());
      active.delete(i);
      const issue = i === 3 ? { status: 'needs_input', stopped: true, reason: '缺少尺寸' }
        : { status: 'failed', stopped: true, reason: '导入失败' };
      return { content: [], details: { source: params.source, issue } };
    }
    if (params.readSupplement) { supplements.push((await buffer(params.readSupplement())).toString()); }
    const output = await params.writeOutput('model.glb', params.readInput());
    active.delete(i);
    return { content: [], details: { source: params.source, input: params.input, outputs: [output] } };
  }

  type Session = NonNullable<ReturnType<typeof agentManager.getAgent>>;
  const sessions = new Map<string, Session>();
  vi.spyOn(agentManager, 'getAgent').mockImplementation(id => sessions.get(id) ?? null);
  vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(async sessionId => {
    const tool = { name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute };
    const pi = new Agent({
      sessionId, initialState: { tools: [tool] },
      streamFn: (): AssistantMessageEventStream => ({
        async *[Symbol.asyncIterator]() { yield { type: 'done' }; },
        result: async () => ({
          role: 'assistant', stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'call-1', name: toolName, arguments: {} }],
        }),
      } as unknown as AssistantMessageEventStream),
    });
    const session = {
      getSessionState: async (): Promise<{ sessionId: string; messages: typeof pi.state.messages }> => ({ sessionId, messages: pi.state.messages }),
      getTools: () => pi.state.tools, setTools: (tools: AgentTool[]) => { pi.state.tools = tools; },
      isBusy: () => pi.state.isStreaming, subscribe: (fn: (event: AgentEvent) => void) => pi.subscribe(fn),
      prompt: (prompt: string) => pi.prompt(prompt),
    } as unknown as Session;
    sessions.set(sessionId, session);
    return session;
  });
  const summarize = vi.fn(writeSummary);
  const journal = new Map<string, StandaloneItemCompletionProof>();
  const options: WebBoardHostOptions = {
    capabilities, capacity, onError: errors, isolatedItemTool: execute,
    async recordItemCompletion(proof) { journal.set(proof.attempt.claimOperationId, structuredClone(proof)); },
    ports: {
      resolveIdentity: async item => ({
        entryId: item.assignedAgentId, entryType: 'agent', agentBaseDir: path.join(root, 'agents', item.assignedAgentId),
      }),
      worker: { execute: summarize },
    },
    dependencies: {
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) =>
        journal.get(attempt.claimOperationId) ?? { state: 'unknown', attempt, ownerId },
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => ({
          scope, batchId: 'PRIVATE_BATCH', input: { kind: 'directory', ref: 'PRIVATE_GRANT' }, listInputs,
        }),
      },
      standaloneItemHost: {
        userId, toolName, isIsolatedTool: fn => fn === execute,
        authorize: async scope => ({
          scope, inputRoot: path.join(root, 'input'), relativePath: scope.inputRef, inputBytes: scope.inputRef.length,
        }),
      },
    },
  };
  return { options, starts, active, peak: (): number => peak, errors, capacity, listInputs, summarize, supplements };
}

// The Core launcher resolves its Agent directory at module initialization. Keep one
// stable process root and recreate its contents for each independent run.
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-web-host-')));
});
beforeEach(async () => {
  vi.stubEnv('DATA_ROOT', root);
  request.requestId = launch.requestId = randomUUID();
  gates = inputs.map(() => Promise.withResolvers<void>());
  await mkdir(path.join(root, 'input'), { recursive: true });
  await Promise.all(inputs.map(({ inputRef }) => writeFile(path.join(root, 'input', inputRef), inputRef)));
  const agent = path.join(root, 'agents', 'worker');
  await mkdir(agent, { recursive: true });
  await writeFile(path.join(agent, 'Agent.md'), '---\nagentType: assistant\n---\n');
  await saveAgentCollaboration({
    id: definitionId, name: '制图', status: 'draft', goal: '建模', finalDeliverable: '汇总',
    deliveries: ['list', 'model', 'report'].map((id, i, ids) => ({
      id, title: id, artifactName: id, agentId: 'worker', externalInputs: i ? [] : ['图纸'],
      dependsOn: i ? [ids[i - 1]!] : [], requiresHitl: false, artifactPath: `output/${id}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
      notificationConnectorIds: [],
    })),
  });
  await publishAgentCollaboration(definitionId, root, undefined, capabilities);
});

afterEach(async () => {
  service?.close();
  gates.forEach(gate => gate.resolve());
  await service?.drain();
  service = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

// Disconnect a real loopback socket after POST accepts but before sending its response.
async function disconnect(): Promise<StandaloneRunLedger> {
  const accepted = Promise.withResolvers<StandaloneRunLedger>();
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((incoming, outgoing) => {
    const channel = new AbortController();
    outgoing.once('close', () => { channel.abort(); disconnected.resolve(); });
    const origin = `http://${incoming.headers.host}`;
    buffer(incoming).then(body => POST(new Request(origin + incoming.url, {
      method: 'POST', body: body.toString(), headers: { origin }, signal: channel.signal,
    }))).then(response => receipt(response, 201)).then(accepted.resolve, accepted.reject);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') { throw new Error('测试端口不可用'); }
  const client = new AbortController();
  const response = fetch(`http://127.0.0.1:${address.port}/api/agent-collaborations/runs`, {
    method: 'POST', body: JSON.stringify(launch), signal: client.signal,
  }).catch((error: unknown) => error);
  try {
    const ledger = await accepted.promise;
    client.abort();
    expect(await response).toMatchObject({ name: 'AbortError' });
    await disconnected.promise;
    return ledger;
  } finally {
    client.abort();
    server.closeAllConnections();
    server.close();
  }
}

describe('ACB.9-C5 Web 长驻服务', () => {
  it('ACB.10-C5 发起应答丢失后自动补位，20 项全部完成才汇总一次，无人工待办', async () => {
    const host = controlledHost(2);
    service = registerWebBoardHost(host.options);
    const { runId, status } = await disconnect();
    expect(status).toBe('prepared');
    const target = { definitionId, runId };
    await vi.waitFor(() => expect(host.active).toEqual(new Set([1, 2])));
    host.capacity.setLimit(4);
    await vi.waitFor(() => expect(host.active.size).toBe(4));
    gates[1]!.resolve();
    await vi.waitFor(() => expect(host.active).toEqual(new Set([1, 3, 4, 5])));
    // Only now reconnect. The service has already refilled from the durable submission.
    const advance = { action: 'advance', ...target };
    const replies = await Promise.all([lookup(), send(launch), send(advance), send(advance)]);
    for (const reply of replies) { expect((await receipt(reply)).runId).toBe(runId); }
    expect((await send({ ...launch, message: '另一条要求' })).status).toBe(409);
    gates.slice(1).forEach(gate => gate.resolve());
    await vi.waitFor(async () => {
      expect(rows(await current(runId)).filter(row => row.status === 'submitted')).toHaveLength(19);
    }, { timeout: 5000 });
    expect(host.summarize).not.toHaveBeenCalled();
    gates[0]!.resolve();
    await service.drain();
    expect(host.errors).not.toHaveBeenCalled();
    expect(host.peak()).toBe(4);
    expect(host.listInputs).toHaveBeenCalledOnce();
    expect(host.starts).toHaveLength(20);
    expect(new Set(host.starts).size).toBe(20);
    const ledger = await boardStore().inspectStandaloneRun(definitionId, runId);
    expect(rows(ledger).every(row => row.status === 'submitted' && row.workerAttempts?.length === 1)).toBe(true);
    expect(ledger.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'completed']);
    expect(ledger.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
    expect(ledger.operations.some(op => op.kind === 'decision')).toBe(false);
    expect(ledger.workItems[2]!.workerAttempts).toHaveLength(1);
    expect(host.summarize).toHaveBeenCalledOnce();
    expect(vi.mocked(host.summarize).mock.calls[0]![0].upstreamArtifacts[0]!.collection!.manifest.items).toHaveLength(20);
    const board: SupervisorTaskBoardProjection = await (await detail(new Request(
      `${origin}/api/collaboration/task-board?${new URLSearchParams(target)}`, { headers: { origin } },
    ))).json();
    expect(board.standaloneRuns![0]!.tasks.filter(task => task.acceptance)).toHaveLength(0);
    await Promise.all([send(advance), send(advance), send(launch)]);
    await service.drain();
    expect(host.summarize).toHaveBeenCalledOnce();
    expect(host.starts).toHaveLength(20);
    expect((await receipt(await lookup())).revision).toBe(ledger.revision);
  }, 15000);

  it('连续 GET、详情、拒绝的命令均不认领，显式推进后关停只允许在途项写回', async () => {
    const { ledger } = await launchStandaloneBoardRun(boardStore(), request, root, undefined, capabilities);
    const target = { definitionId, runId: ledger.runId };
    const advance = { ...target, action: 'advance' };
    const before = await snapshot();
    const host = controlledHost(1);
    expect((await send(advance)).status).toBe(400);
    service = registerWebBoardHost(host.options);
    expect(() => registerWebBoardHost(host.options)).toThrow('已登记');
    for (let i = 0; i < 3; i++) {
      expect(await receipt(await lookup())).toEqual(ledger);
      expect(await receipt(await get(target))).toEqual(ledger);
      expect(await (await get({ definitionId })).json()).toEqual({ data: [ledger] });
      expect((await detail(new Request(`${origin}/api/collaboration/task-board?${new URLSearchParams(target)}`))).status).toBe(200);
    }
    const denied: Record<string, string>[] = [{ origin: 'https://example.org' }, { origin, 'x-user-id': 'default' }];
    for (const headers of denied) {
      expect((await send(advance, headers)).status).toBe(400);
      expect((await send(launch, headers)).status).toBe(400);
    }
    expect((await send({ ...advance, ...capabilities })).status).toBe(400);
    expect(await snapshot()).toEqual(before);
    expect(agentManager.getOrCreateAgent).not.toHaveBeenCalled();
    expect(await receipt(await send(advance))).toEqual(ledger);
    await vi.waitFor(() => expect(host.starts).toEqual([1]));
    service.close();
    host.capacity.setLimit(4);
    gates[0]!.resolve();
    await service.drain();
    expect(host.errors).not.toHaveBeenCalled();
    const after = await boardStore().inspectStandaloneRun(definitionId, target.runId);
    expect(rows(after)[0]!.status).toBe('submitted');
    expect(rows(after).slice(1).every(row => row.status === 'pending')).toBe(true);
    const stopped = await snapshot();
    expect((await send(advance)).status).toBe(400);
    expect((await send(launch)).status).toBe(400);
    await receipt(await lookup());
    expect(host.starts).toEqual([1]);
    expect(await snapshot()).toEqual(stopped);
  });

  it('上游人工验收只写审批，之后的显式推进才开始逐项执行', async () => {
    const draft = await reviseAgentCollaboration(definitionId);
    await saveAgentCollaboration({
      ...draft, deliveries: draft.deliveries.map(item => item.id === 'list'
        ? { ...item, requiresHitl: true, approverName: '用户' } : item),
    });
    const { version } = await publishAgentCollaboration(definitionId, root, undefined, capabilities);
    const host = controlledHost(1);
    service = registerWebBoardHost(host.options);
    const { runId } = await receipt(await send({ ...launch, version }), 201, version);
    await service.drain();
    const target = { definitionId, runId };
    const ledger = await receipt(await lookup(), 200, version);
    const item = ledger.workItems[0]!;
    expect(item.status).toBe('waiting_hitl');
    const decide = {
      ...target, action: 'decide', decision: 'approve', operationId: randomUUID(), workItemId: item.id,
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: item.revision,
    };
    expect((await send(decide, {})).status).toBe(409);
    const approved = await receipt(await send(decide), 200, version);
    expect(approved.workItems[0]!.status).toBe('completed');
    await service.drain();
    expect(host.starts).toEqual([]);
    expect(await receipt(await send({ ...target, action: 'advance' }), 200, version)).toEqual(approved);
    await vi.waitFor(() => expect(host.starts).toEqual([1]));
    expect(host.errors).not.toHaveBeenCalled();
  });

  it('登记写入前，同一进程仍在受理的命令也不能被查询误判为可重发', async () => {
    const host = controlledHost(0);
    service = registerWebBoardHost(host.options);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const original = StandaloneBoardHost.prototype.launch;
    vi.spyOn(StandaloneBoardHost.prototype, 'launch').mockImplementationOnce(async function (this: StandaloneBoardHost, input) {
      entered.resolve();
      await proceed.promise;
      return original.call(this, input);
    });
    const response = send(launch);
    await entered.promise;
    try {
      const before = await snapshot();
      expect((await lookup()).status).toBe(503);
      expect(await snapshot()).toEqual(before);
    } finally {
      proceed.resolve();
      await receipt(await response, 201);
    }
    await service.drain();
    await receipt(await lookup());
    expect(host.errors).not.toHaveBeenCalled();
  });

  it('已预留的请求尚无账本时保留原请求，只在显式重放时初始化', async () => {
    expect((await lookup()).status).toBe(404);
    const { binding } = await prepareBoardRunBinding(request, root, undefined, capabilities);
    const host = controlledHost(0);
    service = registerWebBoardHost(host.options);
    const before = await snapshot();
    expect((await lookup()).status).toBe(503);
    expect(await snapshot()).toEqual(before);
    const replayed = await receipt(await send(launch));
    expect(replayed.runId).toBe(binding.runId);
    await service.drain();
    expect(host.errors).not.toHaveBeenCalled();
    expect(rows(await boardStore().inspectStandaloneRun(definitionId, binding.runId))).toHaveLength(20);
    const idle = await snapshot();
    await receipt(await lookup());
    await receipt(await get({ definitionId, runId: binding.runId }));
    expect(await snapshot()).toEqual(idle);
    service.close();
    host.capacity.setLimit(4);
    await service.drain();
    expect(host.starts).toEqual([]);
  });

  it('ACB.11-C7 / ACB.7-C6 无恢复、隔离或当前授权时拒绝批量发布和发起，普通版本仍可用', async () => {
    const { options, starts } = controlledHost(4);
    const draft = await reviseAgentCollaboration(definitionId);
    const { dependencies } = options;
    const incomplete = [
      { ...options, capacity: undefined },
      { ...options, recordItemCompletion: undefined },
      { ...options, dependencies: { ...dependencies, inspectStandaloneItemRecovery: undefined } },
      { ...options, isolatedItemTool: undefined },
      { ...options, isolatedItemTool: (): void => undefined },
      { ...options, dependencies: { ...dependencies, standaloneItemHost: {
        ...dependencies.standaloneItemHost, isIsolatedTool: (): boolean => false,
      } } },
    ];
    const before = await snapshot();
    for (const config of incomplete) {
      service = registerWebBoardHost(config);
      await service.ready;
      await expectAvailability(false);
      expect((await publish()).status).toBe(400);
      expect((await send(launch)).status).toBe(400);
      service.close();
    }
    const enabled = { supportsForEach: true };
    service = registerWebBoardHost({ ...options, capabilities: enabled });
    await expectAvailability(true, 1);
    const untrusted: Record<string, string>[] = [{ origin: 'https://other.example' }, { origin, 'x-user-id': userId }];
    for (const headers of untrusted) {
      expect(await (await view('capabilities', headers)).json()).toEqual({ data: { supportsForEach: false } });
      expect(await (await view('launchable', headers)).json()).toEqual({ data: [] });
      expect((await publish(headers)).status).toBe(400);
      expect((await send(launch, headers)).status).toBe(400);
    }
    const pendingList = view('launchable');
    const pendingPublish = publish();
    enabled.supportsForEach = false;
    expect((await pendingList).ok).toBe(false);
    expect((await pendingPublish).status).toBe(400);
    await expectAvailability(false);
    expect((await publish()).status).toBe(400);
    expect((await send(launch)).status).toBe(400);
    expect(starts).toEqual([]);
    expect(await snapshot()).toEqual(before);
    await saveAgentCollaboration({ ...draft, deliveries: draft.deliveries.map(({ execution: _, ...entry }) => entry) });
    expect((await publish()).status).toBe(200);
    await expectAvailability(false, 2);
    await receipt(await send({ ...launch, version: 2 }), 201, 2);
  });

  it('登记绑定数据根和本机授权，未启用能力时不写入，旧句柄不能停用后继宿主', async () => {
    const { options } = controlledHost(0);
    const before = await snapshot();
    service = registerWebBoardHost({ ...options, capabilities: undefined });
    expect((await send(launch)).status).toBe(400);
    expect(await snapshot()).toEqual(before);
    const previous = service;
    previous.close();
    const { standaloneItemHost } = options.dependencies;
    expect(() => registerWebBoardHost({
      ...options, dependencies: { ...options.dependencies, standaloneItemHost: { ...standaloneItemHost, userId: 'other' } },
    })).toThrow('授权');
    service = registerWebBoardHost(options);
    previous.close();
    const another = path.join(root, 'another');
    await cp(path.join(root, 'agent-collaborations'), path.join(another, 'agent-collaborations'), { recursive: true });
    await cp(path.join(root, 'agents'), path.join(another, 'agents'), { recursive: true });
    const swapped = await snapshot();
    vi.stubEnv('DATA_ROOT', another);
    expect((await send(launch)).status).toBe(400);
    vi.stubEnv('DATA_ROOT', root);
    expect(await snapshot()).toEqual(swapped);
    await receipt(await send(launch), 201);
    await service.drain();
    const { runId } = await receipt(await lookup());
    const file = path.join(getAgentCollaborationRunDirectory(definitionId, runId), 'ledger.json');
    await writeFile(file, 'PRIVATE_BROKEN_LEDGER');
    for (const failed of [await lookup(), await get({ definitionId, runId }), await send(launch),
      await send({ action: 'advance', definitionId, runId })]) {
      expect(failed.status).toBe(500);
      expect(await failed.text()).not.toContain('PRIVATE');
    }
  });
});

const attempt = (ledger: StandaloneRunLedger, index = 0): StandaloneBatchItemAttempt =>
  rows(ledger)[index]!.workerAttempts!.at(-1)!;
const current = (runId: string): Promise<StandaloneRunLedger> => boardStore().inspectStandaloneRun(definitionId, runId);

function retryTask(ledger: StandaloneRunLedger, index = 2): StandaloneTaskRetryRequest & { action: 'retryTask' } {
  const task = ledger.workItems[index]!;
  return {
    action: 'retryTask', definitionId, runId: ledger.runId, workItemId: task.id, operationId: randomUUID(),
    expectedRunRevision: ledger.revision, expectedWorkItemRevision: task.revision,
  };
}

async function failedSummary(): Promise<{
  host: ReturnType<typeof controlledHost>; ledger: StandaloneRunLedger; retry: ReturnType<typeof retryTask>;
}> {
  const host = controlledHost(2, 2);
  vi.mocked(host.summarize).mockImplementationOnce(async request => {
    await request.onSessionStarted!(request.item.workerAttempts!.at(-1)!.expectedSessionId);
    throw new Error('汇总失败');
  });
  service = registerWebBoardHost(host.options);
  gates.forEach(gate => gate.resolve());
  const { runId } = await receipt(await send(launch), 201);
  await service.drain();
  const ledger = await current(runId);
  expect(ledger.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'revision']);
  expect(host.summarize).toHaveBeenCalledOnce();
  return { host, ledger, retry: retryTask(ledger) };
}

describe('ACB.10 看板正式交付', () => {
  it('通用重试允许分发节点恢复，拒绝已完成的节点与逐项父节点', async () => {
    const host = controlledHost(1, 1);
    vi.mocked(host.listInputs).mockRejectedValueOnce(new Error('输入暂不可读'));
    service = registerWebBoardHost(host.options);
    const { runId } = await receipt(await send(launch), 201);
    await service.drain();
    const failed = await current(runId);
    expect(failed.workItems[0]!.status).toBe('revision');
    const retry = retryTask(failed, 0);
    expect((await send(retry)).status).toBe(200);
    expect((await send(retry)).status).toBe(200);
    const done = await current(runId);
    expect(done.workItems[0]!.status).toBe('completed');
    await controlReply(await send(retryTask(done, 0)), 409);
    await controlReply(await send(retryTask(done, 1)), 409);
    expect(host.listInputs).toHaveBeenCalledTimes(2);
    expect(host.starts).toEqual([]);
  });

  it('C7 失败后重连只读，重试应答丢失、并发提交和操作重放都只执行一次汇总', async () => {
    const { host, ledger, retry } = await failedSummary();
    const { runId } = ledger;
    const target = { definitionId, runId };
    await receipt(await lookup());
    await receipt(await get(target));
    await receipt(await send({ action: 'advance', ...target }));
    await service!.drain();
    expect(await current(runId)).toEqual(ledger);
    const wake = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const pending = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(host.summarize).mockImplementationOnce(async request => {
      pending.resolve();
      await resume.promise;
      return writeSummary(request);
    });
    const controller = new AbortController();
    const first = POST(new Request(url, {
      method: 'POST', headers: { origin }, body: JSON.stringify(retry), signal: controller.signal,
    }));
    const second = send(retry);
    try {
      await pending.promise;
      controller.abort();
      await controlReply(await send({ ...retry, operationId: randomUUID() }), 409);
    } finally { resume.resolve(); }
    await first;
    const expected = { status: 'accepted', ...target, definitionVersion: 1 };
    expect(await (await second).json()).toEqual(expected);
    expect(await (await send(retry)).json()).toEqual(expected);
    await controlReply(await send({ ...retry, operationId: randomUUID() }), 409);
    await service!.drain();
    const after = await current(runId);
    expect(after.status).toBe('completed');
    expect(after.workItems.slice(0, 2)).toEqual(ledger.workItems.slice(0, 2));
    expect(after.workItems[2]!.workerAttempts).toHaveLength(2);
    expect(host.summarize).toHaveBeenCalledTimes(2);
    expect(host.starts.toSorted()).toEqual([1, 2]);
    expect(host.listInputs).toHaveBeenCalledOnce();
    expect(wake).not.toHaveBeenCalled();
  });

  it('C7 取消先于重试认领落账时返回未确认，不回退或补发汇总', async () => {
    const { host, ledger, retry } = await failedSummary();
    const cancel = {
      action: 'cancel', definitionId, runId: ledger.runId, operationId: randomUUID(), expectedRunRevision: ledger.revision,
    };
    const retries = vi.spyOn(StandaloneBoardHost.prototype, 'retryTask');
    const inspect = CollaborationExecutionStore.prototype.inspectStandaloneRunForExecution;
    vi.spyOn(CollaborationExecutionStore.prototype, 'inspectStandaloneRunForExecution').mockImplementationOnce(
      async function (this: CollaborationExecutionStore, ...args: Parameters<typeof inspect>) {
        const before = await inspect.apply(this, args);
        await controlReply(await send(cancel));
        return before;
      },
    );

    const response = await send(retry);
    await service!.drain();
    const stopped = await current(ledger.runId);
    expect(stopped.operations.slice(ledger.revision)).toMatchObject([
      { kind: 'batch-stop', operationId: cancel.operationId },
    ]);
    expect(stopped.workItems).toEqual(ledger.workItems);
    expect(retries).toHaveBeenCalledOnce();
    expect(await retries.mock.results[0]!.value).toEqual(stopped);
    expect(host.summarize).toHaveBeenCalledOnce();
    expect(host.starts.toSorted()).toEqual([1, 2]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: '批量操作未确认，请刷新后核对当前状态' });
  });

  it('C7 拒绝伪造来源、错误目标、旧快照、授权失效和普通执行入口，不泄露宿主错误', async () => {
    const { host, ledger, retry } = await failedSummary();
    const before = await snapshot();
    const denied: Record<string, string>[] = [
      {}, { 'sec-fetch-site': 'same-origin' }, { origin: 'https://example.org' }, { origin, 'x-user-id': userId },
      { origin, 'sec-fetch-site': 'cross-site' }, { origin, 'x-forwarded-for': '192.0.2.1' },
    ];
    for (const headers of denied) { await controlReply(await send(retry, headers), 403); }
    for (const invalid of [
      { ...retry, expectedRunRevision: undefined }, { ...retry, expectedWorkItemRevision: -1 },
      { ...retry, userId }, { ...retry, operationId: '../private' }, { ...retry, workItemId: 'another:report' },
      { ...retry, itemId: rows(ledger)[0]!.itemId }, { ...retry, receipt: 'PRIVATE' },
    ]) { await controlReply(await send(invalid), 400); }
    for (const stale of [
      { ...retry, expectedRunRevision: ledger.revision - 1 }, { ...retry, expectedWorkItemRevision: 0 },
      { ...retry, workItemId: ledger.workItems[0]!.id }, { ...retry, workItemId: ledger.workItems[1]!.id },
      { ...retry, workItemId: `${ledger.runId}:missing` },
    ]) { await controlReply(await send(stale), 409); }
    for (const item of ledger.workItems) {
      expect((await send({
        action: 'execute', definitionId, runId: ledger.runId, workItemId: item.id, operationId: randomUUID(),
      })).status).toBe(400);
    }
    const authorize = vi.spyOn(host.options.dependencies.standaloneBatchHost, 'authorize');
    authorize.mockResolvedValueOnce(null);
    await controlReply(await send(retry), 409);
    authorize.mockRejectedValueOnce(new Error('PRIVATE_HOST /tmp/PRIVATE_FILE'));
    await controlReply(await send(retry), 409);
    service!.close();
    await controlReply(await send(retry), 503);
    expect(await snapshot()).toEqual(before);
    expect(host.summarize).toHaveBeenCalledOnce();
    expect(host.starts).toHaveLength(2);
  });

  it('C8 父节点审批沿用详情版本，过期决定不推进，新决定通过后只汇总一次', async () => {
    const draft = await reviseAgentCollaboration(definitionId);
    await saveAgentCollaboration({
      ...draft, deliveries: draft.deliveries.map(item => item.id === 'model'
        ? { ...item, requiresHitl: true, approverName: '用户' } : item),
    });
    const { version } = await publishAgentCollaboration(definitionId, root, undefined, capabilities);
    const host = controlledHost(1, 1);
    service = registerWebBoardHost(host.options);
    gates[0]!.resolve();
    const { runId } = await receipt(await send({ ...launch, version }), 201, version);
    await service.drain();
    const ledger = await current(runId);
    const parent = ledger.workItems[1]!;
    expect(parent.status).toBe('waiting_hitl');
    const decide = {
      definitionId, runId, action: 'decide', decision: 'approve', operationId: randomUUID(), workItemId: parent.id,
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: parent.revision,
    };
    expect((await send({ ...decide, expectedWorkItemRevision: parent.revision - 1 })).status).toBe(409);
    expect((await send({ ...decide, expectedRunRevision: ledger.revision - 1 })).status).toBe(409);
    await controlReply(await send(retryTask(ledger)), 409);
    expect(await current(runId)).toEqual(ledger);
    expect(host.summarize).not.toHaveBeenCalled();
    await receipt(await send(decide), 200, version);
    const advance = { definitionId, runId, action: 'advance' };
    await Promise.all([send(advance), send(advance)]);
    await service.drain();
    expect((await current(runId)).status).toBe('completed');
    expect(host.summarize).toHaveBeenCalledOnce();
  });
});

const proofDigest = createHash('sha256').update('trusted dispatch journal').digest('hex');
function reconcile(ledger: StandaloneRunLedger): StandaloneBoardReconciliationRequest & { action: 'reconcile' } {
  const { workItemId, itemId, revision } = rows(ledger)[0]!;
  return {
    action: 'reconcile', definitionId, runId: ledger.runId, workItemId, itemId,
    attemptId: attempt(ledger).attemptId, operationId: randomUUID(), expectedItemRevision: revision,
  };
}

async function controlReply(response: Response, status = 200): Promise<unknown> {
  expect(response.status).toBe(status);
  const text = await response.text();
  expect(text).not.toMatch(/PRIVATE_|acb-[a-f0-9]{32}|operation|claim|session|attempt|receipt|proof|inputRef|userId|ownerId|itemId|batchId|toolName/i);
  return JSON.parse(text).data;
}

// Keep the durable claim, but close the real host before it can create a session.
async function interruptedClaim(): Promise<{ host: ReturnType<typeof controlledHost>; ledger: StandaloneRunLedger }> {
  vi.useFakeTimers({ toFake: ['Date'] });
  const host = controlledHost(1, 1);
  const claim = CollaborationExecutionStore.prototype.claimStandaloneItems;
  vi.spyOn(CollaborationExecutionStore.prototype, 'claimStandaloneItems').mockImplementationOnce(
    async function (this: CollaborationExecutionStore, input) {
      const grant = await claim.call(this, input);
      service!.close();
      return grant;
    },
  );
  service = registerWebBoardHost(host.options);
  const { runId } = await receipt(await send(launch), 201);
  await service.drain();
  const ledger = await current(runId);
  expect(attempt(ledger).confirmedAt).toBeUndefined();
  expect(host.starts).toEqual([]);
  vi.setSystemTime(Date.now() + 300_000);
  return { host, ledger };
}

describe('ACB.11-C4 启动恢复与安全续排', () => {
  it('有效租约只恢复占用，过期后有未派发证明才自动续排一次', async () => {
    const { host, ledger } = await interruptedClaim();
    const expiry = Date.parse(attempt(ledger).leaseExpiresAt);
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      ({ attempt, ownerId, state: 'not_dispatched' as const, proofDigest }));
    const startup = [{ definitionId, runId: ledger.runId, operationId: randomUUID() }];
    const options = {
      ...host.options, startup, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    };
    vi.setSystemTime(expiry - 1);
    const capacity = new StandaloneItemCapacity(1);
    const before = await snapshot();
    service = registerWebBoardHost({ ...options, capacity });
    await service.ready;
    await service.drain();
    service.close();
    expect(capacity.available).toBe(0);
    expect(inspect).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    vi.setSystemTime(expiry);
    gates[0]!.resolve();
    service = registerWebBoardHost({ ...options, capacity });
    await service.ready;
    await service.drain();
    const after = await current(ledger.runId);
    expect(rows(after)[0]!.workerAttempts).toHaveLength(2);
    expect(rows(after)[0]!.status).toBe('submitted');
    expect(inspect).toHaveBeenCalledOnce();
    expect(capacity.available).toBe(1);
    expect(host.starts).toEqual([1]);
    expect(host.listInputs).toHaveBeenCalledOnce();
  });

  it.each(['before', 'after'])('工具回执已登记、提交 %s 中断，恢复两次只接纳一份', async phase => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const host = controlledHost(1, 1);
    const journal = new Map<string, StandaloneItemCompletionProof>();
    const recordItemCompletion = vi.fn(async (proof: StandaloneItemCompletionProof) => {
      journal.set(proof.attempt.claimOperationId, structuredClone(proof));
    });
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      journal.get(attempt.claimOperationId) ?? { attempt, ownerId, state: 'unknown' as const });
    const dependencies = { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect };
    const submit = CollaborationExecutionStore.prototype.submitStandaloneItemResult;
    vi.spyOn(CollaborationExecutionStore.prototype, 'submitStandaloneItemResult').mockImplementationOnce(
      async function (this: CollaborationExecutionStore, claim, result) {
        if (phase === 'after') { await submit.call(this, claim, result); }
        throw new Error('PRIVATE_LOST_REPLY');
      },
    );
    service = registerWebBoardHost({ ...host.options, recordItemCompletion, dependencies });
    gates[0]!.resolve();
    const { runId } = await receipt(await send(launch), 201);
    await service.drain();
    service.close();
    expect(recordItemCompletion).toHaveBeenCalledOnce();
    expect(host.errors).toHaveBeenCalledOnce();
    const first = await current(runId);
    expect(rows(first)[0]!.status).toBe(phase === 'before' ? 'running' : 'submitted');
    vi.setSystemTime(Date.now() + 300_000);
    const startup = [{ definitionId, runId, operationId: randomUUID() }];
    const restart = async (): Promise<void> => {
      const capacity = new StandaloneItemCapacity(1);
      service = registerWebBoardHost({ ...host.options, capacity, recordItemCompletion, dependencies, startup });
      await service.ready;
      await service.drain();
      service.close();
      expect(capacity.available).toBe(1);
    };
    await restart();
    const recovered = await current(runId);
    expect(attempt(recovered).submission!.receipt).toEqual(journal.get(attempt(first).claimOperationId)!.receipt);
    expect(recovered.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    const bytes = await snapshot();
    await restart();
    await receipt(await lookup());
    expect(await snapshot()).toEqual(bytes);
    expect(inspect).toHaveBeenCalledTimes(phase === 'before' ? 1 : 0);
    expect(host.starts).toEqual([1]);
    expect(host.listInputs).toHaveBeenCalledOnce();
  });

  it('全部授权运行恢复前拦住旧入口，未知占用使另一运行无法补位', async () => {
    const { host, ledger } = await interruptedClaim();
    const { ledger: other } = await launchStandaloneBoardRun(boardStore(), { ...request, requestId: randomUUID() },
      root, undefined, capabilities);
    const capacity = new StandaloneItemCapacity(1);
    const startup = [other, ledger].map(({ runId }) => ({ definitionId, runId, operationId: randomUUID() }));
    const proceed = Promise.withResolvers<void>();
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) => {
      await proceed.promise;
      return { attempt, ownerId, state: 'unknown' as const };
    });
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    service = registerWebBoardHost({
      ...host.options, capacity, startup, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    });
    try {
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      expect(capacity.available).toBe(0);
      await expectAvailability(false);
      const before = await snapshot();
      expect((await send({ ...launch, requestId: randomUUID() })).status).toBe(400);
      expect((await send({ action: 'advance', definitionId, runId: other.runId })).status).toBe(400);
      await controlReply(await send(reconcile(ledger)), 503);
      await controlReply(await send(retryTask(ledger)), 503);
      await receipt(await lookup());
      expect(advance).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(before);
    } finally { proceed.resolve(); }
    await service.ready;
    await service.drain();
    await expectAvailability(true, 1);
    expect(advance).toHaveBeenCalledTimes(2);
    expect(rows(await current(ledger.runId))[0]!.status).toBe('unknown');
    expect(rows(await current(other.runId))[0]!.status).toBe('pending');
    expect(capacity.available).toBe(0);
    expect(host.starts).toEqual([]);
  });

  it.each(['invalid', 'close'])('核对中遇到 %s 时不发布宿主、不推进或释放未决名额', async fault => {
    const { host, ledger } = await interruptedClaim();
    const capacity = new StandaloneItemCapacity(2);
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) => {
      if (fault === 'close') { service!.close(); }
      return { attempt, ownerId: fault === 'invalid' ? 'PRIVATE_OTHER' : ownerId, state: 'unknown' as const };
    });
    const startup = [{ definitionId, runId: ledger.runId, operationId: randomUUID() }];
    service = registerWebBoardHost({
      ...host.options, capacity, startup, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    });
    await expect(service.ready).rejects.toThrow();
    await service.drain();
    expect(inspect).toHaveBeenCalledOnce();
    expect(advance).not.toHaveBeenCalled();
    expect(capacity.available).toBe(1);
    expect(host.starts).toEqual([]);
    await controlReply(await send(reconcile(ledger)), 503);
    expect((await send({ action: 'advance', definitionId, runId: ledger.runId })).status).toBe(400);
  });
});

describe('ACB.11-C5 批次命令与只读边界', () => {
  it('拒绝跨源、伪造证明、无宿主、关闭和过期版本，查询及旧命令无法恢复或重发', async () => {
    const { host, ledger } = await interruptedClaim();
    const target = { definitionId, runId: ledger.runId };
    const cancel = { ...target, action: 'cancel', operationId: randomUUID(), expectedRunRevision: ledger.revision };
    const check = reconcile(ledger);
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      ({ attempt, ownerId, state: 'unknown' as const }));
    const options = {
      ...host.options, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    };
    const before = await snapshot();
    const calls = vi.mocked(agentManager.getOrCreateAgent).mock.calls.length;
    await controlReply(await send(cancel), 503);
    await controlReply(await send(check), 503);
    service = registerWebBoardHost({ ...options, capabilities: undefined });
    await controlReply(await send(check), 503);
    service.close();
    service = registerWebBoardHost(options);
    const denied: Record<string, string>[] = [
      {}, { origin: 'https://example.com' }, { origin, 'sec-fetch-site': 'cross-site' },
      { origin, 'x-forwarded-for': '192.0.2.1' }, { origin, 'x-originos-user-id': userId },
    ];
    for (const command of [cancel, check]) {
      for (const headers of denied) { await controlReply(await send(command, headers), 403); }
      for (const key of ['claim', 'claimOperationId', 'sessionId', 'ownerId', 'receipt', 'observation', 'proofDigest',
        'host', 'capabilities', 'userId', 'files', 'inputRef', 'toolName', 'stopRequestedAt', 'force']) {
        await controlReply(await send({ ...command, [key]: 'PRIVATE' }), 400);
      }
      await controlReply(await POST(new Request(`${url}?userId=default`, {
        method: 'POST', headers: { origin }, body: JSON.stringify(command),
      })), 400);
      await controlReply(await PATCH(new Request(url, {
        method: 'PATCH', headers: { origin }, body: JSON.stringify(command),
      })), 400);
      await controlReply(await send({ ...command, operationId: '../private' }), 400);
    }
    for (const invalid of [
      { ...target, action: 'recover', operationId: randomUUID() }, { ...check, action: 'retry' },
      { ...cancel, expectedRunRevision: -1 }, { ...check, expectedItemRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...check, itemId: 'invalid' }, { ...check, workItemId: 'other:job' }, { ...check, attemptId: '' },
    ]) { await controlReply(await send(invalid), 400); }
    await controlReply(await send({ ...cancel, expectedRunRevision: 0 }), 409);
    await controlReply(await send({ ...check, expectedItemRevision: 0 }), 409);
    await controlReply(await send({ ...check, attemptId: 'attempt-other' }), 409);
    expect((await get({ ...target, action: 'recover' })).status).toBe(400);
    for (let n = 0; n < 2; n++) {
      await receipt(await get(target));
      await receipt(await lookup());
      await (await get({ definitionId })).json();
    }
    await receipt(await send({ ...target, action: 'advance' }));
    expect((await send({ ...target, action: 'execute', workItemId: check.workItemId, operationId: randomUUID() })).status).toBe(400);
    await service.drain();
    service.close();
    await controlReply(await send(cancel), 503);
    expect(inspect).not.toHaveBeenCalled();
    expect(agentManager.getOrCreateAgent).toHaveBeenCalledTimes(calls);
    expect(host.starts).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('未知状态与宿主错误不触发重发，证实从未派发后仅续排一次，重放不再唤醒', async () => {
    const { host, ledger } = await interruptedClaim();
    let proved = false;
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      proved ? { attempt, ownerId, state: 'not_dispatched' as const, proofDigest }
        : { attempt, ownerId, state: 'unknown' as const });
    const capacity = new StandaloneItemCapacity(1);
    const wake = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    service = registerWebBoardHost({
      ...host.options, capacity, startup: [{ definitionId, runId: ledger.runId, operationId: randomUUID() }],
      dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    });
    await service.ready;
    await service.drain();
    const unknown = await current(ledger.runId);
    expect(rows(unknown)[0]!.status).toBe('unknown');
    const check = reconcile(unknown);
    const snapshotBefore = await snapshot();
    await itemReply(await send({ ...check, action: 'retryItem' }), 409);
    const query = itemTarget(unknown, 0);
    const pendingHistory = await itemReply(await GET(new Request(`${url}?${query.search}`, { headers: { origin } })));
    expect(pendingHistory).toMatchObject({ ...query.query, itemStatus: 'unknown', attemptId: check.attemptId });
    expect(pendingHistory).not.toHaveProperty('resumeAction');
    expect(await snapshot()).toEqual(snapshotBefore);
    inspect.mockRejectedValueOnce(new Error('PRIVATE_RECEIPT /tmp/PRIVATE_FILE'));
    await controlReply(await send(check), 409);
    expect(await snapshot()).toEqual(snapshotBefore);
    const held = await controlReply(await send(check));
    expect(held).toMatchObject({ itemStatus: 'unknown' });
    const pending = await snapshot();
    expect(await controlReply(await send(check))).toEqual(held);
    await controlReply(await send({ ...check, expectedItemRevision: 0 }), 409);
    await receipt(await lookup());
    expect(await snapshot()).toEqual(pending);
    expect(capacity.available).toBe(0);
    expect(host.starts).toEqual([]);
    expect(wake).toHaveBeenCalledOnce();
    proved = true;
    const next = reconcile(await current(ledger.runId));
    expect(await controlReply(await send(next))).toMatchObject({ itemStatus: 'pending' });
    await vi.waitFor(() => expect(host.starts).toEqual([1]));
    expect(await controlReply(await send(next))).not.toHaveProperty('itemStatus');
    gates[0]!.resolve();
    await service.drain();
    await controlReply(await send(next));
    expect(inspect).toHaveBeenCalledTimes(4);
    expect(wake).toHaveBeenCalledTimes(2);
    const done = await current(ledger.runId);
    expect(rows(done)[0]!.workerAttempts).toHaveLength(2);
    expect(rows(done)[0]!.status).toBe('submitted');
    expect(host.starts).toEqual([1]);
    expect(capacity.available).toBe(1);
  });

  it('并发核对共用一次查询，关闭后等待在途结果但不续排', async () => {
    const { host, ledger } = await interruptedClaim();
    const release = Promise.withResolvers<void>();
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) => {
      await release.promise;
      return { attempt, ownerId, state: 'not_dispatched' as const, proofDigest };
    });
    service = registerWebBoardHost({
      ...host.options, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    });
    const command = reconcile(ledger);
    const replies = Promise.all([send(command), send(command)]);
    let drained = false;
    try {
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      service.close();
      void service.drain().then(() => { drained = true; });
      await controlReply(await send(command), 503);
      expect(drained).toBe(false);
    } finally { release.resolve(); }
    const [first, second] = await replies;
    expect(await controlReply(first)).toEqual(await controlReply(second));
    await service.drain();
    expect(drained).toBe(true);
    expect(inspect).toHaveBeenCalledOnce();
    expect(host.capacity.available).toBe(1);
    expect(rows(await current(ledger.runId))[0]!.status).toBe('pending');
    expect(host.starts).toEqual([]);
  });

  it('普通运行拒绝批次控制和启动恢复，既有账本保持原样', async () => {
    const draft = await reviseAgentCollaboration(definitionId);
    await saveAgentCollaboration({
      ...draft, deliveries: draft.deliveries.map(({ execution: _execution, ...delivery }) => delivery),
    });
    const { version } = await publishAgentCollaboration(definitionId);
    const { runId } = await receipt(await send({ ...launch, version }), 201, version);
    const ordinary = retryTask(await current(runId));
    expect(await (await send(ordinary)).json()).toEqual({ status: 'ordinary' });
    const host = controlledHost(1);
    service = registerWebBoardHost(host.options);
    const target = { definitionId, runId, operationId: randomUUID() };
    const before = await snapshot();
    await controlReply(await send({ ...target, action: 'cancel', expectedRunRevision: 0 }), 409);
    await controlReply(await send({
      ...target, action: 'reconcile', workItemId: `${runId}:model`, itemId: `item-${proofDigest}`,
      attemptId: 'attempt-1', expectedItemRevision: 1,
    }), 409);
    service.close();
    service = registerWebBoardHost({ ...host.options, startup: [target] });
    await expect(service.ready).rejects.toThrow();
    expect(agentManager.getOrCreateAgent).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });
});

describe('ACB.11-C6 批次取消优先', () => {
  it('第 2 项落账到补位之间取消，拒停仍占位，重复取消与迟到结果均不能覆盖已提交文件', async () => {
    const host = controlledHost(2, 3);
    const committed = Promise.withResolvers<StandaloneRunLedger>();
    const acknowledge = Promise.withResolvers<void>();
    const submit = CollaborationExecutionStore.prototype.submitStandaloneItemResult;
    vi.spyOn(CollaborationExecutionStore.prototype, 'submitStandaloneItemResult').mockImplementationOnce(
      async function (this: CollaborationExecutionStore, claim, result) {
        const ledger = await submit.call(this, claim, result);
        committed.resolve(ledger);
        await acknowledge.promise;
        return ledger;
      },
    );
    let exited = false;
    const persisted: boolean[] = [];
    const requestItemStop = vi.fn(async (ticket: StandaloneItemRecoveryTicket) => {
      const stored = await current(ticket.attempt.runId);
      persisted.push(!!ticket.stopRequestedAt && ticket.stopRequestedAt === stored.stopRequestedAt);
      throw new Error('PRIVATE_STOP_FAILED');
    });
    const inspect = vi.fn(async ({ attempt, ownerId }: StandaloneItemRecoveryTicket) =>
      exited ? { attempt, ownerId, state: 'exited' as const, proofDigest } : { attempt, ownerId, state: 'running' as const });
    service = registerWebBoardHost({
      ...host.options, requestItemStop, dependencies: { ...host.options.dependencies, inspectStandaloneItemRecovery: inspect },
    });
    const { runId } = await receipt(await send(launch), 201);
    await vi.waitFor(() => expect(host.active).toEqual(new Set([1, 2])));
    gates[1]!.resolve();
    const before = await committed.promise;
    const cancel = { action: 'cancel', definitionId, runId, operationId: randomUUID(), expectedRunRevision: before.revision };
    try {
      const reply = await controlReply(await send(cancel));
      expect(reply).toMatchObject({ stopRequestedAt: expect.any(String), unconfirmedItems: 1 });
      expect(await controlReply(await send(cancel))).toEqual(reply);
      expect(persisted).toEqual([true]);
      expect(requestItemStop).toHaveBeenCalledOnce();
      await receipt(await send({ action: 'advance', definitionId, runId }));
      await receipt(await send(launch));
    } finally {
      acknowledge.resolve();
      gates[0]!.resolve();
    }
    await service.drain();
    const stopped = await current(runId);
    expect(rows(stopped).map(row => row.status)).toEqual(['unknown', 'submitted', 'pending']);
    expect(attempt(stopped).submission).toBeUndefined();
    expect(attempt(stopped, 1).submission).toEqual(attempt(before, 1).submission);
    expect(host.capacity.available).toBe(1);
    const bytes = await snapshot();
    expect(await receipt(await lookup())).toMatchObject({ stopRequestedAt: stopped.stopRequestedAt, unconfirmedItems: 1 });
    await receipt(await get({ definitionId, runId }));
    expect(await snapshot()).toEqual(bytes);
    exited = true;
    const check = reconcile(stopped);
    const confirmed = await controlReply(await send(check));
    expect(confirmed).toMatchObject({ unconfirmedItems: 0, itemStatus: 'canceled' });
    expect(await controlReply(await send(check))).toEqual(confirmed);
    await controlReply(await send(cancel));
    await service.drain();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(host.capacity.available).toBe(2);
    const after = await current(runId);
    expect(after.operations.filter(op => op.kind === 'batch-stop')).toHaveLength(1);
    expect(after.operations.filter(op => op.kind === 'item-submit')).toHaveLength(1);
    expect(rows(after).map(row => row.status)).toEqual(['canceled', 'submitted', 'pending']);
    service.close();
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const startup = [{ definitionId, runId, operationId: randomUUID() }];
    service = registerWebBoardHost({ ...host.options, startup });
    await service.ready;
    await service.drain();
    expect(advance).not.toHaveBeenCalled();
    expect(await current(runId)).toEqual(after);
    expect(host.starts.toSorted()).toEqual([1, 2]);
  });
});

function itemTarget(ledger: StandaloneRunLedger, index: number): {
  query: StandaloneItemHistoryQuery; search: URLSearchParams; command: StandaloneBoardReconciliationRequest;
} {
  const { runId, workItemId, itemId, revision } = rows(ledger)[index]!;
  const query = { definitionId, runId, workItemId, itemId };
  return {
    query, search: new URLSearchParams({ view: 'itemHistory', ...query }),
    command: { ...query, attemptId: attempt(ledger, index).attemptId, expectedItemRevision: revision, operationId: randomUUID() },
  };
}

async function itemReply(response: Response, status = 200): Promise<unknown> {
  expect(response.status).toBe(status);
  if (status === 200) { expect(response.headers.get('cache-control')).toContain('no-store'); }
  const text = await response.text();
  expect(text).not.toMatch(/PRIVATE|acb-[a-f0-9]{32}|sessionId|inputRef|operationId|ownerId|toolCallId|supplement"|reference|note"/i);
  return JSON.parse(text).data;
}

async function withRunServer(check: (address: string) => Promise<void>): Promise<void> {
  const server = createServer(async (incoming, outgoing) => {
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (typeof value === 'string') { headers.set(key, value); }
      }
      const post = incoming.method === 'POST';
      const request = new Request(`http://${incoming.headers.host}${incoming.url}`, {
        method: incoming.method, headers, body: post ? (await buffer(incoming)).toString() : undefined,
      });
      const result = await (post ? POST : GET)(request);
      outgoing.writeHead(result.status, Object.fromEntries(result.headers));
      outgoing.end(await result.text());
    } catch { outgoing.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') { throw new Error('测试端口不可用'); }
    await check(`http://127.0.0.1:${address.port}${new URL(url).pathname}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('ACB.11 Web 单项命令与历史', () => {
  it('C1/C2 附件在锁内撤权时不执行，同号异载荷竞争交由账本裁决', async () => {
    const host = controlledHost(2, 3, true);
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const file = 'PRIVATE_FILE';
    await writeFile(path.join(root, 'input', file), '38');
    let calls = 0;
    service = registerWebBoardHost({
      ...host.options,
      dependencies: {
        ...host.options.dependencies,
        standaloneItemHost: {
          ...host.options.dependencies.standaloneItemHost,
          authorizeSupplement: async scope => {
            calls++;
            if (calls === 2) { return null; }
            if (calls === 3) { entered.resolve(); await proceed.promise; }
            return { scope, inputRoot: path.join(root, 'input'), relativePath: file, inputBytes: 2,
              digest: createHash('sha256').update('38').digest('hex') };
          },
        },
      },
    });
    gates.forEach(gate => gate.resolve());
    const { runId } = await receipt(await send(launch), 201);
    await service.drain();
    const before = await current(runId);
    const { command } = itemTarget(before, 2);
    const supply = { ...command, action: 'supplementItem', reference: 'PRIVATE_REF' };
    await itemReply(await send(supply), 403);
    expect(await current(runId)).toEqual(before);
    const blocked = send(supply);
    try {
      await entered.promise;
      await itemReply(await send({ ...command, action: 'supplementItem', note: '直径为三十八毫米' }));
    } finally { proceed.resolve(); }
    await itemReply(await blocked, 409);
    await service.drain();
    expect(host.starts.filter(index => index === 3)).toHaveLength(2);
    expect(host.supplements).toEqual([]);
    expect(rows(await current(runId))[2]!.status).toBe('submitted');
  });

  it('C1/C2/C7 能力核验、发布和发起三节点，重启后 HTTP 补料重试，峰值四、建模二十二次、一次汇总、零审批', async () => {
    const host = controlledHost(4, 20, true);
    const attachment = 'diameter=38';
    await writeFile(path.join(root, 'input', 'PRIVATE_FILE'), attachment);
    const authorize = vi.fn();
    const options: WebBoardHostOptions = {
      ...host.options,
      dependencies: {
        ...host.options.dependencies,
        standaloneItemHost: {
          ...host.options.dependencies.standaloneItemHost,
          authorizeSupplement: async scope => {
            authorize(scope);
            if (scope.reference !== 'PRIVATE_REF' || scope.inputRef !== 'PRIVATE_3') { return null; }
            return {
              scope, inputRoot: path.join(root, 'input'), relativePath: 'PRIVATE_FILE', inputBytes: attachment.length,
              digest: createHash('sha256').update(attachment).digest('hex'),
            };
          },
        },
      },
    };
    await reviseAgentCollaboration(definitionId);
    await expectAvailability(false);
    service = registerWebBoardHost(options);
    await service.ready;
    await expectAvailability(true, 1);
    expect(await (await publish()).json()).toMatchObject({ data: { id: definitionId, version: 2, status: 'published' } });
    await expectAvailability(true, 2);
    const { runId } = await receipt(await send({ ...launch, version: 2 }), 201, 2);
    await vi.waitFor(() => expect(host.active.size).toBe(4), { timeout: 5000 });
    gates.forEach(gate => gate.resolve());
    await service.drain();
    service.close();
    await expectAvailability(false);
    const before = await current(runId);
    expect(host.summarize).not.toHaveBeenCalled();
    expect(rows(before).filter(row => row.status === 'submitted')).toHaveLength(18);
    const third = itemTarget(before, 2);
    const seventh = itemTarget(before, 6);
    const supplement = { action: 'supplementItem', ...third.command, note: 'PRIVATE 尺寸', reference: 'PRIVATE_REF' };
    const retry = { action: 'retryItem', ...seventh.command };
    await withRunServer(async address => {
      const headers = { origin: new URL(address).origin, 'content-type': 'application/json' };
      const post = (command: object): Promise<Response> => fetch(address, { method: 'POST', headers, body: JSON.stringify(command) });
      const read = (search: URLSearchParams): Promise<Response> => fetch(`${address}?${search}`, { headers });
      const bytes = await snapshot();
      await itemReply(await post(supplement), 503);
      expect(await itemReply(await read(third.search))).toMatchObject({
        ...third.query, status: 'available', resumeAction: 'supplementItem',
        attempts: [{ attemptId: third.command.attemptId, confirmed: true, reason: '缺少尺寸' }],
      });
      expect(await snapshot()).toEqual(bytes);
      service = registerWebBoardHost({
        ...options, capacity: new StandaloneItemCapacity(4), startup: [{ definitionId, runId, operationId: randomUUID() }],
      });
      await service.ready;
      await service.drain();
      await expectAvailability(true, 2);
      await itemReply(await post({ ...supplement, reference: 'unauthorized' }), 403);
      await itemReply(await post({ ...retry, attemptId: third.command.attemptId }), 409);
      await itemReply(await post({ ...retry, expectedItemRevision: 0 }), 409);
      await itemReply(await post({ ...retry, itemId: third.query.itemId }), 409);
      await itemReply(await post({ ...retry, ...itemTarget(before, 0).command }), 409);
      expect(await snapshot()).toEqual(bytes);
      expect(host.starts).toHaveLength(20);

      const [first, duplicate] = await Promise.all([post(supplement), post(supplement)]);
      const queued = await itemReply(first);
      expect(queued).toMatchObject({ ...third.query, status: 'queued', itemRevision: third.command.expectedItemRevision + 1 });
      expect(await itemReply(duplicate)).toEqual(queued);
      await itemReply(await post({ ...supplement, note: '另一份说明' }), 409);
      await service.drain();
      expect(host.supplements).toEqual([attachment]);
      expect(authorize.mock.calls.length).toBeGreaterThan(2);
      const after = await current(runId);
      expect(rows(after).filter(row => row.status === 'submitted')).toHaveLength(19);
      expect(rows(after).filter(row => row.ordinal !== 3)).toEqual(rows(before).filter(row => row.ordinal !== 3));
      expect(rows(after)[2]).toMatchObject({ itemId: third.query.itemId, workItemId: third.query.workItemId, digest: inputs[2]!.digest });

      const pair = await Promise.all([post(retry), post({ ...retry, operationId: randomUUID() })]);
      expect(pair.map(reply => reply.status).sort()).toEqual([200, 409]);
      await service.drain();
      expect(host.starts).toHaveLength(22);
      expect(host.starts.slice(20)).toEqual([3, 7]);
      expect(host.errors).not.toHaveBeenCalled();
      expect(host.summarize).toHaveBeenCalledOnce();
      const done = await current(runId);
      expect(done.status).toBe('completed');
      expect(host.peak()).toBe(4);
      expect(host.listInputs).toHaveBeenCalledOnce();
      expect(new Set(rows(done).flatMap(row => row.workerAttempts!.map(entry => entry.expectedSessionId))).size).toBe(22);
      expect(done.workItems.map(item => item.status)).toEqual(['completed', 'completed', 'completed']);
      expect(done.workItems[2]!.workerAttempts).toHaveLength(1);
      expect(done.operations.filter(op => op.kind === 'collection')).toHaveLength(1);
      expect(done.operations.filter(op => op.kind === 'decision')).toHaveLength(0);
      const board: SupervisorTaskBoardProjection = await (await detail(new Request(
        `${origin}/api/collaboration/task-board?${new URLSearchParams({ definitionId, runId })}`, { headers: { origin } },
      ))).json();
      expect(board.standaloneRuns![0]!.tasks.filter(task => task.acceptance)).toHaveLength(0);
      expect(rows(done).map(row => row.workerAttempts!.at(-1)!.submission!.receipt.outputs[0]!.digest))
        .toEqual(inputs.map(entry => entry.digest));
      expect(rows(done).filter(row => ![3, 7].includes(row.ordinal)))
        .toEqual(rows(before).filter(row => ![3, 7].includes(row.ordinal)));
      const finalBytes = await snapshot();
      expect(await itemReply(await post(supplement))).toEqual(queued);
      for (const target of [third, seventh]) {
        expect(await itemReply(await read(target.search))).toMatchObject({
          ...target.query, status: 'available', itemStatus: 'submitted',
          attempts: [{ attemptId: target.command.attemptId, confirmed: true }, { confirmed: true, status: 'submitted' }],
        });
      }
      expect(await snapshot()).toEqual(finalBytes);
    });
  }, 20000);

  it('C5 只接受本机可信主体、授权引用和严格作用域，拒绝越源、路径、强制重试及伪造身份', async () => {
    const { ledger, host } = await interruptedClaim();
    const target = itemTarget(ledger, 0);
    const retry = { ...target.command, action: 'retryItem' };
    const supply = { ...target.command, action: 'supplementItem', note: '补充尺寸' };
    service = registerWebBoardHost(host.options);
    const before = await snapshot();
    const denied: Record<string, string>[] = [{}, { origin: 'https://example.com' },
      { origin, 'sec-fetch-site': 'cross-site' }, { origin, 'x-user-id': 'default' }, { origin, 'x-real-ip': '192.0.2.1' }];
    for (const headers of denied) {
      await itemReply(await GET(new Request(`${url}?${target.search}`, { headers })), 403);
      for (const command of [supply, retry]) { await itemReply(await send(command, headers), 403); }
    }
    await itemReply(await send(supply, { 'sec-fetch-site': 'same-origin' }), 403);
    for (const extra of ['&itemId=other', '&userId=default', '&attemptId=old', '&view=itemHistory', '&sessionId=PRIVATE']) {
      await itemReply(await GET(new Request(`${url}?${target.search}${extra}`, { headers: { origin } })), 400);
    }
    for (const fields of [
      { userId }, { force: true }, { inputRef: 'PRIVATE' }, { path: '/PRIVATE' }, { sessionId: 'PRIVATE' },
      { note: '   ' }, { note: '/PRIVATE' }, { reference: '../PRIVATE' }, { reference: 'file:///PRIVATE' },
      { reference: 'C:\\PRIVATE' }, { workItemId: 'other:model' }, { expectedItemRevision: 1.5 },
    ]) { await itemReply(await send({ ...supply, ...fields }), 400); }
    await itemReply(await send({ ...retry, note: '覆盖原始输入' }), 400);
    await itemReply(await POST(new Request(`${url}?force=true`, {
      method: 'POST', headers: { origin }, body: JSON.stringify(retry),
    })), 400);
    await itemReply(await send(retry), 409);
    await itemReply(await send(supply), 409);
    expect(host.starts).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });
});
