// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NextRequest } from 'next/server';

import { AgentSessionService } from '@originos/core/lib/features/agent';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore, type ContractIntegrityResult } from '@originos/core/lib/features/solution';
import { getProjectDataDir } from '@originos/core/lib/paths';
import * as runtime from '@originos/core/modules/collaboration-runtime/facade';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { GET as board } from '../route';
import { GET, dynamic } from '../worker-session/route';

const origin = 'http://localhost:3125';
const boardUrl = `${origin}/api/collaboration/task-board`;
const endpoint = `${boardUrl}/worker-session`;
const definitionId = 'drawings';
const agentId = 'artist';
const sessions = new AgentSessionService();
let root: string;

type RunFixture = {
  query: Omit<runtime.StandaloneWorkerSessionQuery, 'after' | 'itemId'>;
  sessionId: string;
  otherWorkItem: string;
};
type ToolEvent = Extract<runtime.StandaloneWorkerSessionEvent, { type: 'tool' }>;

function tool(sessionId: string, sequence: number): ToolEvent & { args: string } {
  const toolCallId = `build-${sequence}`;
  const toolName = 'build_model';
  return {
    sequence, timestamp: 123, type: 'tool', state: 'completed', toolName, toolCallId, args: 'PRIVATE_ARGS',
    presentation: {
      version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-model', action: 'open',
      source: { sessionId, toolCallId, toolName },
      view: {
        kind: 'artifact', viewId: 'viewer', title: '模型',
        artifact: { projectId: 'diagram', artifactId: 'model', buildId: toolCallId, mediaType: 'model/gltf-binary' },
        url: `/api/sandbox/apps/agents/artist/viewer?project=diagram&build=${toolCallId}&artifact=model&session=${sessionId}`,
      },
    },
  };
}

// Write actual bindings, attempts, sessions and approval receipts without launching an Agent.
async function run(attemptId: string, userId = 'default', foreignSession?: string): Promise<RunFixture> {
  const contracts = new SolutionExecutionContractStore(root);
  const store = new runtime.CollaborationExecutionStore({
    load: contracts.load.bind(contracts),
    verifyIntegrity: async (contract): Promise<ContractIntegrityResult> => contracts.verifyIntegrity(contract),
  }, root);
  const { ledger } = await runtime.launchStandaloneBoardRun(store, {
    definitionId, requestId: randomUUID(), version: 1, message: '同名输入 PRIVATE_REQUEST',
  }, root, [{ id: agentId, agentType: 'assistant' }]);
  const target = { definitionId, runId: ledger.runId, workItemId: ledger.workItems[0]!.id };
  const claimed = await store.claimStandaloneWorkItem({
    ...target, operationId: attemptId, payloadHash: 'claim', expectedRunRevision: 0, expectedWorkItemRevision: 0,
  });
  const sessionId = claimed.workItems[0]!.workerAttempts![0]!.expectedSessionId;
  const session = await sessions.createSession({
    sessionId, agentType: 'assistant', projectId: agentId, projectName: agentId, systemPrompt: 'PRIVATE_SYSTEM',
    projectContext: { entryId: agentId, entryType: 'agent', userId },
  });
  session.messages.push({ id: 'msg', timestamp: 123, role: 'user', content: 'PRIVATE_PROMPT' });
  const events = [
    { sequence: 1, timestamp: 123, type: 'message', role: 'assistant', content: `公开 ${attemptId}<think>PRIVATE_REASON</think>` },
    tool(sessionId, 2),
    ...(foreignSession ? [tool(foreignSession, 3)] : []),
  ];
  const snapshot = { ...session, workerHistory: { sessionId, truncated: false, events } };
  await sessions.saveSession(snapshot);
  await store.confirmStandaloneWorkerSession({ ...target, claimOperationId: attemptId, assignedAgentId: agentId, sessionId });
  const confirmed = await store.inspectStandaloneRun(definitionId, ledger.runId);
  const submitted = await store.submitStandaloneDelivery({
    ...target, operationId: `${attemptId}:submit`, claimOperationId: attemptId, payloadHash: 'submit',
    workerSessionId: sessionId, evidenceText: '交付物',
    expectedRunRevision: confirmed.revision, expectedWorkItemRevision: confirmed.workItems[0]!.revision,
  });
  const approved = await store.decideStandaloneDelivery({
    ...target, decision: 'approve', operationId: 'approve', payloadHash: 'approve', approverName: '用户',
    expectedRunRevision: submitted.revision, expectedWorkItemRevision: submitted.workItems[0]!.revision,
  });
  expect(approved.workItems[0]!.approvalReceipt?.decision).toBe('approve');
  return { query: { ...target, attemptId }, sessionId, otherWorkItem: ledger.workItems[1]!.id };
}

