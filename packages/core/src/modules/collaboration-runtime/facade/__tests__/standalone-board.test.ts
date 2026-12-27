import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BoardRequestConflictError, getAgentCollaborationRunDirectory, listLaunchableAgentCollaborations,
  prepareAgentCollaborationRun, publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration,
  boardAttachmentFileName, stageBoardAttachment, type BoardLaunchRequest,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import { buildStandaloneWorkerPrompt, standaloneWorkerSessionId, type StandaloneWorkerRequest } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, findStandaloneBoardRun, launchStandaloneBoardRun } from '../standalone-board';
import { executeStandaloneWorkItem, type StandaloneRunExecutionPorts } from '../standalone-run-executor';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { readSupervisorTaskBoard } from '../task-board-projection';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const agents = [{ id: 'writer', agentType: 'assistant' }, { id: 'editor', agentType: 'role-agent' }] as const;
const definitionId = 'writing';
const message = '写一句冬日清晨，带上窗上的雾气';

async function fixture(parallel = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'acb-board-'));
  roots.push(root);
  const outline = {
    id: 'outline', title: '列提纲', agentId: 'writer', artifactName: '提纲', externalInputs: ['主题'],
    dependsOn: [], criteria: [{ id: 'criterion', check: 'human' as const, description: '意境清晰' }],
    requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
  };
  const draft = await saveAgentCollaboration({
    id: definitionId, name: '一句话写作', goal: '用一句话描写自然', finalDeliverable: '短文', status: 'draft',
    deliveries: [outline, ...(parallel ? [{ ...outline, id: 'photo', artifactName: '图片', title: '配图' }] : []),
      { ...outline, id: 'draft', title: '写正文', artifactName: '短文', agentId: 'editor', dependsOn: ['outline'] }],
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(agents.map(({ id }) => id)));
  const restart = () => new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
  const store = restart();
  const request = { requestId: randomUUID(), definitionId, version: 1, message };
  const launch = (input: BoardLaunchRequest = request) => launchStandaloneBoardRun(store, input, root, agents);
  const calls: StandaloneWorkerRequest[] = [];
  const ports: StandaloneRunExecutionPorts = {
    resolveIdentity: async (item) => ({ entryType: item.agentType === 'assistant' ? 'agent' : 'role-agent',
      entryId: item.assignedAgentId, agentBaseDir: root }),
    worker: { execute: async (input) => {
      calls.push(input);
      return { sessionId: randomUUID(), evidenceText: `证据：${input.artifactName}` };
    } },
  };
  const advance = (runId: string) => advanceStandaloneBoardRun(store, { definitionId, runId }, root, ports);
  const decide = (ledger: StandaloneRunLedger, index: number, decision: 'revise' | 'approve' | 'reject' = 'approve') => {
    const item = ledger.workItems[index]!;
    return store.decideStandaloneDelivery({ definitionId, runId: ledger.runId, workItemId: item.id,
      operationId: `${decision}-${ledger.revision}`, payloadHash: decision, approverName: '用户', decision,
      expectedRunRevision: ledger.revision, expectedWorkItemRevision: item.revision, note: '保留雾气' });
  };
  return { root, store, restart, draft, request, launch, calls, ports, advance, decide };
}

