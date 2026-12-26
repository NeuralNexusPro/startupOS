// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, prepareBoardRunBinding,
  publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration,
  type CollaborationDelivery, type DeliveryExecution,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import type { StandaloneWorkerRequest } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, findStandaloneBoardRun, launchStandaloneBoardRun } from '../standalone-board';
import { executeStandaloneWorkItem } from '../standalone-run-executor';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';

const agents = [{ id: 'writer', agentType: 'assistant' }] as const;
const definitionId = 'flow';
const supported = { supportsForEach: true };
const batch = { mode: 'forEach', maxConcurrency: 4 } as const;
const forged = { ...supported, capabilities: supported, execution: { ...batch, maxConcurrency: 99 } };
const unsupported = {
  name: 'AgentCollaborationValidationError',
  issues: [{ path: 'deliveries[0].execution.mode', message: '当前运行端暂不支持按需并发' }],
};
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'acb-execution-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function restart() {
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: (input) => contracts.load(input),
    verifyIntegrity: async (contract) => contracts.verifyIntegrity(contract),
  }, root);
}

function request(version = 1) {
  return { definitionId, requestId: randomUUID(), version, message: '图纸甲、乙、丙，要求并发 99', ...forged };
}

function delivery(id: string, dependsOn: string[]): CollaborationDelivery {
  return {
    id, title: id, agentId: 'writer', artifactName: id, artifactPath: `${id}.md`,
    dependsOn, externalInputs: dependsOn.length ? [] : ['图纸'],
    criteria: [{ id: 'exists', check: 'artifact_exists', description: '文件存在' }],
    requiresHitl: false, notificationConnectorIds: [],
  };
}

async function publish(execution?: DeliveryExecution, count = 1) {
  const sources = Array.from({ length: count }, (_, i) => delivery(`list-${i}`, []));
  const model = delivery('model', sources.map(({ id }) => id));
  if (execution) model.execution = execution;
  // Deliberately publish the model first. Its field index differs from its execution order.
  await saveAgentCollaboration({
    id: definitionId, name: '建模', goal: '建模', finalDeliverable: '模型', status: 'draft',
    deliveries: [model, ...sources, ...(execution ? [delivery('report', ['model'])] : [])],
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(['writer']), supported);
}

function workerPorts() {
  const resolveIdentity = vi.fn(async () => ({ entryType: 'agent' as const, entryId: 'writer', agentBaseDir: root }));
  const execute = vi.fn(async ({ item, artifactRoot }: StandaloneWorkerRequest) => {
    await mkdir(artifactRoot, { recursive: true });
    await writeFile(path.join(artifactRoot, item.artifactPath!), '甲、乙、丙');
    return { sessionId: randomUUID(), evidenceText: item.deliveryId };
  });
  return { resolveIdentity, worker: { execute } };
}

/** Include directories so rejected requests cannot quietly leave a new run, lock or evidence directory. */
async function disk() {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), entry.isDirectory() ? null : await readFile(file, 'utf8')];
  })));
}