let a: RunFixture;
let b: RunFixture;
let foreign: RunFixture;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-worker-web-'));
  vi.stubEnv('DATA_ROOT', root);
  await saveAgentCollaboration({
    id: definitionId, name: '制图', status: 'draft', goal: '制作模型', finalDeliverable: '图纸',
    deliveries: ['first', 'second'].map(id => ({
      id, title: '同名图纸', agentId, artifactName: '图纸', dependsOn: [], externalInputs: ['图纸.dwg'],
      criteria: [{ id: 'check', check: 'human' as const, description: '线条清晰' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  });
  await publishAgentCollaboration(definitionId, root, new Set([agentId]));
  b = await run('attempt:B');
  a = await run('attempt:A', 'default', b.sessionId);
  foreign = await run('attempt:foreign', 'other');
  const alias = getProjectDataDir('legacy');
  await mkdir(alias);
  await writeFile(path.join(alias, 'project.json'), JSON.stringify({
    id: 'legacy', type: 'agent-collaboration', name: '旧入口',
    metadata: { collaborationDefinitionId: definitionId, collaborationRunId: a.query.runId },
  }));
});

afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function bytes(): Promise<Record<string, string>> {
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  const snapshot: Record<string, string> = {};
  for (const entry of files) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile()) { snapshot[file] = await readFile(file, 'base64'); }
  }
  return snapshot;
}

function get(params: Record<string, string> | URLSearchParams, headers: HeadersInit = { origin }): Promise<Response> {
  return GET(new NextRequest(`${endpoint}?${new URLSearchParams(params)}`, { headers }));
}

async function unavailable(response: Response, status: number): Promise<void> {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ status: 'unavailable' });
}

