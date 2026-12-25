import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import type { DesktopProofStorage } from '../collaboration-standalone-recovery';
import { createLocalBatchHost } from '../local-batch-host';

const storage: DesktopProofStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async value => Buffer.from(value),
  decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
};
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function setup() {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'local-batch-host-')));
  dirs.push(profile);
  const root = path.join(profile, 'data');
  const file = path.join(profile, 'batch-host.json');
  async function pin(agentId: string) {
    const base = path.join(root, 'agents', agentId);
    await mkdir(path.join(base, 'runtime'), { recursive: true });
    const name = 'board_' + agentId;
    async function save(relative: string, contents: string) {
      await writeFile(path.join(base, relative), contents);
      return createHash('sha256').update(contents).digest('hex');
    }
    const entry = await save('runtime/entry.cjs', 'exports.createTools = () => []');
    const agent = await save('Agent.md', agentId);
    const tools = await save('Tool.md', ['---', 'runtimeModule: runtime/entry.cjs',
      'boardRuntimeModule: runtime/board.cjs', 'allowedTools: [' + name + ']', '---'].join('\n'));
    const board = await save('runtime/board.cjs',
      'exports.createBoardTool = async () => ({name: "' + name + '",async execute(){throw Error("unused")}})');
    return { agentId, name, entry, runtime: entry, agent, tools, board };
  }
  const policy = { version: 1, root, definitionId: 'flow', capacity: 4,
    dispatch: await pin('dispatch'), item: await pin('item'), report: await pin('report') };
  const confirmDirectory = vi.fn(async () => true);
  const options = { root, profile, storage, confirmDirectory };
  return { file, options, policy, install: () => writeFile(file, JSON.stringify(policy)) };
}

it('keeps unconfigured, revoked, tampered and unprotected hosts closed', async () => {
  const { file, options, install } = await setup();
  expect(await createLocalBatchHost(options)).toBeUndefined();
  await install();
  expect(await createLocalBatchHost({ ...options, storage: { ...storage, isAsyncEncryptionAvailable: async () => false } }))
    .toBeUndefined();
  const grant = await createLocalBatchHost(options);
  expect(grant?.authorizeRun({ action: 'capabilities' })).toBe(true);
  expect(grant?.authorizeRun({ definitionId: 'other', runId: 'run' })).toBe(false);
  expect(grant?.dependencies.standaloneItemHost.isIsolatedTool(grant.isolatedItemTool)).toBe(true);
  expect(grant?.dependencies.standaloneItemHost.isIsolatedTool(() => {})).toBe(false);
  await writeFile(path.join(options.root, 'agents', 'item', 'runtime', 'board.cjs'), 'throw Error("never load")');
  expect(grant?.authorizeRun({ action: 'capabilities' })).toBe(false);
  await expect(createLocalBatchHost(options)).rejects.toThrow('已变更');
  await rm(file);
  expect(options.confirmDirectory).not.toHaveBeenCalled();
});

it('limits publication to the granted chain and does not read inputs at startup', async () => {
  const { options, file, install } = await setup();
  await install();
  const grant = await createLocalBatchHost(options);
  const permits = grant?.capabilities?.permitsBatch;
  const flow: AgentCollaborationDefinition = {
    id: 'flow', name: 'flow', version: 1, status: 'draft', goal: 'process', finalDeliverable: 'result',
    createdAt: '', updatedAt: '',
    deliveries: ['dispatch', 'item', 'report'].map((id, i, list) => ({
      id, agentId: id, title: id, dependsOn: i ? [list[i - 1]!] : [],
      artifactPath: id + '.json', artifactName: id, requiresHitl: false, notificationConnectorIds: [],
      criteria: [{ id, description: id, check: 'artifact_exists' }],
      ...(id === 'item' ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
    })),
  };
  expect(permits?.(flow)).toBe(true);
  expect(permits?.({ ...flow, id: 'other' })).toBe(false);
  flow.deliveries[2]!.dependsOn = ['dispatch'];
  expect(permits?.(flow)).toBe(false);
  flow.deliveries[2]!.dependsOn = ['item'];
  await rm(file);
  expect(permits?.(flow)).toBe(false);
  expect(options.confirmDirectory).not.toHaveBeenCalled();
});