describe('standalone execution snapshots', () => {
  it('ACB.7-C4 preserves the original limit across publication, restart and board replay', async () => {
    await publish(batch);
    const input = request();
    const { ledger: first } = await launchStandaloneBoardRun(restart(), input, root, agents, supported);
    await reviseAgentCollaboration(definitionId, root);
    await publish({ ...batch, maxConcurrency: 2 });
    const binding = await prepareAgentCollaborationRun(definitionId, 2, root, agents, supported);
    const second = await restart().createStandaloneRunLedger(definitionId, binding.runId, supported);

    const store = restart();
    for (const ledger of [first, second]) {
      const { ledger: saved, binding: frozen } = await store.inspectStandaloneRunWithBinding(definitionId, ledger.runId);
      expect(saved).toEqual(ledger);
      expect(saved.workItems.map(({ deliveryId }) => deliveryId)).toEqual(['list-0', 'model', 'report']);
      expect(saved.workItems[1]?.execution).toStrictEqual(frozen.plan.levels[1]![0]!.execution);
      expect(saved.workItems[1]?.execution).toStrictEqual({ ...batch, maxConcurrency: ledger === first ? 4 : 2 });
      expect(JSON.stringify(saved)).not.toContain('supportsForEach');
    }
    expect(await launchStandaloneBoardRun(store, input, root, [], supported)).toEqual({ ledger: first, replayed: true });
    expect(await findStandaloneBoardRun(restart(), input.requestId, root)).toEqual(first);
  });

  it('ACB.7-C5 keeps limit one distinct from a later once version that can run normally', async () => {
    const serial = { ...batch, maxConcurrency: 1 };
    await publish(serial);
    const { ledger: first } = await launchStandaloneBoardRun(restart(), request(), root, agents, supported);
    await reviseAgentCollaboration(definitionId, root);
    await publish({ mode: 'once' });
    const { ledger } = await launchStandaloneBoardRun(restart(), request(2), root, agents);
    expect((await restart().inspectStandaloneRun(definitionId, first.runId)).workItems[1]?.execution).toStrictEqual(serial);
    expect(ledger.workItems[1]?.execution).toStrictEqual({ mode: 'once' });
    const ports = workerPorts();
    const target = { definitionId, runId: ledger.runId };
    const done = await advanceStandaloneBoardRun(restart(), target, root, ports);
    expect(done.status).toBe('completed');
    expect(done.workItems[1]?.execution).toStrictEqual({ mode: 'once' });
    expect(ports.worker.execute.mock.calls.map(([call]) => call.item.deliveryId)).toEqual(['list-0', 'model', 'report']);
  });

  it.each([1, 4])('ACB.7-C1 replays old ledgers with %i source(s) and no execution fields', async (count) => {
    await publish(undefined, count);
    const input = request();
    const { ledger } = await launchStandaloneBoardRun(restart(), input, root, agents);
    const file = path.join(getAgentCollaborationRunDirectory(definitionId, ledger.runId, root), 'ledger.json');
    const old = JSON.stringify(ledger, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value);
    expect(old).not.toContain('"execution"');
    await writeFile(file, old);
    expect(await launchStandaloneBoardRun(restart(), input, root, agents)).toEqual({ ledger, replayed: true });
    expect(await readFile(file, 'utf8')).toBe(old);
    const target = { definitionId, runId: ledger.runId };
    const ports = workerPorts();
    await advanceStandaloneBoardRun(restart(), target, root, ports);
    expect((await advanceStandaloneBoardRun(restart(), target, root, ports)).status).toBe('completed');
    expect(ports.worker.execute.mock.calls.map(([call]) => call.item.id)).toEqual(ledger.workItems.map(({ id }) => id));
    expect(await readFile(file, 'utf8')).not.toContain('"execution"');
  });
});

