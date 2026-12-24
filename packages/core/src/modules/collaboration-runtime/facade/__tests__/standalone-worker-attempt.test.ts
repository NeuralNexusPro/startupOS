import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  prepareAgentCollaborationRun, publishAgentCollaboration, saveAgentCollaboration,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import { resolveCollaborationRunLedgerPath } from '../contract-execution-ledger';
import {
  originOSStandaloneWorker, standaloneWorkerSessionId, type StandaloneWorkerPort, type StandaloneWorkerRequest,
} from '../standalone-agent-worker';
import { executeStandaloneWorkItem } from '../standalone-run-executor';
import { legacyStandaloneWorkerSessionId } from '../standalone-worker-attempt';

import type { StandaloneRunLedger } from '../standalone-work-item-plan';

const runtime = vi.hoisted(() => ({ launch: vi.fn(), getAgent: vi.fn(), getStats: vi.fn() }));
vi.mock('../../../../lib/features/services/launcher', () => ({ launch: runtime.launch }));
vi.mock('../../../../lib/features/agent/server', () => ({
  agentSessionService: { beginWorkerHistory: async () => ({ observe: () => undefined, flush: async () => undefined }) },
  agentManager: runtime,
}));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'acb-worker-attempt-'));
  roots.push(root);
  const definitionId = 'drawings';
  const assignedAgentId = 'designer';
  const agents = [{ id: assignedAgentId, agentType: 'assistant' as const }];
  await saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '完成图纸', finalDeliverable: '设计稿', status: 'draft',
    deliveries: ['front', 'back'].map((id) => ({
      id, title: id, artifactName: id, agentId: assignedAgentId, externalInputs: ['同名图纸'],
      dependsOn: [], criteria: [{ id: `check-${id}`, check: 'human' as const, description: '尺寸正确' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set([assignedAgentId]));
  const { runId, scope } = await prepareAgentCollaborationRun(definitionId, 1, root, agents);
  let time = Date.now();
  const contracts = new SolutionExecutionContractStore(root);
  const restart = (): CollaborationExecutionStore => new CollaborationExecutionStore({
    load: (input) => contracts.load(input),
    verifyIntegrity: async (contract) => contracts.verifyIntegrity(contract),
  }, root, { clock: () => new Date(time) });
  const store = restart();
  const initial = await store.createStandaloneRunLedger(definitionId, runId);
  const item = initial.workItems[0]!;
  const target = { definitionId, runId, workItemId: item.id };
  const inspect = (): Promise<StandaloneRunLedger> => restart().inspectStandaloneRun(definitionId, runId);
  const ledgerPath = resolveCollaborationRunLedgerPath(root, scope, runId);
  const bytes = (): Promise<string> => readFile(ledgerPath, 'utf8');
  const run = (operationId: string, worker: StandaloneWorkerPort = originOSStandaloneWorker): Promise<StandaloneRunLedger> =>
    executeStandaloneWorkItem(store, { ...target, operationId }, root, {
      worker, resolveIdentity: async () => ({ entryId: assignedAgentId, entryType: 'agent', agentBaseDir: root }),
    });
  const claim = { ...target, operationId: 'first', payloadHash: 'input', expectedRunRevision: 0, expectedWorkItemRevision: 0 };
  const sessionId = standaloneWorkerSessionId({ runId, item, operationId: claim.operationId });
  runtime.getStats.mockReturnValue({ sessions: [{ sessionId, projectId: assignedAgentId }] });
  const confirmation = { ...target, claimOperationId: claim.operationId, assignedAgentId, sessionId };
  return { run, store, restart, target, initial, inspect, claim, confirmation, sessionId, ledgerPath, bytes,
    expire: (): void => { time += 300_001; } };
}

describe('standalone Worker session reservations', () => {
  it('persists the reservation before launch and confirms before prompting, even across store restarts', async () => {
    const { run, inspect, sessionId, store, confirmation, bytes } = await fixture();
    const messages: { role: string; content: string }[] = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    runtime.launch.mockImplementation(async () => {
      const reserved = await inspect();
      expect(reserved.revision).toBe(1);
      expect(reserved.workItems[0]?.workerAttempts).toEqual([{
        attemptId: 'first', claimOperationId: 'first', expectedSessionId: sessionId, assignedAgentId: 'designer',
      }]);
      return { success: true, sessionId };
    });
    const prompt = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      messages.push({ role: 'assistant', content: '尺寸正确' });
    });
    runtime.getAgent.mockReturnValue({ getSessionState: async () => ({ messages }), subscribe: () => () => undefined, prompt });
    const result = run('first');
    await Promise.race([started.promise, result]);
    try {
      const active = await inspect();
      expect(active.operations.map((op) => op.kind)).toEqual(['claim', 'confirm']);
      expect(active.workItems[0]).toMatchObject({ revision: 2, status: 'running', workerAttempts: [
        { expectedSessionId: sessionId, confirmedAt: active.operations[1]!.recordedAt },
      ] });
      expect(active.workItems[0]?.workerReceipt).toBeUndefined();
      const before = await bytes();
      await store.confirmStandaloneWorkerSession(confirmation);
      expect(await bytes()).toBe(before);
    } finally {
      finish.resolve();
    }
    const done = await result;
    expect(done.workItems[0]).toMatchObject({ status: 'waiting_hitl', workerReceipt: { sessionId } });
    expect(await run('first')).toEqual(done);
    expect(runtime.launch).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    await expect(store.confirmStandaloneWorkerSession(confirmation)).rejects.toThrow('租约');
    expect(await inspect()).toEqual(done);
  });

  it.each([
    ['launch failure', '启动失败'], ['wrong session', '启动失败'], ['wrong owner', '身份不一致'],
    ['wrong runtime', '身份不一致'], ['missing instance', '会话不存在'], ['expired claim', '执行租约'],
  ])('does not confirm or prompt on %s and preserves the failed attempt', async (scenario, failure) => {
    const { run, inspect, sessionId, expire } = await fixture();
    const prompt = vi.fn();
    runtime.launch.mockImplementation(async () => {
      if (scenario === 'expired claim') { expire(); }
      if (scenario === 'wrong runtime') {
        runtime.getStats.mockReturnValue({ sessions: [{ sessionId, projectId: 'another-agent' }] });
      }
      return {
        success: scenario !== 'launch failure', sessionId: scenario === 'wrong session' ? 'elsewhere' : sessionId,
        entryId: scenario === 'wrong owner' ? 'another-agent' : 'designer',
      };
    });
    runtime.getAgent.mockReturnValue(scenario === 'missing instance' ? null : {
      getSessionState: vi.fn().mockResolvedValue({ messages: [] }), prompt,
    });
    await expect(run('first')).rejects.toThrow(failure);
    expect(prompt).not.toHaveBeenCalled();
    const ledger = await inspect();
    expect(ledger.operations.map((op) => op.kind)).toEqual(['claim', 'failure']);
    const item = ledger.workItems[0]!;
    expect(item.workerAttempts).toEqual([{
      attemptId: 'first', claimOperationId: 'first', assignedAgentId: 'designer',
      expectedSessionId: sessionId, failureReason: expect.stringContaining(failure),
    }]);
    expect(item.failureReason).toBe(item.workerAttempts![0]!.failureReason);
  });

  it('serializes duplicate claims and confirmations and rejects a foreign session, claim, item or Agent', async () => {
    const { store, restart, initial, claim, confirmation, inspect, bytes } = await fixture();
    const other = restart();
    const reserved = await store.claimStandaloneWorkItem(claim);
    expect(await other.claimStandaloneWorkItem(claim)).toEqual(reserved);
    await expect(other.claimStandaloneWorkItem({ ...claim, operationId: 'competing' })).rejects.toThrow('版本');
    const before = await bytes();
    for (const change of [
      { workItemId: initial.workItems[1]!.id }, { claimOperationId: 'other' },
      { sessionId: 'wrong' }, { assignedAgentId: 'other' },
    ]) {
      await expect(other.confirmStandaloneWorkerSession({ ...confirmation, ...change })).rejects.toThrow();
    }
    expect(await bytes()).toBe(before);
    await Promise.all([store.confirmStandaloneWorkerSession(confirmation), other.confirmStandaloneWorkerSession(confirmation)]);
    expect((await inspect()).revision).toBe(2);
    await expect(other.confirmStandaloneWorkerSession({ ...confirmation, sessionId: 'wrong' })).rejects.toThrow();
    expect((await inspect()).operations.map((op) => op.kind)).toEqual(['claim', 'confirm']);
  });

  it('keeps a confirmed failure across retries and fences a late confirmation and result from the old worker', async () => {
    const { store, target, run, inspect, bytes, sessionId } = await fixture();
    const running = Promise.withResolvers<StandaloneWorkerRequest>();
    const release = Promise.withResolvers<void>();
    const first = run('first', { execute: async (request) => {
      await request.onSessionStarted!(sessionId);
      running.resolve(request);
      await release.promise;
      return { sessionId, evidenceText: '旧结果' };
    } });
    const old = await running.promise;
    await store.recordStandaloneWorkerFailure({
      ...target, claimOperationId: 'first', operationId: 'first:failure', reason: '执行中断',
      expectedRunRevision: 2, expectedWorkItemRevision: 2,
    });
    const done = await run('second', { execute: async (request) => {
      const nextId = standaloneWorkerSessionId(request);
      expect(nextId).not.toBe(sessionId);
      const reserved = await bytes();
      await expect(old.onSessionStarted!(nextId)).rejects.toThrow('租约');
      await expect(old.onSessionStarted!(sessionId)).rejects.toThrow('租约');
      expect(await bytes()).toBe(reserved);
      await request.onSessionStarted!(nextId);
      const confirmed = await bytes();
      release.resolve();
      await expect(first).rejects.toThrow('晚于');
      expect(await bytes()).toBe(confirmed);
      return { sessionId: nextId, evidenceText: '本次结果' };
    } });
    expect(done.workItems[0]?.workerAttempts).toMatchObject([
      { attemptId: 'first', expectedSessionId: sessionId, confirmedAt: expect.any(String), failureReason: '执行中断' },
      { attemptId: 'second', expectedSessionId: done.workItems[0]?.workerReceipt?.sessionId, confirmedAt: expect.any(String) },
    ]);
    expect(await inspect()).toEqual(done);
  });

  it('closes the callback even before a legacy Worker result reaches the submit lock', async () => {
    const { run, store, sessionId } = await fixture();
    const submit = store.submitStandaloneDelivery.bind(store);
    let lateStart: StandaloneWorkerRequest['onSessionStarted'];
    vi.spyOn(store, 'submitStandaloneDelivery').mockImplementationOnce(async (input) => {
      await expect(lateStart!(sessionId)).rejects.toThrow('晚于执行结束');
      return submit(input);
    });
    const done = await run('first', { execute: async (request) => {
      lateStart = request.onSessionStarted;
      return { sessionId, evidenceText: '有效交付' };
    } });
    expect(done.operations.map((op) => op.kind)).toEqual(['claim', 'submit']);
    expect(done.workItems[0]?.workerAttempts?.[0]?.confirmedAt).toBeUndefined();
  });

  it('records a result from a different session as a failure without replacing the confirmed binding', async () => {
    const { run, inspect, sessionId } = await fixture();
    await expect(run('first', { execute: async (request) => {
      await request.onSessionStarted!(sessionId);
      return { sessionId: 'foreign', evidenceText: '不应采纳' };
    } })).rejects.toThrow('已确认会话不一致');
    const item = (await inspect()).workItems[0]!;
    expect(item.workerReceipt).toBeUndefined();
    expect(item.workerAttempts).toMatchObject([{
      expectedSessionId: sessionId, confirmedAt: expect.any(String), failureReason: expect.stringContaining('不一致'),
    }]);
  });
});

describe('standalone Worker ledger integrity', () => {
  it('does not promote an unconfirmed result, and verifies only the original deterministic legacy receipt without writing', async () => {
    const { run, sessionId, ledgerPath, bytes, inspect } = await fixture();
    const unconfirmed = await run('first', { execute: async () => ({ sessionId, evidenceText: '图纸' }) });
    const current = unconfirmed.workItems[0]!;
    expect(current.workerReceipt?.sessionId).toBe(sessionId);
    expect(current.workerAttempts?.[0]?.confirmedAt).toBeUndefined();
    expect(legacyStandaloneWorkerSessionId(unconfirmed, current)).toBeUndefined();

    const legacy: StandaloneRunLedger = {
      ...unconfirmed,
      operations: unconfirmed.operations.map(({ workerAttemptId: _id, ...op }) => op),
      workItems: unconfirmed.workItems.map(({ workerAttempts: _attempts, ...item }) => item),
    };
    for (const receipt of [current.workerReceipt, undefined, { ...current.workerReceipt!, sessionId: 'foreign' }]) {
      const raw = JSON.stringify({ ...legacy, workItems: [
        { ...legacy.workItems[0], workerReceipt: receipt }, legacy.workItems[1],
      ] });
      await writeFile(ledgerPath, raw);
      const reopened = await inspect();
      expect(reopened.workItems[0]?.workerAttempts).toBeUndefined();
      expect(legacyStandaloneWorkerSessionId(reopened, reopened.workItems[0]!))
        .toBe(receipt === current.workerReceipt ? sessionId : undefined);
      expect(await bytes()).toBe(raw);
    }
    await writeFile(ledgerPath, JSON.stringify({
      ...legacy, operations: [legacy.operations[0], { ...legacy.operations[1], workItemId: legacy.workItems[1]!.id }],
    }));
    await expect(inspect()).rejects.toThrow('不一致');
  });

  it('can append a reservation to an expired legacy claim without fabricating a prior session', async () => {
    const { store, claim, confirmation, expire, inspect, ledgerPath } = await fixture();
    const first = await store.claimStandaloneWorkItem(claim);
    await writeFile(ledgerPath, JSON.stringify({
      ...first, workItems: first.workItems.map(({ workerAttempts: _attempts, ...item }) => item),
      operations: first.operations.map(({ workerAttemptId: _id, ...op }) => op),
    }));
    await expect(store.confirmStandaloneWorkerSession(confirmation)).rejects.toThrow('租约');
    expire();
    await store.claimStandaloneWorkItem({ ...claim, operationId: 'retry', expectedRunRevision: 1, expectedWorkItemRevision: 1 });
    expect((await inspect()).workItems[0]?.workerAttempts).toMatchObject([{ attemptId: 'retry' }]);
  });

  it('rejects changes to the frozen plan, operation index, confirmed identity and failure history', async () => {
    const { run, ledgerPath, inspect, sessionId } = await fixture();
    await expect(run('first', { execute: async (request) => {
      await request.onSessionStarted!(sessionId);
      throw new Error('执行中断');
    } })).rejects.toThrow('执行中断');
    const done = await run('retry', { execute: async (request) => {
      const nextId = standaloneWorkerSessionId(request);
      await request.onSessionStarted!(nextId);
      return { sessionId: nextId, evidenceText: '图纸' };
    } });
    const [item, other] = done.workItems;
    const [first, second] = item!.workerAttempts!;
    const [claim, confirm, ...rest] = done.operations;
    for (const change of [
      { assignedAgentId: 'foreign' }, { extraPlanField: 'unknown' }, { claimOperationId: 'first' },
      { workerAttempts: undefined }, { workerAttempts: [second, first] }, { workerAttempts: [first, first] },
      { workerAttempts: [first, { ...second, itemId: 'other' }] },
      { workerAttempts: [first, { ...second, expectedSessionId: sessionId }] },
      { workerAttempts: [first, { ...second, assignedAgentId: 'foreign' }] },
      { workerAttempts: [{ ...first, failureReason: '被篡改' }, second] },
      { workerAttempts: [{ ...first, confirmedAt: undefined }, second] },
      { workerReceipt: { ...item!.workerReceipt, sessionId } },
    ]) {
      await writeFile(ledgerPath, JSON.stringify({ ...done, workItems: [{ ...item, ...change }, other] }));
      await expect(inspect()).rejects.toThrow('不一致');
    }
    for (const operations of [
      [claim, { ...confirm, operationId: claim!.operationId }, ...rest],
      [claim, { ...confirm, payloadHash: 'forged' }, ...rest],
      [claim, { ...confirm, workItemId: other!.id }, ...rest],
      [{ ...claim, workerAttemptId: undefined }, confirm, ...rest],
      [claim, ...rest],
    ]) {
      await writeFile(ledgerPath, JSON.stringify({ ...done, operations }));
      await expect(inspect()).rejects.toThrow('不一致');
    }
  });
});
