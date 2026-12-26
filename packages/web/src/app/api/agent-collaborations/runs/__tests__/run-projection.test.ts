// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { AgentSessionService } from '@originos/core/lib/features/agent';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as board } from '../../../collaboration/task-board/route';
import { GET as history } from '../../../collaboration/task-board/worker-session/route';
import { runResponse } from '../response';
import { GET, PATCH, POST } from '../route';

import type { StandaloneRunExecutionPorts, StandaloneRunLedger } from '@originos/core/modules/collaboration-runtime/facade';

// Exercise both real executors and the real ledger. Only the model and its identity port are replaced.
type WorkerRequest = Parameters<StandaloneRunExecutionPorts['worker']['execute']>[0];
const execute = vi.hoisted(() => vi.fn());
vi.mock('@originos/core/modules/collaboration-runtime/facade', async (original) => {
  const core = await original<typeof import('@originos/core/modules/collaboration-runtime/facade')>();
  const ports: StandaloneRunExecutionPorts = {
    resolveIdentity: async item => ({ entryType: 'agent', entryId: item.assignedAgentId, agentBaseDir: root }),
    worker: { execute },
  };
  return {
    ...core,
    advanceStandaloneBoardRun: (store, input): Promise<StandaloneRunLedger> =>
      core.advanceStandaloneBoardRun(store, input, root, ports),
    executeStandaloneWorkItem: (store, input): Promise<StandaloneRunLedger> =>
      core.executeStandaloneWorkItem(store, input, root, ports),
  } satisfies typeof core;
});

const origin = 'http://localhost';
const url = `${origin}/api/agent-collaborations/runs`;
const definitionId = 'drawings';
const agentId = 'artist';
const version = { definitionId, version: 1 };
const requestId = randomUUID();
const launch = { ...version, action: 'launch', requestId, message: 'PRIVATE_REQUEST' };
const evidenceText = '图纸交付证据';
const sessions = new AgentSessionService();
let root: string;
let target: { definitionId: string; runId: string };
let workItemId: string;
let ledgerPath: string;

const get = (params: Record<string, string>): Promise<Response> => GET(new Request(`${url}?${new URLSearchParams(params)}`));
const post = (body: object): Promise<Response> => POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: object): Promise<Response> => PATCH(new Request(url, {
  method: 'PATCH', body: JSON.stringify({ ...target, ...body }),
}));
const stored = async (): Promise<StandaloneRunLedger> => JSON.parse(await readFile(ledgerPath, 'utf8'));

async function snapshot(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile()) { files[file] = await readFile(file, 'base64'); }
  }
  return files;
}

async function publicRun(response: Response, status = 200): Promise<Pick<StandaloneRunLedger, 'runId' | 'revision' | 'workItems'>> {
  expect(response.status).toBe(status);
  const text = await response.text();
  expect(text).not.toMatch(/workerAttempt|sessionId|confirmedAt|confirm-|acb-[a-f0-9]{32}|PRIVATE/i);
  const { data } = JSON.parse(text);
  expect(data).toMatchObject({ scope: { kind: 'agent-collaboration', definitionId }, definitionVersion: 1, operations: [] });
  return data;
}

async function expectReads(attemptId: string, sessionId: string, available: boolean): Promise<void> {
  const before = await snapshot();
  const run = await publicRun(await get(target));
  const local = new Request(`${url}?${new URLSearchParams(target)}`, { headers: { origin } });
  expect(await publicRun(await GET(local))).toEqual(run);
  expect((await get({ ...target, sessionId })).status).toBe(400);
  expect(await (await get({ definitionId })).json()).toEqual({ data: [run] });
  expect(await (await get({ requestId })).json()).toEqual({ data: run });
  expect(await publicRun(await post(launch))).toEqual(run);
  const params = new URLSearchParams({ ...target, workItemId, attemptId });
  const endpoint = `${origin}/api/collaboration/task-board/worker-session?${params}`;
  expect((await history(new Request(endpoint))).status).toBe(403);
  const trusted = await history(new Request(endpoint, { headers: { origin } }));
  expect(trusted.status).toBe(available ? 200 : 404);
  expect(await trusted.json()).toMatchObject(available
    ? { status: 'available', executionSession: { sessionId }, events: [{ content: '正在制图' }] }
    : { status: 'unavailable' });
  expect(await snapshot()).toEqual(before);
}