describe('ACB.7-C6 unsupported standalone execution', () => {
  beforeEach(async () => { await publish(batch); });

  it('rejects forged starts and direct ledger preparation before any writes', async () => {
    const before = await disk();
    await expect(launchStandaloneBoardRun(restart(), request(), root, agents)).rejects.toMatchObject(unsupported);
    await expect(prepareAgentCollaborationRun(definitionId, 1, root, agents)).rejects.toMatchObject(unsupported);
    expect(await disk()).toEqual(before);
    const binding = await prepareAgentCollaborationRun(definitionId, 1, root, agents, supported);
    const bound = await disk();
    await expect(restart().createStandaloneRunLedger(definitionId, binding.runId)).rejects.toMatchObject(unsupported);
    expect(await disk()).toEqual(bound);
  });

  it('leaves interrupted board launches untouched with or without a binding', async () => {
    const input = request();
    const { binding } = await prepareBoardRunBinding(input, root, agents, supported);
    const directory = getAgentCollaborationRunDirectory(definitionId, binding.runId, root);
    for (const missing of [false, true]) {
      if (missing) await rm(path.join(directory, 'binding.json'));
      const before = await disk();
      expect(await findStandaloneBoardRun(restart(), input.requestId, root)).toBeNull();
      await expect(launchStandaloneBoardRun(restart(), input, root, agents)).rejects.toMatchObject(unsupported);
      expect(await disk()).toEqual(before);
    }
  });

  it('keeps the full snapshot read-only, including ready upstream, direct parent and stale replay requests', async () => {
    const input = request();
    const { ledger } = await launchStandaloneBoardRun(restart(), input, root, agents, supported);
    const store = restart();
    const ports = workerPorts();
    const target = { definitionId, runId: ledger.runId, ...forged };
    const claim = vi.spyOn(store, 'claimStandaloneWorkItem');
    const before = await disk();
    expect(await findStandaloneBoardRun(store, input.requestId, root)).toEqual(ledger);
    expect(await store.listStandaloneRuns(definitionId)).toEqual([ledger]);
    await expect(launchStandaloneBoardRun(store, input, root, agents)).rejects.toMatchObject(unsupported);
    await expect(store.createStandaloneRunLedger(definitionId, ledger.runId)).rejects.toMatchObject(unsupported);
    await expect(advanceStandaloneBoardRun(store, target, root, ports)).rejects.toMatchObject(unsupported);
    for (const item of ledger.workItems) {
      const command = { ...target, workItemId: item.id, operationId: 'direct' };
      await expect(executeStandaloneWorkItem(store, command, root, ports)).rejects.toMatchObject(unsupported);
      await expect(executeStandaloneWorkItem(store, { ...command, pendingRevision: 99 }, root, ports))
        .rejects.toMatchObject(unsupported);
    }
    expect(claim).not.toHaveBeenCalled();
    for (const item of ledger.workItems) {
      const command = { ...target, workItemId: item.id, operationId: 'direct', payloadHash: 'hash',
        expectedRunRevision: 0, expectedWorkItemRevision: 0, claimOperationId: 'previous' };
      await expect(store.claimStandaloneWorkItem(command)).rejects.toMatchObject(unsupported);
      await expect(store.confirmStandaloneWorkerSession({
        ...command, assignedAgentId: item.assignedAgentId, sessionId: 'forged',
      })).rejects.toMatchObject(unsupported);
      await expect(store.submitStandaloneDelivery({ ...command, evidenceText: '结果' })).rejects.toMatchObject(unsupported);
      await expect(store.recordStandaloneWorkerFailure({ ...command, reason: '失败' })).rejects.toMatchObject(unsupported);
      await expect(store.decideStandaloneDelivery({ ...command, approverName: '用户', decision: 'approve' }))
        .rejects.toMatchObject(unsupported);
    }
    expect(ports.resolveIdentity).not.toHaveBeenCalled();
    expect(ports.worker.execute).not.toHaveBeenCalled();
    expect(await disk()).toEqual(before);
  });

  it('rejects a prior operation replay and never sends a now-ready forEach parent to a Worker', async () => {
    const input = request();
    const { ledger } = await launchStandaloneBoardRun(restart(), input, root, agents, supported);
    const { runId, createdAt: recordedAt } = ledger;
    const [list, model] = ledger.workItems;
    const prior = { workItemId: list!.id, operationId: 'list', payloadHash: 'hash', recordedAt };
    // A previously capable host accepted the upstream list before the host downgrade.
    const saved: StandaloneRunLedger = {
      ...ledger, revision: 2, status: 'running',
      operations: [{ ...prior, kind: 'claim' }, { ...prior, kind: 'submit', operationId: 'list:submit' }],
      workItems: [
        { ...list!, revision: 2, status: 'completed', claimOperationId: 'list',
          machineReceipt: { status: 'accepted', operationId: 'list:submit', checkedAt: recordedAt } },
        ...ledger.workItems.slice(1),
      ],
    };
    const file = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json');
    await writeFile(file, JSON.stringify(saved));
    const before = await disk();
    const store = restart();
    const ports = workerPorts();
    const replay = { definitionId, runId, ...prior, expectedRunRevision: 0, expectedWorkItemRevision: 0 };
    expect(await findStandaloneBoardRun(store, input.requestId, root)).toEqual(saved);
    await expect(store.claimStandaloneWorkItem(replay)).rejects.toMatchObject(unsupported);
    await expect(executeStandaloneWorkItem(store, replay, root, ports)).rejects.toMatchObject(unsupported);
    await expect(advanceStandaloneBoardRun(store, { definitionId, runId }, root, ports)).rejects.toMatchObject(unsupported);
    const direct = { ...replay, workItemId: model!.id, operationId: 'model', expectedRunRevision: 2 };
    await expect(store.claimStandaloneWorkItem(direct)).rejects.toMatchObject(unsupported);
    await expect(executeStandaloneWorkItem(store, direct, root, ports)).rejects.toMatchObject(unsupported);
    expect(ports.resolveIdentity).not.toHaveBeenCalled();
    expect(ports.worker.execute).not.toHaveBeenCalled();
    expect(await disk()).toEqual(before);
  });

  it('rejects lost, downgraded and corrupted ledger modes during read-only recovery', async () => {
    const input = request();
    const { ledger } = await launchStandaloneBoardRun(restart(), input, root, agents, supported);
    const file = path.join(getAgentCollaborationRunDirectory(definitionId, ledger.runId, root), 'ledger.json');
    for (const setting of [undefined, null, { mode: 'once' }, { ...batch, maxConcurrency: 99 }, { mode: 'other' }]) {
      const damaged = JSON.stringify(ledger, (key, value: unknown) => key === 'execution' ? setting : value);
      await writeFile(file, damaged);
      await expect(findStandaloneBoardRun(restart(), input.requestId, root)).rejects.toThrow('账本与冻结绑定不一致');
      expect(await readFile(file, 'utf8')).toBe(damaged);
    }
  });
});
