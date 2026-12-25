import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
  const legacy = grant!.dependencies.standaloneItemHost;
  if (legacy.executionMode !== undefined) throw new Error('Expected V1 tool');
  expect(legacy.isIsolatedTool(grant!.isolatedItemTool)).toBe(true);
  expect(legacy.isIsolatedTool(() => {})).toBe(false);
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

async function nativeSetup() {
  const { policy, options, file } = await setup();
  const base = path.join(options.root, 'agents/item');
  await rm(path.join(base, 'runtime/board.cjs'));
  const tools = '---\nruntimeModule: runtime/entry.cjs\nallowedTools: [inspect, export_pair]\n---\n';
  await writeFile(path.join(base, 'Tool.md'), tools);
  const item = {
    agentId: policy.item.agentId, agent: policy.item.agent, tools: createHash('sha256').update(tools).digest('hex'),
    entry: policy.item.entry, runtime: policy.item.runtime, reader: 'candidate-pair-v1', resultTools: ['export_pair'],
  };
  const grant = { ...policy, version: 2, item };
  await writeFile(file, JSON.stringify(grant));
  return { grant, file, options, base };
}

it('C7 explicitly pins the ordinary entry and independent reader without a board tool or a new Agent module', async () => {
  const { options, file } = await nativeSetup();
  const grant = await createLocalBatchHost(options);
  const host = grant!.dependencies.standaloneItemHost;
  expect(host.executionMode).toBe('agent-session-v1');
  if (host.executionMode !== 'agent-session-v1') throw new Error('No reader');
  expect(host.executionTool).toBeUndefined();
  expect(grant!.isolatedItemTool).toBeUndefined();
  expect(host.isSessionReader(grant!.sessionReader)).toBe(true);
  expect(host.isSessionReader(() => null)).toBe(false);
  expect(host.authorizeSupplement).toBeTypeOf('function');
  expect(grant!.dependencies.standaloneBatchHost.executionTool?.name).toBe('board_dispatch');
  const second = await createLocalBatchHost(options);
  expect(second!.dependencies.standaloneItemHost.toolName).toBe(host.toolName);
  expect(host.isSessionReader(second!.sessionReader)).toBe(false);
  await rm(file);
  expect(host.isSessionReader(host.readSessionResult)).toBe(false);
  expect(grant!.authorizeRun({ action: 'capabilities' })).toBe(false);
  expect(options.confirmDirectory).not.toHaveBeenCalled();
});

it('C9 denies incomplete pins, undeclared tools, legacy fallback, stale bytes and replaced native entries', async () => {
  const { options, file, grant, base } = await nativeSetup();
  const original = JSON.stringify(grant);
  for (const patch of [
    { resultTools: [] }, { resultTools: ['other'] }, { resultTools: ['export_pair', 'export_pair'] },
    { reader: 'arbitrary' }, { board: grant.item.entry }, { runtime: undefined }, { entry: '0'.repeat(64) },
  ]) {
    await writeFile(file, JSON.stringify({ ...grant, item: { ...grant.item, ...patch } }));
    await expect(createLocalBatchHost(options)).rejects.toThrow();
  }
  await writeFile(file, original);
  const host = await createLocalBatchHost(options);
  await writeFile(path.join(base, 'runtime/entry.cjs'), 'throw Error("unexpected load")');
  expect(host!.authorizeRun({ definitionId: 'flow', runId: 'run' })).toBe(false);
  await expect(createLocalBatchHost(options)).rejects.toThrow('已变更');
  expect(await readFile(file, 'utf8')).toBe(original);
});

it('C7 accepts a single ordinary runtimeModule with no conventional entry.cjs and rejects an unpinned second entry', async () => {
  const { options, grant, base, file } = await nativeSetup();
  const tools = '---\nruntimeModule: runtime/private.cjs\nallowedTools: [export_pair]\n---\n';
  await writeFile(path.join(base, 'Tool.md'), tools);
  await rm(path.join(base, 'runtime/entry.cjs'));
  const entry = 'exports.createTools = async () => [{name:"export_pair"}]';
  await writeFile(path.join(base, 'runtime/private.cjs'), entry);
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const item = { ...grant.item, runtime: undefined, tools: digest(tools), entry: digest(entry) };
  await writeFile(file, JSON.stringify({ ...grant, item }));
  const installed = await createLocalBatchHost(options);
  expect(installed?.authorizeRun({ action: 'capabilities' })).toBe(true);
  await writeFile(path.join(base, 'runtime/entry.cjs'), 'throw Error("unapproved")');
  expect(installed?.authorizeRun({ action: 'capabilities' })).toBe(false);
  await expect(createLocalBatchHost(options)).rejects.toThrow();
});

it('C7 uses independent attachment authority and never treats the input grant as a supplement', async () => {
  const { options, file } = await nativeSetup();
  const signal = new AbortController().signal;
  const scope = { definitionId: 'flow', userId: 'default', runId: 'run', workItemId: 'run:item',
    itemId: 'item-' + 'a'.repeat(64), inputRef: 'input', manifestDigest: 'c'.repeat(64), digest: 'd'.repeat(64),
    reference: 'explicit-grant' };
  const original = await createLocalBatchHost(options);
  expect(await original!.dependencies.standaloneItemHost.authorizeSupplement!(scope, signal)).toBeNull();
  const extra = { scope, inputRoot: options.profile, relativePath: 'extra.txt', inputBytes: 5, digest: 'b'.repeat(64) };
  const authorizeSupplement = vi.fn(async () => extra);
  const host = (await createLocalBatchHost({ ...options, authorizeSupplement }))!.dependencies.standaloneItemHost;
  expect(await host.authorizeSupplement!(scope, signal)).toEqual(extra);
  expect(await host.authorizeSupplement!({ ...scope, userId: 'other' }, signal)).toBeNull();
  await rm(file);
  expect(await host.authorizeSupplement!(scope, signal)).toBeNull();
  expect(authorizeSupplement).toHaveBeenCalledOnce();
  expect(options.confirmDirectory).not.toHaveBeenCalled();
});
