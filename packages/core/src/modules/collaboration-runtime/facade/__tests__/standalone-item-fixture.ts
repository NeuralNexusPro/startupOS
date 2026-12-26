import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, vi } from 'vitest';

import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration, type ArtifactDisplay,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';
import { advanceStandaloneBoardRun, launchStandaloneBoardRun } from '../standalone-board';
import {
  standaloneItemAttempt, standaloneItemSessionId, type StandaloneItemClaim, type StandaloneItemScope,
} from '../standalone-item-receipt';
import type { StandaloneItemHost, StandaloneItemToolParameters } from '../standalone-item-tool';
import { executeStandaloneBatchItem, type StandaloneItemExecutionPorts } from '../standalone-run-executor';
import { installAgent, toolName } from './standalone-batch-fixture';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const userId = 'default';
const definitionId = 'flow';
const agents = ['dispatcher', 'modeler', 'reporter'].map(id => ({ id, agentType: 'assistant' as const }));
const capabilities = { supportsForEach: true };
let root: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-item-')));
  vi.stubEnv('DATA_ROOT', root);
  for (const { id } of agents) {
    const dir = path.join(root, 'agents', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'Agent.md'), id);
  }
  await publish(definitionId, 4);
});

async function publish(
  definitionId: string, maxConcurrency: number, parallelReview = false, review?: 'parent' | 'sibling' | 'html',
  rowDisplay?: ArtifactDisplay, rowPath?: string,
) {
  await saveAgentCollaboration({
    id: definitionId, name: '建模', goal: '建模', finalDeliverable: '模型', status: 'draft',
    deliveries: ['dispatch', 'model', 'report', ...(review === 'sibling' ? ['review'] : [])].map((name, i, ids) => ({
      id: name, title: name, artifactName: name, agentId: agents[i % agents.length]!.id, externalInputs: i ? [] : ['图纸'],
      dependsOn: i ? [ids[i - 1]!] : [], requiresHitl: false, artifactPath: `output/${name}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查交付' }],
      ...(i === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency } } : {}),
      ...(name === 'model' && rowDisplay ? {
        artifactDisplay: rowDisplay, artifactPath: rowPath ?? (rowDisplay === 'markdown' ? 'output/model.md' : 'output/model.html'),
      } : {}),
      ...(review === 'html' && name === 'report' ? { artifactPath: 'output/report.html', artifactDisplay: 'html' as const } : {}),
      ...(review === 'parent' && name === 'model' ? { requiresHitl: true, approverName: '审核员' } : {}),
      ...(review === 'sibling' && name === 'report' ? { dependsOn: ['model', 'review'] } : {}),
      ...(name === 'review' || parallelReview && name === 'report'
        ? { dependsOn: ['dispatch'], requiresHitl: true, approverName: '审核员' } : {}),
      notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(agents.map(a => a.id)), capabilities);
}

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function collect(data: AsyncIterable<Uint8Array>) {
  const parts = [];
  for await (const part of data) parts.push(part);
  return Buffer.concat(parts);
}

async function* bytes(value: Buffer) {
  yield value.subarray(0, 2);
  yield value.subarray(2);
}

async function fixture(
  count = 20, maxConcurrency = 4, parallelReview = false, review?: 'parent' | 'sibling' | 'html',
  rowDelivery?: { display?: ArtifactDisplay; files: Record<string, string>; path?: string; documents?: boolean },
  boardMessage = (inputRoot: string) => `处理目录 ${inputRoot}`,
) {
  const rowFiles = rowDelivery?.files;
  const definitionId = maxConcurrency === 4 && !parallelReview && !review && !rowDelivery?.display ? 'flow' : `flow-${randomUUID()}`;
  if (definitionId !== 'flow') await publish(definitionId, maxConcurrency, parallelReview, review, rowDelivery?.display, rowDelivery?.path);
  const inputRoot = path.join(root, randomUUID());
  const names = ['A/01.dwg', 'B/01.dwg', ...Array.from({ length: 18 }, (_, i) => `A/${i + 2}.dwg`)].slice(0, count)
    .map(name => rowDelivery?.documents ? name.replace('.dwg', '.txt') : name);
  const inputs = names.map((_, i) => rowDelivery?.documents
    ? Buffer.from(`附件-${i}`) : Buffer.alloc(i === 0 ? 300_001 : 20, 65 + i));
  for (const name of ['A', 'B']) await mkdir(path.join(inputRoot, name), { recursive: true });
  await Promise.all(names.map((name, i) => writeFile(path.join(inputRoot, name), inputs[i]!)));
  const listInputs = vi.fn(async () => [
    ...names.map((name, i) => ({
      inputRef: `drawing-${i}`, displayName: path.basename(name), digest: sha(inputs[i]!),
    })).reverse(),
    { inputRef: 'notes', displayName: '说明.txt' }, { inputRef: 'copy', displayName: '副本.dwg' },
  ]);
  const contracts = new SolutionExecutionContractStore(root);
  const restart = (deps: ConstructorParameters<typeof CollaborationExecutionStore>[2] = {}, shutdown?: AbortSignal) =>
    new CollaborationExecutionStore({
      load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
    }, root, { standaloneBatchHost: {
      userId, toolName, authorize: async scope => ({
        scope, input: { kind: 'directory', ref: 'grant-1' }, batchId: 'drawings', listInputs,
      }),
    }, ...deps }, shutdown);
  const store = restart();
  const { ledger } = await launchStandaloneBoardRun(store, {
    definitionId, requestId: randomUUID(), version: 1, message: boardMessage(inputRoot),
  }, root, agents, capabilities);
  const { runId } = ledger;
  const item = ledger.workItems[0]!;
  const operationId = `advance-${sha(JSON.stringify([runId, item.id, 0]))}`;
  await installAgent(standaloneWorkerSessionId({ runId, item, operationId }));
  const resolveIdentity = async (task: { assignedAgentId: string }) => ({
    entryId: task.assignedAgentId, entryType: 'agent' as const, agentBaseDir: path.join(root, 'agents', task.assignedAgentId),
  });
  const materialized = await advanceStandaloneBoardRun(store, { definitionId, runId }, root, {
    resolveIdentity, worker: { execute: async ({ item, artifactRoot }) => {
      if (item.deliveryId !== 'review' && (!parallelReview || item.deliveryId !== 'report')) throw new Error('禁止普通派发');
      await writeFile(path.join(artifactRoot, item.artifactPath!), '清单核对');
      return { sessionId: 'review-session', evidenceText: '清单核对' };
    } },
  });
  const parent = materialized.workItems[1]!;
  const rows = parent.batch!.items;
  expect(materialized.workItems[0]!.machineReceipt?.status).toBe('accepted');
  expect(parent.requiresHitl).toBe(review === 'parent');
  expect(rows).toHaveLength(count);
  expect(materialized.operations.map(op => op.kind)).toEqual([
    'claim', 'confirm', 'submit', 'materialize', ...(parallelReview || review === 'sibling' ? ['claim', 'submit'] : []),
  ]);

  // Test-only scheduler boundary. Do not put invented attempts or successes in the run ledger.
  const active = new Map<string, StandaloneItemClaim & { sessionId?: string }>();
  const sessions = new Map<string, Awaited<ReturnType<typeof installAgent>>['session']>();
  const trusted = new Set<unknown>();
  const authorize = vi.fn(async (scope: StandaloneItemScope) => {
    const i = rows.findIndex(row => row.itemId === scope.itemId);
    expect(scope.input).toEqual({ kind: 'directory', ref: 'grant-1' });
    expect(scope.inputRef).toBe(`drawing-${i}`);
    return { scope, inputRoot, relativePath: names[i]!, inputBytes: inputs[i]!.length };
  });
  const host: StandaloneItemHost = { userId, toolName, authorize, isIsolatedTool: fn => trusted.has(fn) };
  const ports: StandaloneItemExecutionPorts = {
    host, resolveIdentity,
    currentClaim: async claim => active.get(claim.itemId) ?? null,
    confirmSession: async (claim, sessionId) => {
      expect(active.get(claim.itemId)).toEqual(claim);
      expect(sessions.get(sessionId)!.prompt).not.toHaveBeenCalled();
      active.set(claim.itemId, { ...claim, sessionId });
    },
  };

  async function worker(
    target: number | StandaloneItemClaim, n = 1, mode: Parameters<typeof installAgent>[1] = 'normal', revision?: number,
  ) {
    const i = typeof target === 'number' ? target : rows.findIndex(row => row.itemId === target.itemId);
    const row = rows[i]!;
    const claim: StandaloneItemClaim = typeof target !== 'number' ? target : {
      definitionId, runId, workItemId: parent.id, itemId: row.itemId, itemRevision: revision ?? row.revision,
      claimOperationId: `claim-${i}-${n}`, attemptId: `attempt-${i}-${n}`,
    };
    const sessionId = standaloneItemSessionId(claim);
    const attempt = standaloneItemAttempt(materialized, claim, sessionId, toolName);
    if (typeof target === 'number') active.set(row.itemId, claim);
    const pi = await installAgent(sessionId, mode);
    sessions.set(sessionId, pi.session);
    const { agentManager } = await import('../../../../lib/features/agent/server');
    type Agent = NonNullable<ReturnType<typeof agentManager.getAgent>>;
    vi.mocked(agentManager.getAgent).mockImplementation(id => sessions.get(id) as unknown as Agent);
    vi.mocked(agentManager.getOrCreateAgent).mockImplementation(async id => sessions.get(id) as unknown as Agent);
    const runTool = async (call: string, raw: unknown) => {
      const params = raw as StandaloneItemToolParameters;
      const { source, input } = params;
      if (typeof target === 'number') expect(active.get(row.itemId)).toEqual({ ...claim, sessionId });
      expect(source).toEqual({ ...attempt, toolCallId: call });
      expect(params.mode).toBe('item-files-v1');
      expect(JSON.stringify(params)).not.toContain(inputRoot);
      const data = await collect(params.readInput());
      expect(data.equals(inputs[i]!)).toBe(true);
      const outputs = rowFiles
        ? await Promise.all(Object.entries(rowFiles).map(([name, body]) => params.writeOutput(name, bytes(Buffer.from(body)))))
        : await Promise.all(['glb', 'step'].map(ext =>
          params.writeOutput(`01.${ext}`, bytes(Buffer.concat([Buffer.from(ext), data])))));
      return { content: [{ type: 'text' as const, text: inputRoot + sessionId }], details: { source, input, outputs } };
    };
    pi.execute.mockImplementation(runTool);
    trusted.add(pi.execute);
    const run = (overrides = ports) => executeStandaloneBatchItem(store, claim, overrides, root);
    return { ...pi, runTool, sessionId, attempt, claim, run };
  }

  return { root, inputs, names, inputRoot, store, restart, ports, host, worker, authorize, active, materialized, listInputs,
    artifacts: path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'artifacts') };
}

export { bytes, collect, definitionId, fixture, root, sha, userId };