describe('ACB.6-C5 · GET /api/collaboration/task-board/worker-session', () => {
  it('reads only public events, validates tool provenance and resumes from an encoded cursor without writes', async () => {
    expect(dynamic).toBe('force-dynamic');
    const before = await bytes();
    const response = await get({ ...a.query, after: '0' }, {
      host: '127.0.0.1:3125', 'sec-fetch-site': 'same-origin', referer: 'http://127.0.0.1:3125/desktop',
      'x-forwarded-for': '::ffff:127.0.0.1', 'x-forwarded-host': '127.0.0.1:3125', 'x-forwarded-proto': 'http',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const result: runtime.StandaloneWorkerSessionResult = await response.json();
    if (result.status !== 'available') { throw new Error('缺少可读取的会话'); }
    expect(result).toMatchObject({
      status: 'available', scope: a.query, nextCursor: 3, truncated: false,
      executionSession: { sessionId: a.sessionId, agentId, attemptId: a.query.attemptId },
      events: [
        { sequence: 1, type: 'message', content: '公开 attempt:A' },
        { sequence: 2, type: 'tool', presentation: tool(a.sessionId, 2).presentation },
        { sequence: 3, type: 'tool', state: 'completed' },
      ],
    });
    expect(result.events[2]).not.toHaveProperty('presentation');
    expect(JSON.stringify(result)).not.toContain(b.sessionId);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(await (await get({ ...a.query, after: '1' })).json()).toEqual({ ...result, events: result.events.slice(1) });
    expect(await (await get({ ...a.query, after: String(result.nextCursor) })).json()).toEqual({ ...result, events: [] });
    expect(await (await get(a.query)).json()).toEqual(result);
    expect(await bytes()).toEqual(before);
  });

  it('rejects mixed runs, tasks, attempts, sub-items and non-default session owners identically', async () => {
    const before = await bytes();
    const changes: Record<string, string>[] = [
      { runId: b.query.runId }, { workItemId: b.query.workItemId }, { workItemId: a.otherWorkItem },
      { attemptId: b.query.attemptId }, { itemId: 'foreign' }, { definitionId: 'missing' }, foreign.query,
    ];
    for (const change of changes) { await unavailable(await get({ ...a.query, ...change }), 404); }
    expect(await (await get(b.query)).json()).toMatchObject({ status: 'available', scope: b.query });
    expect(await bytes()).toEqual(before);
  });

  it('denies a swapped session on disk without repairing it or changing any approval', async () => {
    const swapped = await run('swapped');
    const dir = path.join(getProjectDataDir(agentId), 'sessions');
    const other = await readFile(path.join(dir, `${b.sessionId}.json`));
    await writeFile(path.join(dir, `${swapped.sessionId}.json`), other);
    const before = await bytes();
    await unavailable(await get(swapped.query), 404);
    expect(await bytes()).toEqual(before);
  });

  it('rejects duplicate and extra fields, invalid identifiers and non-canonical cursors before lookup', async () => {
    const read = vi.spyOn(runtime, 'readStandaloneWorkerSession');
    for (const key of [...Object.keys(a.query), 'itemId', 'after']) {
      const params = new URLSearchParams({ ...a.query, itemId: 'part', after: '1' });
      params.append(key, params.get(key)!);
      await unavailable(await get(params), 400);
    }
    for (const key of ['userId', 'agentId', 'sessionId', 'path', 'toolResult', 'presentation', '__proto__']) {
      await unavailable(await get({ ...a.query, [key]: b.sessionId }), 400);
    }
    for (const after of ['', '-1', '-0', '01', '+1', ' 1', '0.5', '1e1', '0x10', '9007199254740992']) {
      await unavailable(await get({ ...a.query, after }), 400);
    }
    await unavailable(await get({ ...a.query, workItemId: '../file' }), 400);
    await unavailable(await get({ ...a.query, attemptId: '' }), 400);
    await unavailable(await get({ definitionId }), 400);
    expect(read).not.toHaveBeenCalled();
  });

  it('requires a local same-origin browser request and refuses externally asserted identities', async () => {
    const read = vi.spyOn(runtime, 'readStandaloneWorkerSession');
    const denied: HeadersInit[] = [
      {}, { origin: 'null' }, { origin: 'https://example.org' }, { origin: 'http://localhost:3126' },
      { origin, 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
      { origin, host: 'example.org' }, { origin, referer: 'https://example.org/page' },
      { origin, 'x-forwarded-for': '203.0.113.5' }, { origin, 'x-forwarded-host': 'example.org' },
      { origin, 'x-forwarded-port': '1234' }, { origin, 'x-forwarded-proto': 'https' }, { origin, 'x-real-ip': '203.0.113.5' },
      { origin, forwarded: 'for=203.0.113.5' }, { origin, 'x-forwarded-for': '203.0.113.5, 127.0.0.1' },
      { origin, 'x-user-id': 'other' }, { origin, 'x-originos-user-id': 'default' }, { origin, 'x-originos-actor-id': 'other' },
    ];
    for (const headers of denied) { await unavailable(await get(a.query, headers), 403); }
    await unavailable(await GET(new NextRequest(`${endpoint}?${new URLSearchParams(a.query)}`, {
      ip: '203.0.113.5', headers: { origin, 'x-forwarded-for': '127.0.0.1' },
    })), 403);
    await unavailable(await GET(new Request(`https://example.org/?${new URLSearchParams(a.query)}`, {
      headers: { origin: 'https://example.org' },
    })), 403);
    expect(read).not.toHaveBeenCalled();
  });

  it('does not grant a run from a locator alone when the host binding is damaged', async () => {
    const read = vi.spyOn(runtime, 'readStandaloneWorkerSession');
    const { query } = await run('damaged');
    const binding = path.join(getAgentCollaborationRunDirectory(definitionId, query.runId), 'binding.json');
    await writeFile(binding, 'PRIVATE_INVALID_BINDING');
    const before = await bytes();
    await unavailable(await get(query), 404);
    expect(read).not.toHaveBeenCalled();
    expect(await bytes()).toEqual(before);
  });

  it('preserves existing board fields but hides the summary on both untrusted detail paths', async () => {
    const before = await bytes();
    for (const params of [new URLSearchParams({ definitionId, runId: a.query.runId }), new URLSearchParams({ projectId: 'legacy' })]) {
      const url = `${boardUrl}?${params}`;
      const trusted = await board(new Request(url, { headers: { origin } }));
      const untrusted = await board(new Request(url, { headers: { origin: 'https://example.org' } }));
      expect([trusted.status, untrusted.status]).toEqual([200, 200]);
      expect(trusted.headers.get('cache-control')).toContain('no-store');
      const { projects, standaloneRuns = [] }: runtime.SupervisorTaskBoardProjection = await trusted.json();
      const task = (standaloneRuns[0] ?? projects[0]!).tasks[0]!;
      expect(task).toMatchObject({ sessionId: a.query.runId, executionSession: { sessionId: a.sessionId } });
      delete task.executionSession;
      const legacy = await untrusted.json();
      expect(legacy).toMatchObject({ projects, standaloneRuns });
      expect(JSON.stringify(legacy)).not.toMatch(/executionSession|acb-[a-f0-9]{32}/);
    }
    expect(await bytes()).toEqual(before);
  });
});
