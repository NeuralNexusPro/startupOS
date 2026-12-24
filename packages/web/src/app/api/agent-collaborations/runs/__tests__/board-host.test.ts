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
  StandaloneBoardHost, StandaloneItemCapacity, launchStandaloneBoardRun, type StandaloneBatchToolParameters,
  type StandaloneBatchItem, type StandaloneItemToolParameters, type StandaloneRunLedger, type StandaloneBoardHostOptions,
} from '@originos/core/modules/collaboration-runtime/facade';
import { Agent, type AgentEvent, type AgentTool, type AgentToolResult } from '@originos/pi-agent-adapter';
import { Type } from '@sinclair/typebox';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardStore, registerWebBoardHost } from '@/services/agent-collaboration/board-host';

import { GET as detail } from '../../../collaboration/task-board/route';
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
  const method = body.action === 'launch' ? 'POST' : 'PATCH';
  return (method === 'POST' ? POST : PATCH)(new Request(url, { method, headers, body: JSON.stringify(body) }));
};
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

// Use a real Pi loop, tool capture, input/output files, session and execution stores.
// The model stream and private tool are controlled. The test never issues an item claim.
function controlledHost(limit: number): {
  starts: number[]; active: Set<number>; peak: () => number; options: StandaloneBoardHostOptions;
  errors: StandaloneBoardHostOptions['onError']; listInputs: () => Promise<typeof inputs>; capacity: StandaloneItemCapacity;
} {
  const active = new Set<number>();
  const starts: number[] = [];
  const errors = vi.fn();
  const capacity = new StandaloneItemCapacity(limit);
  const listInputs = vi.fn(async () => inputs);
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
  const options: StandaloneBoardHostOptions = {
    capabilities, capacity, onError: errors,
    dependencies: {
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
  return { options, starts, active, peak: (): number => peak, errors, capacity, listInputs };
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
  it('发起应答丢失后自动补位，重放和重复推进不多启动一次', async () => {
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
    gates.forEach(gate => gate.resolve());
    await service.drain();
    expect(host.errors).not.toHaveBeenCalled();
    expect(host.peak()).toBe(4);
    expect(host.listInputs).toHaveBeenCalledOnce();
    expect(host.starts).toHaveLength(20);
    expect(new Set(host.starts).size).toBe(20);
    const ledger = await boardStore().inspectStandaloneRun(definitionId, runId);
    expect(rows(ledger).every(row => row.status === 'submitted' && row.workerAttempts?.length === 1)).toBe(true);
    expect(ledger.workItems.map(item => item.status)).toEqual(['completed', 'running', 'pending']);
    expect((await receipt(await lookup())).revision).toBe(ledger.revision);
  });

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