async function createHistory(request: WorkerRequest, legacy = false): Promise<string> {
  const sessionId = request.item.workerAttempts!.at(-1)!.expectedSessionId;
  await sessions.createSession({
    sessionId, agentType: 'assistant', projectId: agentId, projectName: agentId, systemPrompt: 'PRIVATE_SYSTEM',
    projectContext: { entryId: agentId, entryType: 'agent', userId: 'default' },
  });
  const message = { role: 'assistant' as const, content: '正在制图' };
  if (legacy) {
    await sessions.addMessage(sessionId, message, agentId);
  } else {
    const recorder = await sessions.beginWorkerHistory({ sessionId, agentId, agentType: 'assistant', userId: 'default' });
    await recorder.flush([message]);
  }
  return sessionId;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-run-projection-'));
  vi.stubEnv('DATA_ROOT', root);
  execute.mockReset();
  const agent = path.join(root, 'agents', agentId);
  await mkdir(agent, { recursive: true });
  await writeFile(path.join(agent, 'Agent.md'), '---\nagentType: assistant\n---\n');
  await saveAgentCollaboration({
    id: definitionId, name: '制图', status: 'draft', goal: '完成图纸', finalDeliverable: '设计稿',
    deliveries: ['front', 'report'].map(id => ({
      id, title: id, artifactName: id, agentId, dependsOn: id === 'front' ? [] : ['front'], externalInputs: ['草图'],
      criteria: [{ id: 'size', check: 'human' as const, description: '尺寸正确' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  });
  await publishAgentCollaboration(definitionId);
  const run = await publicRun(await post(launch), 201);
  target = { definitionId, runId: run.runId };
  workItemId = run.workItems[0]!.id;
  ledgerPath = path.join(getAgentCollaborationRunDirectory(definitionId, run.runId), 'ledger.json');
  expect(run).toEqual(await stored());
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('ACB.6 · legacy run responses', () => {
  it('keeps preparation and static settings compatible without forwarding new nested state', async () => {
    const prepared = await publicRun(await post(version), 201);
    expect(prepared).toMatchObject({ status: 'prepared', revision: 0, workItems: [{ status: 'pending' }, { status: 'pending' }] });
    expect(prepared.runId).not.toBe(target.runId);
    const ledger = await stored();
    const owner = 'PRIVATE_OWNER';
    const extended = {
      ...ledger, owner, scope: { ...ledger.scope, owner }, manifest: { sourceKey: 'PRIVATE_SOURCE' },
      workItems: ledger.workItems.map((item, index) => ({
        ...item, owner, children: [{ sessionId: 'PRIVATE_SESSION' }], manifest: { inputRef: 'PRIVATE_INPUT' },
        execution: index === 0 ? { mode: 'forEach' as const, maxConcurrency: 4, owner } : { mode: 'once' as const, owner },
        criteria: [{ ...item.criteria[0]!, owner }],
      })),
    };
    expect(await publicRun(runResponse(extended))).toEqual({
      ...ledger, workItems: [
        { ...ledger.workItems[0], execution: { mode: 'forEach', maxConcurrency: 4 } },
        { ...ledger.workItems[1], execution: { mode: 'once' } },
      ],
    });
  });

  it('keeps the active lease usable before and after confirmation and preserves evidence and approval', async () => {
    const operationId = 'active-claim';
    execute.mockImplementationOnce(async (request: WorkerRequest) => {
      const sessionId = await createHistory(request);
      for (const confirmed of [false, true]) {
        if (confirmed) { await request.onSessionStarted!(sessionId); }
        const ledger = await stored();
        expect(ledger.workItems[0]!.workerAttempts![0]!.expectedSessionId).toBe(sessionId);
        expect(ledger.operations.some(op => op.operationId === `confirm-${sessionId}`)).toBe(confirmed);
        expect(await publicRun(await patch({ action: 'advance' }))).toMatchObject({
          revision: ledger.revision, workItems: [{
            status: 'running', claimOperationId: operationId, leaseExpiresAt: request.item.leaseExpiresAt,
          }, { status: 'pending' }],
        });
        await expectReads(operationId, sessionId, confirmed);
      }
      return { sessionId, evidenceText };
    });
    const command = { action: 'execute', workItemId, operationId };
    const waiting = await publicRun(await patch(command));
    const receipt = (await stored()).workItems[0]!.workerReceipt!;
    expect(waiting.workItems[0]).toMatchObject({
      status: 'waiting_hitl', approverName: '用户', machineReceipt: { status: 'pending_hitl' },
      workerReceipt: { evidenceHash: receipt.evidenceHash, evidenceRef: receipt.evidenceRef },
    });
    const beforeReview = await snapshot();
    expect(await publicRun(await patch(command))).toEqual(waiting);
    expect(await (await get({ ...target, evidenceFor: workItemId })).json()).toEqual({ data: evidenceText });
    const decide = {
      action: 'decide', workItemId, operationId: 'review', decision: 'approve', note: '已核对',
      expectedRunRevision: waiting.revision, expectedWorkItemRevision: waiting.workItems[0]!.revision,
    };
    expect((await patch({ ...decide, expectedRunRevision: 0 })).status).toBe(409);
    expect(await snapshot()).toEqual(beforeReview);
    const approved = await publicRun(await patch(decide));
    expect(approved).toMatchObject({ status: 'running', workItems: [{
      status: 'completed', approvalReceipt: { decision: 'approve', note: '已核对', approverName: '用户' },
    }, { status: 'pending', dependsOn: [workItemId] }] });
    const afterReview = await snapshot();
    expect(await publicRun(await patch(decide))).toEqual(approved);
    expect(await snapshot()).toEqual(afterReview);
    const ledger = await stored();
    const item = ledger.workItems[0]!;
    const owner = 'PRIVATE_OWNER';
    const extended = {
      ...ledger, workItems: [{
        ...item, workerReceipt: { ...item.workerReceipt!, owner },
        machineReceipt: { ...item.machineReceipt!, owner }, approvalReceipt: { ...item.approvalReceipt!, owner },
      }, ledger.workItems[1]!],
    };
    expect(await publicRun(runResponse(extended))).toEqual(approved);
    await expectReads(operationId, receipt.sessionId!, true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('hides session references in immediate execution errors and subsequent board reads', async () => {
    execute.mockImplementationOnce(async (request: WorkerRequest) => {
      const sessionId = await createHistory(request);
      await request.onSessionStarted!(sessionId);
      throw new Error(`执行中断 confirm-${sessionId}`);
    });
    const failed = await patch({ action: 'execute', workItemId, operationId: 'direct' });
    expect(failed.status).toBe(409);
    const ledger = await stored();
    const sessionId = ledger.workItems[0]!.workerAttempts![0]!.expectedSessionId;
    expect(ledger.workItems[0]!.failureReason).toBe(`执行中断 confirm-${sessionId}`);
    const before = await snapshot();
    const detail = await board(new Request(`${origin}/api/collaboration/task-board?${new URLSearchParams(target)}`));
    expect(detail.status).toBe(200);
    const detailText = await detail.text();
    expect.soft(detailText).not.toContain(sessionId);
    expect.soft(detailText).toContain('执行中断 [已隐藏]');
    expect(await failed.json()).toEqual({ error: '执行中断 [已隐藏]' });
    expect(await snapshot()).toEqual(before);
  });

  it('keeps failed attempts readable only through the authorized history query after retry', async () => {
    execute.mockImplementationOnce(async (request: WorkerRequest) => {
      const sessionId = await createHistory(request);
      await request.onSessionStarted!(sessionId);
      throw new Error(`执行中断 ${sessionId}`);
    }).mockImplementationOnce(async (request: WorkerRequest) => {
      const sessionId = await createHistory(request);
      await request.onSessionStarted!(sessionId);
      return { sessionId, evidenceText };
    });
    const failed = await publicRun(await patch({ action: 'advance' }));
    expect(failed.workItems[0]).toMatchObject({ status: 'revision', failureReason: '执行中断 [已隐藏]' });
    const retried = await publicRun(await patch({ action: 'execute', operationId: 'retry', workItemId }));
    const attempts = (await stored()).workItems[0]!.workerAttempts!;
    expect(attempts).toHaveLength(2);
    expect(JSON.stringify(retried)).not.toContain(attempts[0]!.attemptId);
    for (const attempt of attempts) { await expectReads(attempt.attemptId, attempt.expectedSessionId, true); }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('hides receipt-only session IDs and does not backfill or revive old histories', async () => {
    execute.mockImplementationOnce(async (request: WorkerRequest) => ({
      sessionId: await createHistory(request, true), evidenceText,
    }));
    const initial = await publicRun(await patch({ action: 'advance' }));
    const ledger = await stored();
    const { claimOperationId, workerReceipt } = ledger.workItems[0]!;
    const sessionId = workerReceipt!.sessionId!;
    await expectReads(claimOperationId!, sessionId, false);
    const legacy = {
      ...ledger, workItems: ledger.workItems.map(({ workerAttempts: _attempts, ...item }) => item),
      operations: ledger.operations.map(({ workerAttemptId: _id, ...op }) => op),
    };
    await writeFile(ledgerPath, JSON.stringify(legacy));
    expect(await publicRun(await get(target))).toEqual(initial);
    await expectReads(claimOperationId!, sessionId, true);
    await sessions.deleteSession(sessionId, agentId);
    await expectReads(claimOperationId!, sessionId, false);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
