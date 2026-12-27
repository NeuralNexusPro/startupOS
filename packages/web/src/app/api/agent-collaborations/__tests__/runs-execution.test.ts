// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration, type CollaborationDelivery,
} from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import {
  CollaborationExecutionStore, launchStandaloneBoardRun, type StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, PATCH, POST } from '../runs/route';

// Keep the real execution and validation paths, replacing only the Worker ports.
const ports = vi.hoisted(() => ({ resolveIdentity: vi.fn(), worker: { execute: vi.fn() } }));
vi.mock('@originos/core/modules/collaboration-runtime/facade', async (original) => {
  const core = await original<typeof import('@originos/core/modules/collaboration-runtime/facade')>();
  return {
    ...core,
    advanceStandaloneBoardRun: (store, input, root): Promise<StandaloneRunLedger> =>
      core.advanceStandaloneBoardRun(store, input, root, ports),
    executeStandaloneWorkItem: (store, input, root): Promise<StandaloneRunLedger> =>
      core.executeStandaloneWorkItem(store, input, root, ports),
  } satisfies typeof core;
});

const url = 'http://localhost/api/agent-collaborations/runs';
const get = (params: Record<string, string>): Promise<Response> => GET(new Request(`${url}?${new URLSearchParams(params)}`));
const post = (body: unknown): Promise<Response> => POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: unknown): Promise<Response> => PATCH(new Request(url, { method: 'PATCH', body: JSON.stringify(body) }));
const definitionId = 'modeling';
const version = { definitionId, version: 1 };
const board = { ...version, requestId: randomUUID(), message: '图纸甲、乙、丙，要求并发 99' };
const launch = { action: 'launch', ...board };
const supported = { supportsForEach: true };
const batch = { mode: 'forEach', maxConcurrency: 4 } as const;
const unsupported = {
  error: 'deliveries[0].execution.mode: 当前运行端暂不支持按需并发',
  issues: [{ path: 'deliveries[0].execution.mode', message: '当前运行端暂不支持按需并发' }],
};
let root: string;

function delivery(id: string, dependsOn: string[]): CollaborationDelivery {
  return {
    id, title: id, agentId: 'worker', artifactName: id, dependsOn,
    externalInputs: dependsOn.length ? [] : ['图纸'],
    criteria: [{ id: 'check', check: 'human', description: '与图纸一致' }],
    requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-runs-api-'));
  vi.stubEnv('DATA_ROOT', root);
  const agent = path.join(root, 'agents', 'worker');
  await mkdir(agent, { recursive: true });
  await writeFile(path.join(agent, 'Agent.md'), '---\nagentType: assistant\n---\n');
  await saveAgentCollaboration({
    id: definitionId, name: '建模', goal: '按图建模', finalDeliverable: '报告', status: 'draft',
    // The published field index differs from the topological work item index.
    deliveries: [
      { ...delivery('model', ['list']), execution: batch },
      delivery('list', []), delivery('report', ['model']),
    ],
  });
  await publishAgentCollaboration(definitionId, root, undefined, supported);
  vi.spyOn(CollaborationExecutionStore.prototype, 'claimStandaloneWorkItem');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function snapshot(): Promise<Record<string, Buffer | null>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), entry.isDirectory() ? null : await readFile(file)];
  })));
}

async function expectReadOnly(call: () => Promise<Response>, status: number, body: unknown): Promise<void> {
  const before = await snapshot();
  const response = await call();
  expect(CollaborationExecutionStore.prototype.claimStandaloneWorkItem).not.toHaveBeenCalled();
  expect(ports.resolveIdentity).not.toHaveBeenCalled();
  expect(ports.worker.execute).not.toHaveBeenCalled();
  expect(await snapshot()).toEqual(before);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(body);
}

describe('ACB.7-C6 Web runs on a host without forEach support', () => {
  it.each([['prepare', version], ['launch', launch]] as const)(
    'rejects %s before creating a request index or run directory', async (_, body) => {
      await expectReadOnly(() => post(body), 400, unsupported);
    },
  );

  describe('board run prepared by a capable host', () => {
    let ledger: StandaloneRunLedger;
    beforeEach(async () => {
      const contracts = new SolutionExecutionContractStore();
      const port: SolutionExecutionContractPort = {
        load: (input) => contracts.load(input),
        verifyIntegrity: async (contract) => contracts.verifyIntegrity(contract),
      };
      const store = new CollaborationExecutionStore(port);
      ledger = (await launchStandaloneBoardRun(store, board, root, undefined, supported)).ledger;
    });

    it('allows lookup, listing and inspection of the frozen three-node run', async () => {
      expect(ledger.workItems).toMatchObject([
        { deliveryId: 'list', dependsOn: [], status: 'pending' },
        { deliveryId: 'model', execution: batch }, { deliveryId: 'report' },
      ]);
      await expectReadOnly(() => get({ requestId: board.requestId }), 200, { data: ledger });
      await expectReadOnly(() => get({ definitionId }), 200, { data: [ledger] });
      await expectReadOnly(() => get({ definitionId, runId: ledger.runId }), 200, { data: ledger });
    });

    it('rejects replay of the original board request', async () => {
      await expectReadOnly(() => post(launch), 400, unsupported);
    });

    it('preserves non-validation failures when the stored binding is damaged', async () => {
      const target = { definitionId, runId: ledger.runId };
      const directory = getAgentCollaborationRunDirectory(definitionId, ledger.runId, root);
      await writeFile(path.join(directory, 'binding.json'), 'null');
      const damaged = { error: '协作运行绑定已损坏' };
      const execute = { ...target, action: 'execute', workItemId: ledger.workItems[0]!.id, operationId: randomUUID() };
      await expectReadOnly(() => get(target), 500, damaged);
      await expectReadOnly(() => patch({ ...target, action: 'advance' }), 500, damaged);
      await expectReadOnly(() => patch(execute), 409, damaged);
    });

    it('rejects advancement before claiming the ready upstream item', async () => {
      await expectReadOnly(() => patch({ action: 'advance', definitionId, runId: ledger.runId }), 400, unsupported);
    });

    it.each(['model', 'list'])('rejects direct execution of %s', async (deliveryId) => {
      const workItemId = ledger.workItems.find((item) => item.deliveryId === deliveryId)!.id;
      const command = { action: 'execute', definitionId, runId: ledger.runId, workItemId, operationId: randomUUID() };
      await expectReadOnly(() => patch(command), 400, unsupported);
    });

    it.each([supported, { capabilities: supported }])('rejects forged capabilities %j at the request boundary', async (flags) => {
      const target = { definitionId, runId: ledger.runId };
      const execute = { ...target, action: 'execute', workItemId: ledger.workItems[0]!.id, operationId: randomUUID() };
      for (const body of [version, launch, { ...launch, requestId: randomUUID() }]) {
        await expectReadOnly(() => post({ ...body, ...flags }), 400, { error: '协作运行请求格式或操作无效' });
      }
      for (const command of [{ ...target, action: 'advance' }, execute]) {
        await expectReadOnly(() => patch({ ...command, ...flags }), 400, { error: '协作运行请求或操作无效' });
      }
    });
  });
});