describe('board launch and recovery', () => {
  it('F4 grants one verified attachment set only to live, confirmed root attempts, including after restart', async () => {
    const { root, request, launch, restart, ports, decide, advance, calls } = await fixture();
    const receipt = await stageBoardAttachment({ definitionId, version: 1, name: '资料.txt', bytes: Buffer.from('原文') }, root);
    const input = { ...request, attachments: [receipt] };
    const launches = await Promise.all([launch(input), launch(input)]);
    expect(launches.map(result => result.replayed).sort()).toEqual([false, true]);
    const { runId } = launches[0]!.ledger;
    expect(JSON.stringify(launches)).not.toContain(receipt.id);
    await rm(path.join(root, 'agent-collaborations', '.board-uploads'), { recursive: true });
    const restartStore = restart();
    const seen: string[] = [];
    const first = await advanceStandaloneBoardRun(restartStore, { definitionId, runId }, root, {
      ...ports, worker: { async execute(worker) {
        calls.push(worker);
        const sessionId = standaloneWorkerSessionId(worker);
        const reader = worker.boardInputs!;
        await expect(reader.read(receipt.id)).rejects.toThrow(TypeError);
        await worker.onSessionStarted!(sessionId);
        await expect(reader.read(randomUUID())).rejects.toThrow(TypeError);
        seen.push((await reader.read(receipt.id)).toString());
        return { sessionId, evidenceText: '已整理' };
      } },
    });
    expect(seen).toEqual(['原文']);
    const prompt = buildStandaloneWorkerPrompt(calls[0]!);
    expect(prompt).toContain('read_board_attachment');
    expect(prompt).toContain('资料.txt');
    expect(prompt).not.toContain(receipt.id);
    await expect(calls[0]!.boardInputs!.read(receipt.id)).rejects.toThrow(TypeError);
    await decide(first, 0);
    await advance(runId);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.boardInputs).toBeUndefined();
    expect(calls[1]!.boardRequest).toEqual({ requestId: request.requestId, message });
    expect(JSON.stringify(calls[1])).not.toContain(receipt.id);
    expect(buildStandaloneWorkerPrompt(calls[1]!)).not.toContain('资料.txt');
  });

  it('F4 never dispatches a partial set after a run input changes', async () => {
    const { root, request, launch, calls, advance } = await fixture();
    const attachments = await Promise.all(['甲', '乙'].map(content =>
      stageBoardAttachment({ definitionId, version: 1, name: '资料.txt', bytes: Buffer.from(content) }, root)));
    const { ledger: { runId } } = await launch({ ...request, attachments });
    const folder = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'inputs');
    await writeFile(path.join(folder, boardAttachmentFileName(attachments[1]!)), '丙');
    expect((await advance(runId)).workItems[0]?.status).toBe('revision');
    expect(calls).toHaveLength(0);
  });

  it('uses the published snapshot below a draft and rejects unavailable or invalid targets before reservation', async () => {
    const { root, draft, store, request, launch } = await fixture();
    await reviseAgentCollaboration(definitionId, root);
    await saveAgentCollaboration({ ...draft, id: 'draft-only' }, root);
    expect(await listLaunchableAgentCollaborations(root, agents)).toEqual([
      { id: definitionId, name: draft.name, deliveryCount: 2, version: 1, publishedAt: expect.any(String) },
    ]);
    expect(await listLaunchableAgentCollaborations(root, [])).toEqual([]);
    await expect(launchStandaloneBoardRun(store, request, root, [])).rejects.toThrow();
    await expect(launch({ ...request, version: 2 })).rejects.toThrow('已发布');
    for (const invalid of [' \n', '🌨'.repeat(4001)]) await expect(launch({ ...request, message: invalid })).rejects.toThrow('4000');
    await expect(readdir(path.join(root, 'agent-collaborations', '.board-requests'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await launch({ ...request, message: '🌨'.repeat(4000) })).ledger.status).toBe('prepared');
  });

  it('serializes concurrent launches and resumes after either interrupted write without duplicating intent', async () => {
    const { root, request, launch, restart } = await fixture();
    const results = await Promise.all([launch(), launchStandaloneBoardRun(restart(), request, root, agents)]);
    expect(results.map(({ replayed }) => replayed).sort()).toEqual([false, true]);
    const { runId } = results[0]!.ledger;
    expect(results[1]!.ledger.runId).toBe(runId);
    const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
    const index = path.join(root, 'agent-collaborations', '.board-requests', `${request.requestId}.json`);
    expect(await readFile(index, 'utf8')).not.toContain(message);
    expect(JSON.stringify(results)).not.toContain(message);
    for (const bindingMissing of [false, true]) {
      await rm(path.join(directory, 'ledger.json'));
      if (bindingMissing) await rm(path.join(directory, 'binding.json'));
      expect(await findStandaloneBoardRun(restart(), request.requestId, root)).toBeNull();
      expect(await launchStandaloneBoardRun(restart(), request, root, agents)).toMatchObject({ replayed: true, ledger: { runId } });
    }
    for (const change of [{ definitionId: 'another' }, { message: '别的要求' }, { version: 2 }]) {
      await expect(launch({ ...request, ...change })).rejects.toBeInstanceOf(BoardRequestConflictError);
    }
    expect((await launch({ ...request, requestId: randomUUID() })).ledger.runId).not.toBe(runId);
    const binding = path.join(directory, 'binding.json');
    const original = await readFile(binding, 'utf8');
    for (const text of [message, '用一句话描写自然']) {
      await writeFile(binding, original.replace(text, '另外的内容'));
      await expect(findStandaloneBoardRun(restart(), request.requestId, root)).rejects.toThrow('不一致');
    }
  });

  it('passes the same input and verified upstream text through two gates, including replay and revisions', async () => {
    const { root, launch, store, calls, ports, advance, decide } = await fixture();
    const version = path.join(root, 'agent-collaborations', definitionId, 'versions', 'v1.json');
    const original = await readFile(version, 'utf8');
    const { ledger: { runId } } = await launch();
    let [ledger] = await Promise.all([advance(runId), advance(runId)]);
    expect(calls).toHaveLength(1);
    expect(ledger.workItems.map(({ status }) => status)).toEqual(['waiting_hitl', 'pending']);
    const stale = ledger;
    for (const decision of ['reject', 'revise'] as const) {
      await decide(ledger, 0, decision);
      ledger = await advance(runId);
      expect(ledger.workItems.map(({ status }) => status)).toEqual(['revision', 'pending']);
      ledger = await executeStandaloneWorkItem(store, { definitionId, runId, workItemId: ledger.workItems[0]!.id,
        operationId: `retry-${decision}` }, root, ports);
      expect(ledger.workItems[0]?.approvalReceipt).toBeUndefined();
      expect(buildStandaloneWorkerPrompt(calls.at(-1)!)).toContain('保留雾气');
    }
    await expect(decide(stale, 0)).rejects.toThrow('版本已变更');
    await decide(ledger, 0);
    await decide(ledger, 0);
    const second = await advance(runId);
    expect(second.workItems.map(({ status }) => status)).toEqual(['completed', 'waiting_hitl']);
    expect(calls.map(({ item }) => item.deliveryId)).toEqual(['outline', 'outline', 'outline', 'draft']);
    for (const input of calls) expect(buildStandaloneWorkerPrompt(input).split(message)).toHaveLength(2);
    expect(buildStandaloneWorkerPrompt(calls.at(-1)!)).toContain('证据：提纲');
    await decide(second, 1);
    expect((await advance(runId)).status).toBe('completed');
    expect(calls).toHaveLength(4);
    expect(await readFile(version, 'utf8')).toBe(original);
  });

  it('isolates blocked branches and requires explicit retry after identity and worker failures', async () => {
    const { root, launch, store, calls, ports, advance } = await fixture(true);
    const { ledger: { runId } } = await launch();
    const failed = await advanceStandaloneBoardRun(store, { definitionId, runId }, root, {
      ...ports, resolveIdentity: async (item) => {
        if (item.deliveryId === 'outline') throw new Error('身份失效');
        return ports.resolveIdentity(item);
      },
    });
    expect(failed.workItems.map(({ status }) => status)).toEqual(['revision', 'waiting_hitl', 'pending']);
    expect(failed.workItems[0]?.failureReason).toBe('身份失效');
    const retry = { definitionId, runId, workItemId: failed.workItems[0]!.id, operationId: 'retry' };
    await expect(executeStandaloneWorkItem(store, retry, root, { ...ports, worker: {
      execute: async () => { throw new Error('模型断开'); },
    } })).rejects.toThrow('模型断开');
    const delayed = await executeStandaloneWorkItem(store, { ...retry, operationId: 'late', pendingRevision: 0 }, root, ports);
    expect(delayed.workItems[0]?.failureReason).toBe('模型断开');
    expect((await advance(runId)).workItems[0]?.failureReason).toBe('模型断开');
    expect(calls).toHaveLength(1);
    const resumed = await executeStandaloneWorkItem(store, { ...retry, operationId: 'retry-again' }, root, ports);
    expect(resumed.workItems[0]?.failureReason).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it('does not execute or reclaim a leased work item on refresh or replay', async () => {
    const { root, request, launch, restart, store, calls, advance } = await fixture();
    const { ledger } = await launch();
    const { runId } = ledger;
    const claim = { definitionId, runId, workItemId: ledger.workItems[0]!.id, operationId: 'external',
      payloadHash: 'hash', expectedRunRevision: 0, expectedWorkItemRevision: 0, requireNewClaim: true };
    await store.claimStandaloneWorkItem(claim);
    await expect(restart().claimStandaloneWorkItem(claim)).rejects.toThrow('已被认领');
    expect(await findStandaloneBoardRun(restart(), request.requestId, root)).toMatchObject({ runId, revision: 1 });
    expect((await advance(runId)).revision).toBe(1);
    expect((await readSupervisorTaskBoard(root)).standaloneRuns?.[0]?.tasks[0]?.standalone?.leaseExpiresAt).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('loads evidence on demand, deduplicates converted projects and isolates broken or unrelated runs', async () => {
    const { root, request, launch, store, advance } = await fixture();
    const { ledger: { runId } } = await launch();
    await advance(runId);
    const legacy = await prepareAgentCollaborationRun(definitionId, 1, root, agents);
    await store.createStandaloneRunLedger(definitionId, legacy.runId);
    await expect(advance(legacy.runId)).rejects.toThrow('仅看板');
    const list = await readSupervisorTaskBoard(root);
    expect(list.taskCount).toBe(4);
    expect(JSON.stringify(list)).not.toContain(message);
    expect(list.standaloneRuns?.find(item => item.runId === runId)?.taskTitle).toBe('写一句冬日清晨');
    expect(JSON.stringify(list)).not.toContain('证据：提纲');
    const target = { definitionId, runId };
    const detail = await readSupervisorTaskBoard(root, undefined, target);
    expect(detail.standaloneRuns?.[0]).toMatchObject({ runId, requestId: request.requestId, message });
    expect(detail.standaloneRuns?.[0]?.tasks[0]?.output).toBe('证据：提纲');
    expect(detail.standaloneRuns?.[0]?.tasks[0]).not.toHaveProperty('projectId');
    const project = path.join(root, 'projects', 'converted');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, 'project.json'), JSON.stringify({ type: 'agent-collaboration',
      metadata: { collaborationDefinitionId: definitionId, collaborationRunId: runId } }));
    const converted = await readSupervisorTaskBoard(root);
    expect(converted.projects).toEqual([]);
    expect(converted.standaloneRuns?.map((run) => run.runId).sort()).toEqual([legacy.runId, runId].sort());
    expect(converted.taskCount).toBe(4);
    expect((await readSupervisorTaskBoard(root, 'converted')).taskCount).toBe(2);
    expect((await readSupervisorTaskBoard(root, undefined, target)).standaloneRuns?.[0]?.message).toBe(message);
    await writeFile(path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json'), '{}');
    expect((await readSupervisorTaskBoard(root)).taskCount).toBe(2);
    await expect(readSupervisorTaskBoard(root, undefined, target)).rejects.toThrow();
  });

  it('pages by creation time with a stable tie breaker, including the 51st run', async () => {
    const { root, request, launch } = await fixture();
    const ids = await Promise.all(Array.from({ length: 51 }, async () =>
      (await launch({ ...request, requestId: randomUUID() })).ledger.runId));
    const first = await readSupervisorTaskBoard(root);
    expect(first.standaloneRuns).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const last = await readSupervisorTaskBoard(root, undefined, { cursor: first.nextCursor });
    expect(last.standaloneRuns).toHaveLength(1);
    expect(last.nextCursor).toBeUndefined();
    const scoped = await readSupervisorTaskBoard(root, undefined, { collaborationId: request.definitionId, cursor: first.nextCursor });
    expect(scoped.standaloneRuns).toEqual(last.standaloneRuns);
    const other = await readSupervisorTaskBoard(root, undefined, { collaborationId: 'another-flow' });
    expect(other).toMatchObject({ projects: [], standaloneRuns: [], taskCount: 0 });
    expect([...first.standaloneRuns!, ...last.standaloneRuns!].map(({ runId }) => runId).sort()).toEqual(ids.sort());
  });
});
