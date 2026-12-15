// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';


import {
  publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


import { GET as list } from '../route';
import { GET, PATCH, POST } from '../runs/route';

import type { StandaloneRunExecutionPorts, StandaloneRunLedger } from '@originos/core/modules/collaboration-runtime/facade';

const execute = vi.hoisted(() => vi.fn());
vi.mock('@originos/core/modules/collaboration-runtime/facade', async (original) => {
  const core = await original<typeof import('@originos/core/modules/collaboration-runtime/facade')>();
  const ports: StandaloneRunExecutionPorts = {
    resolveIdentity: async (item) => ({ entryType: 'agent', entryId: item.assignedAgentId, agentBaseDir: root }),
    worker: { execute },
  };
  return {
    ...core,
    advanceStandaloneBoardRun: (...[store, target]: Parameters<typeof core.advanceStandaloneBoardRun>): Promise<StandaloneRunLedger> =>
      core.advanceStandaloneBoardRun(store, target, root, ports),
    executeStandaloneWorkItem: (...[store, target]: Parameters<typeof core.executeStandaloneWorkItem>): Promise<StandaloneRunLedger> =>
      core.executeStandaloneWorkItem(store, target, root, ports),
  };
});

const url = 'http://localhost/api/agent-collaborations';
const version = { definitionId: 'writing', version: 1 };
const launch = { action: 'launch', ...version, requestId: randomUUID(), message: '写一句冬日清晨\n带上窗上的雾气' };
const post = (body: unknown): Promise<Response> => POST(new Request(`${url}/runs`, { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: unknown): Promise<Response> => PATCH(new Request(`${url}/runs`, { method: 'PATCH', body: JSON.stringify(body) }));
const get = (params: string): Promise<Response> => GET(new Request(`${url}/runs?${params}`));
const lookup = (): Promise<Response> => get(`requestId=${launch.requestId}`);
const launchable = (): Promise<Response> => list(new Request(`${url}?view=launchable`));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-board-api-'));
  vi.stubEnv('DATA_ROOT', root);
  await mkdir(path.join(root, 'agents', 'writer'), { recursive: true });
  await writeFile(path.join(root, 'agents', 'writer', 'Agent.md'), '---\nagentType: assistant\n---\n');
  const draft = await saveAgentCollaboration({
    id: 'writing', name: '写作', status: 'draft', goal: '写一句话', finalDeliverable: '正文',
    deliveries: [{
      id: 'outline', title: '列提纲', agentId: 'writer', artifactName: '提纲', dependsOn: [], externalInputs: ['主题'],
      criteria: [{ id: 'scope', check: 'human', description: '结构清晰' }], requiresHitl: true,
      approverName: '用户', notificationConnectorIds: [],
    }, {
      id: 'draft', title: '写正文', agentId: 'writer', artifactName: '正文', dependsOn: ['outline'],
      criteria: [{ id: 'criterion', check: 'human', description: '意境清晰' }], requiresHitl: true,
      approverName: '用户', notificationConnectorIds: [],
    }],
  });
  await publishAgentCollaboration('writing');
  await reviseAgentCollaboration('writing');
  await saveAgentCollaboration({ ...draft, id: 'draft-only' });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('standalone board HTTP contract', () => {
  it('offers the published snapshot under a draft and rejects unavailable targets before accepting', async () => {
    expect(await (await launchable()).json()).toEqual({ data: [
      { id: 'writing', name: '写作', version: 1, publishedAt: expect.any(String), deliveryCount: 2 },
    ] });
    expect((await post({ ...launch, version: 2 })).status).toBe(400);
    await rm(path.join(root, 'agents'), { recursive: true });
    expect(await (await launchable()).json()).toEqual({ data: [] });
    expect((await post(launch)).status).toBe(400);
    expect((await lookup()).status).toBe(404);
    await writeFile(path.join(root, 'agents'), 'unreadable directory');
    expect((await launchable()).status).toBe(500);
  });

  it('does not fall through to legacy prepare, and counts Unicode code points', async () => {
    for (const invalid of [
      { ...version, requestId: launch.requestId }, { ...version, message: 'draft' },
      { ...launch, action: undefined }, { ...launch, action: 'unknown' }, { ...launch, requestId: 'bad' },
      { ...launch, message: ' \n' }, { ...launch, message: '🌨'.repeat(4001) }, { ...launch, projectId: 'p' },
    ]) {expect((await post(invalid)).status).toBe(400);}
    expect(await (await get('definitionId=writing')).json()).toEqual({ data: [] });
    expect((await post({ ...launch, message: ` ${'🌨'.repeat(4000)} ` })).status).toBe(201);
    const legacy = await post(version);
    expect(legacy.status).toBe(201);
    const { data } = await legacy.json();
    expect((await get(`definitionId=writing&runId=${data.runId}`)).status).toBe(200);
  });

  it('returns the same receipt for concurrent sends and rejects edits on replay', async () => {
    expect((await lookup()).status).toBe(404);
    const responses = await Promise.all([post(launch), post({ ...launch, message: ` ${launch.message} ` })]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 201]);
    const receipt = await responses[0].json();
    expect(receipt.data.status).toBe('prepared');
    expect(await responses[1].json()).toEqual(receipt);
    expect(await (await lookup()).json()).toEqual(receipt);
    expect((await post({ ...launch, version: 2 })).status).toBe(409);
    expect((await post({ ...launch, message: '不同要求' })).status).toBe(409);
    expect((await post({ ...launch, requestId: randomUUID() })).status).toBe(201);
    await writeFile(path.join(root, 'agent-collaborations', '.board-requests', `${launch.requestId}.json`), '{}');
    expect((await lookup()).status).toBe(500);
    expect((await post(launch)).status).toBe(500);
  });

  it('advances only pending items, preserves failures, and rejects stale reviews after retry', async () => {
    execute.mockReset().mockRejectedValueOnce(new Error('服务不可用'))
      .mockResolvedValue({ sessionId: randomUUID(), evidenceText: '提纲或正文' });
    const { data: initial }: { data: StandaloneRunLedger } = await (await post(launch)).json();
    const target = { definitionId: 'writing', runId: initial.runId };
    const item = { ...target, workItemId: initial.workItems[0]!.id };
    const advance = (): Promise<Response> => patch({ action: 'advance', ...target });
    expect(execute).not.toHaveBeenCalled();
    expect(await (await advance()).json()).toMatchObject({ data: { workItems: [{ status: 'revision' }, { status: 'pending' }] } });
    await advance();
    await lookup();
    expect(execute).toHaveBeenCalledTimes(1);
    const retry = await patch({ ...item, action: 'execute', operationId: randomUUID() });
    expect(retry.status).toBe(200);
    const { data: ledger }: { data: StandaloneRunLedger } = await retry.json();
    expect(ledger.workItems[0]!.status).toBe('waiting_hitl');
    const evidence = await get(new URLSearchParams({ ...target, evidenceFor: item.workItemId }).toString());
    expect(await evidence.json()).toEqual({ data: '提纲或正文' });
    const review = {
      ...item, action: 'decide', decision: 'approve', operationId: randomUUID(),
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: ledger.workItems[0]!.revision,
    };
    expect((await patch({ ...review, expectedRunRevision: initial.revision })).status).toBe(409);
    expect((await patch(review)).status).toBe(200);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(await (await advance()).json()).toMatchObject({ data: { workItems: [{ status: 'completed' }, { status: 'waiting_hitl' }] } });
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('rejects ambiguous scope and malformed commands before calling the runtime', async () => {
    const target = { definitionId: 'writing', runId: 'run-1' };
    for (const query of [
      'requestId=invalid', `requestId=${launch.requestId}&definitionId=writing`, 'definitionId=writing&evidenceFor=x',
      'definitionId=writing&definitionId=other', 'definitionId=../path', 'projectId=a&runId=b',
    ]) {expect((await get(query)).status).toBe(400);}
    for (const body of [
      { ...target, action: 'unknown' }, { ...target, action: 'advance', projectId: 'p' },
      { ...target, action: 'advance', runId: '' }, { ...target, action: 'execute' },
      { ...target, action: 'decide', decision: 'approve', operationId: 'o', workItemId: 'run-1:draft' },
    ]) {expect((await patch(body)).status).toBe(400);}
  });
});
