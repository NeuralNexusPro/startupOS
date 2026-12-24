// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AgentCollaborationValidationError, buildAgentCollaborationExecutionPlan, getAgentCollaboration,
  getAgentCollaborationRunDirectory, getPublishedAgentCollaboration, getPublishedAgentCollaborationExecutionPlan,
  listAgentCollaborations, listLaunchableAgentCollaborations, normalizeBoardRequest,
  prepareAgentCollaborationRun, prepareBoardRunBinding, publishAgentCollaboration, readAgentCollaborationRunBinding,
  reviseAgentCollaboration, saveAgentCollaboration, validateDeliveryExecution,
  type AgentCollaborationDefinition, type BoardLaunchRequest, type CollaborationDelivery, type DeliveryExecution,
} from '..';
import { validateAgentCollaboration } from '../editor';

const agents = [{ id: 'worker', agentType: 'assistant' }] as const;
const agentIds = new Set(agents.map(({ id }) => id));
const supported = { supportsForEach: true };
const batch = { mode: 'forEach', maxConcurrency: 4 } as const;
let root: string;
let directory: string;
let file: string;
let snapshot: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-delivery-'));
  directory = path.join(root, 'agent-collaborations');
  file = path.join(directory, 'flow.json');
  snapshot = path.join(directory, 'flow', 'versions', 'v1.json');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function delivery(id: string, dependsOn: string[]): CollaborationDelivery {
  return {
    id, dependsOn, title: id, agentId: 'worker', artifactName: id,
    ...(dependsOn.length ? {} : { externalInputs: ['图纸'] }),
    criteria: [{ id: 'review', check: 'human', description: '与输入对应' }],
    requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
  };
}

function draft(execution?: DeliveryExecution): AgentCollaborationDefinition {
  const model = delivery('model', ['source']);
  if (execution) model.execution = execution;
  return {
    id: 'flow', version: 1, status: 'draft', name: '建模', goal: '图纸建模', finalDeliverable: '模型',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    deliveries: [delivery('source', []), model],
    editorLayout: {
      schemaVersion: 1, viewport: { x: 10, y: -20, zoom: 0.8 },
      nodes: { source: { x: 120, y: 30 }, model: { x: -50, y: 60 } },
    },
  };
}

describe('ACB.7-C1 legacy definitions', () => {
  it.each([1, 4])('preserves layout, static plan and original version bytes with %i source(s)', async (count) => {
    const legacy = draft();
    for (let index = 1; index < count; index++) {
      const source = delivery(`source-${index}`, []);
      legacy.deliveries.push(source);
      legacy.deliveries[1]!.dependsOn.push(source.id);
    }
    legacy.status = 'published';
    const bytes = JSON.stringify(legacy);
    await mkdir(path.dirname(snapshot), { recursive: true });
    await writeFile(snapshot, bytes);
    await writeFile(file, bytes);
    const expected = buildAgentCollaborationExecutionPlan(legacy, agents);
    expect(expected.levels.map((level) => level.length)).toEqual([count, 1]);
    for (const step of expected.levels.flat()) { expect(step).not.toHaveProperty('execution'); }
    const runDirectory = getAgentCollaborationRunDirectory('flow', 'old-run', root);
    const binding = {
      runId: 'old-run', scope: { kind: 'agent-collaboration', definitionId: 'flow' },
      preparedAt: legacy.createdAt, definitionVersion: 1, plan: expected,
    };
    await mkdir(runDirectory, { recursive: true });
    await writeFile(path.join(runDirectory, 'binding.json'), JSON.stringify(binding));
    expect(await readAgentCollaborationRunBinding('flow', 'old-run', root)).toEqual(binding);
    // Reordering keys in a historical binding must not invalidate it.
    const serialized = JSON.stringify(binding, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse()) : value);
    await writeFile(path.join(runDirectory, 'binding.json'), serialized);
    const revision = await reviseAgentCollaboration('flow', root);
    await saveAgentCollaboration(revision, root);
    const next = await publishAgentCollaboration('flow', root, agentIds);
    expect(next.editorLayout).toEqual(legacy.editorLayout);
    expect(next.deliveries).toStrictEqual(legacy.deliveries);
    expect(buildAgentCollaborationExecutionPlan(next, agents)).toEqual({ ...expected, definitionVersion: 2 });
    expect(await readFile(file, 'utf8')).not.toContain('"execution"');
    expect(await readFile(snapshot, 'utf8')).toBe(bytes);
    expect(await readAgentCollaborationRunBinding('flow', 'old-run', root)).toEqual(binding);
    expect(await readFile(path.join(runDirectory, 'binding.json'), 'utf8')).toBe(serialized);
  });
});

function boardRequest(version: number): BoardLaunchRequest {
  const forged = {
    requestId: randomUUID(), definitionId: 'flow', version, message: '请并发 99 个任务',
    execution: { mode: 'forEach', maxConcurrency: 99 }, maxConcurrency: 99,
    ...supported, capabilities: supported,
  };
  return forged;
}

function bindingFile(runId: string): string {
  return path.join(getAgentCollaborationRunDirectory('flow', runId, root), 'binding.json');
}

describe('ACB.7-C4 frozen execution plans', () => {
  it('keeps versions independent across ordinary runs, board launches and read-only recovery', async () => {
    await saveAgentCollaboration(draft(batch), root);
    const published = await publishAgentCollaboration('flow', root, agentIds, supported);
    const plan = buildAgentCollaborationExecutionPlan(published, agents, supported);
    const original = published.deliveries[1]!.execution!;
    expect(plan.levels[1]![0]!.execution).not.toBe(original);
    if (original.mode === 'forEach') { original.maxConcurrency = 99; }
    expect(plan.levels[1]![0]!.execution).toStrictEqual(batch);
    const first = await prepareAgentCollaborationRun('flow', 1, root, agents, supported);
    const request = boardRequest(1);
    expect(normalizeBoardRequest(request)).toStrictEqual({
      definitionId: 'flow', version: 1, requestId: request.requestId, message: request.message,
    });
    const board = await prepareBoardRunBinding(request, root, agents, supported);
    const versionOne = await readFile(snapshot, 'utf8');
    const revision = await reviseAgentCollaboration('flow', root);
    revision.deliveries[1]!.execution = { ...batch, maxConcurrency: 2 };
    await saveAgentCollaboration(revision, root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    const next = await prepareAgentCollaborationRun('flow', 2, root, agents, supported);
    const secondBoard = await prepareBoardRunBinding(boardRequest(2), root, agents, supported);

    for (const binding of [first, board.binding, next, secondBoard.binding]) {
      const { runId, definitionVersion: version } = binding;
      const preview = await getPublishedAgentCollaborationExecutionPlan('flow', version, root, agents);
      expect(preview.levels[0]![0]).not.toHaveProperty('execution');
      expect(preview.levels[1]![0]!.execution).toStrictEqual({ ...batch, maxConcurrency: version === 1 ? 4 : 2 });
      expect(binding.plan).toEqual(preview);
      expect(await readAgentCollaborationRunBinding('flow', runId, root)).toEqual(binding);
      expect(await readFile(bindingFile(runId), 'utf8')).not.toContain('supportsForEach');
    }
    expect(board.binding.boardRequest).toStrictEqual({ requestId: request.requestId, message: request.message });
    const replay = { ...request, maxConcurrency: 10 };
    expect(await prepareBoardRunBinding(replay, root, [], supported))
      .toEqual({ binding: board.binding, replayed: true });
    expect(await readFile(snapshot, 'utf8')).toBe(versionOne);
  });

  it('checks the entire frozen plan against the original publication, including mode and limit', async () => {
    await saveAgentCollaboration(draft(batch), root);
    const published = await publishAgentCollaboration('flow', root, agentIds, supported);
    const { runId } = await prepareAgentCollaborationRun('flow', 1, root, agents, supported);
    const file = bindingFile(runId);
    const original = await readFile(file, 'utf8');
    for (const execution of [undefined, null, { mode: 'once' }, { ...batch, maxConcurrency: 2 }, { mode: 'broken' }]) {
      await writeFile(file, JSON.stringify(JSON.parse(original), (key, value: unknown) =>
        key === 'execution' ? execution : value));
      await expect(readAgentCollaborationRunBinding('flow', runId, root)).rejects.toThrow('deliveries[1].execution');
    }
    await writeFile(file, original);
    const model = published.deliveries[1]!;
    model.execution = { ...batch, maxConcurrency: 2 };
    await writeFile(snapshot, JSON.stringify(published));
    await expect(readAgentCollaborationRunBinding('flow', runId, root)).rejects.toThrow('与已发布契约不一致');
    Object.assign(model, { execution: { ...batch, maxConcurrency: '4' } });
    await writeFile(snapshot, JSON.stringify(published));
    await expect(readAgentCollaborationRunBinding('flow', runId, root)).rejects.toMatchObject({
      issues: [{ path: 'deliveries[1].execution.maxConcurrency' }],
    });
    expect(await readFile(file, 'utf8')).toBe(original);
  });
});

describe('ACB.7-C5 serial item execution', () => {
  it('preserves a single forEach step at limit one and removes the limit only on a new once version', async () => {
    const serial = { ...batch, maxConcurrency: 1 };
    await saveAgentCollaboration(draft(serial), root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    const first = await prepareAgentCollaborationRun('flow', 1, root, agents, supported);
    const revision = await reviseAgentCollaboration('flow', root);
    revision.deliveries[1]!.execution = { mode: 'once' };
    await saveAgentCollaboration(revision, root);
    await publishAgentCollaboration('flow', root, agentIds);
    const next = await prepareBoardRunBinding(boardRequest(2), root, agents);
    expect(first.plan.levels.flat().map(step => step.execution)).toStrictEqual([undefined, serial]);
    expect(next.binding.plan.levels.flat().map(step => step.execution)).toStrictEqual([undefined, { mode: 'once' }]);
    expect(await readAgentCollaborationRunBinding('flow', first.runId, root)).toEqual(first);
  });
});

describe('ACB.7-C3 execution settings', () => {
  const invalid: [unknown, string][] = [
    [null, 'mode'], [false, 'mode'], ['once', 'mode'], [[], 'mode'], [{}, 'mode'],
    [{ mode: 'parallel' }, 'mode'], [{ mode: null }, 'mode'],
    [{ mode: 'once', maxConcurrency: 1 }, 'maxConcurrency'],
    [{ mode: 'once', maxConcurrency: null }, 'maxConcurrency'],
    [{ mode: 'once', timeout: 2 }, 'timeout'], [{ ...batch, supportsForEach: true }, 'supportsForEach'],
    [{ mode: 'forEach' }, 'maxConcurrency'],
  ];
  for (const maxConcurrency of [null, '', '4', 0, -1, 1.5, true, [], {}, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    invalid.push([{ mode: 'forEach', maxConcurrency }, 'maxConcurrency']);
  }

  it.each(invalid)('rejects %j at execution.%s in the editor, save and independent publish paths', async (value, field) => {
    const original = await saveAgentCollaboration(draft(), root);
    const input = draft();
    Object.assign(input.deliveries[1]!, { execution: value });
    const issues = validateAgentCollaboration(input, agentIds, supported);
    expect(issues).toEqual([{ path: `deliveries[1].execution.${field}`, message: expect.any(String) }]);
    const error = { name: AgentCollaborationValidationError.name, issues };
    await expect(saveAgentCollaboration(input, root)).rejects.toMatchObject(error);
    expect(await getAgentCollaboration('flow', root)).toEqual(original);

    // Simulate bypassing save via an old writer. Publication must inspect disk again.
    const damaged = JSON.stringify(input);
    await writeFile(file, damaged);
    await expect(getAgentCollaboration('flow', root)).rejects.toMatchObject(error);
    await expect(publishAgentCollaboration('flow', root, agentIds, supported)).rejects.toMatchObject(error);
    expect(await readFile(file, 'utf8')).toBe(damaged);
    expect(await readdir(directory)).toEqual(['flow.json']);
  });

  it.each([
    { parents: [] }, { parents: ['source', 'other'] }, { parents: ['source', 'source'] },
    { parents: ['missing'] }, { parents: ['model'] }, { parents: ['other'], cycle: true },
  ])('allows unfinished draft edges but rejects invalid sources $parents on publish', async ({ parents, cycle }) => {
    const input = draft(batch);
    input.deliveries.push(delivery('other', cycle ? ['model'] : []));
    input.deliveries[1]!.dependsOn = parents;
    await saveAgentCollaboration(input, root);
    expect((await getAgentCollaboration('flow', root))?.deliveries[1]).toEqual(input.deliveries[1]);
    await expect(publishAgentCollaboration('flow', root, agentIds, supported)).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ path: 'deliveries[1].dependsOn' })]),
    });
    expect(await readdir(directory)).toEqual(['flow.json']);
    input.deliveries[1]!.dependsOn = ['source'];
    await saveAgentCollaboration(input, root);
    expect((await publishAgentCollaboration('flow', root, agentIds, supported)).version).toBe(1);
  });

  it.each([1, 4, Number.MAX_SAFE_INTEGER])('persists an explicit limit of %i independently of the caller', async (limit) => {
    const input = draft({ ...batch, maxConcurrency: limit });
    const pending = saveAgentCollaboration(input, root);
    input.deliveries[1]!.execution = { mode: 'once' };
    const saved = await pending;
    expect(saved.deliveries[1]?.execution).toEqual({ ...batch, maxConcurrency: limit });
    expect(saved.deliveries[0]).not.toHaveProperty('execution');
    expect((await listAgentCollaborations(root))[0]).toEqual(saved);
    const published = await publishAgentCollaboration('flow', root, agentIds, supported);
    expect(await getPublishedAgentCollaboration('flow', 1, root)).toEqual(published);
    expect(published.deliveries).toEqual(saved.deliveries);
    expect(published.editorLayout).toEqual(input.editorLayout);
  });

  it('rejects corrupt snapshots with the delivery field and leaves the source untouched', async () => {
    await saveAgentCollaboration({ ...draft(), id: 'intact' }, root);
    await publishAgentCollaboration('intact', root, agentIds);
    await saveAgentCollaboration(draft(batch), root);
    const published = await publishAgentCollaboration('flow', root, agentIds, supported);
    for (const [patch, field] of [
      [{ execution: { ...batch, maxConcurrency: '9' } }, 'execution.maxConcurrency'],
      [{ execution: { mode: 'unknown' } }, 'execution.mode'],
      [{ dependsOn: [] }, 'dependsOn'], [{ dependsOn: 'source' }, 'dependsOn'],
    ] as const) {
      const damaged = JSON.stringify({ ...published, deliveries: [published.deliveries[0], { ...published.deliveries[1], ...patch }] });
      await writeFile(snapshot, damaged);
      await expect(getPublishedAgentCollaboration('flow', 1, root)).rejects.toMatchObject({
        issues: [{ path: `deliveries[1].${field}` }],
      });
      expect((await listLaunchableAgentCollaborations(root, agents)).map(({ id }) => id)).toEqual(['intact']);
      expect(await readFile(snapshot, 'utf8')).toBe(damaged);
    }
  });
});

describe('ACB.7-C6 host capability', () => {
  const unsupported = {
    name: AgentCollaborationValidationError.name,
    issues: [{ path: 'deliveries[1].execution.mode', message: '当前运行端暂不支持按需并发' }],
  };

  it('refuses unsupported starts before writing any reservation or run, even with forged request flags', async () => {
    await saveAgentCollaboration(draft(batch), root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    const request = boardRequest(1);
    await expect(prepareAgentCollaborationRun('flow', 1, root, agents)).rejects.toMatchObject(unsupported);
    await expect(prepareBoardRunBinding(request, root, agents)).rejects.toMatchObject(unsupported);
    expect(await readdir(path.join(directory, 'flow'))).toEqual(['versions']);
    expect(await readdir(directory)).not.toContain('.board-requests');
    expect(await listLaunchableAgentCollaborations(root, agents)).toEqual([]);
    expect(await listLaunchableAgentCollaborations(root, agents, supported)).toMatchObject([{ id: 'flow', version: 1 }]);
  });

  it('keeps the prior static version launchable when a newer version needs an unavailable capability', async () => {
    await saveAgentCollaboration(draft(), root);
    await publishAgentCollaboration('flow', root, agentIds);
    const revision = await reviseAgentCollaboration('flow', root);
    revision.deliveries[1]!.execution = batch;
    await saveAgentCollaboration(revision, root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    expect(await listLaunchableAgentCollaborations(root, agents)).toMatchObject([{ version: 1 }]);
    expect(await listLaunchableAgentCollaborations(root, agents, supported)).toMatchObject([{ version: 2 }]);
    const { binding } = await prepareBoardRunBinding(boardRequest(1), root, agents);
    for (const step of binding.plan.levels.flat()) { expect(step).not.toHaveProperty('execution'); }
  });

  it('gates both board replay and interrupted reservation recovery without blocking historical reads', async () => {
    await saveAgentCollaboration(draft(batch), root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    const request = boardRequest(1);
    const { binding } = await prepareBoardRunBinding(request, root, agents, supported);
    const index = path.join(directory, '.board-requests', `${request.requestId}.json`);
    const original = await readFile(index, 'utf8');
    await expect(prepareBoardRunBinding(request, root, agents)).rejects.toMatchObject(unsupported);
    expect(await readAgentCollaborationRunBinding('flow', binding.runId, root)).toEqual(binding);
    await rm(bindingFile(binding.runId));
    await expect(prepareBoardRunBinding(request, root, agents)).rejects.toMatchObject(unsupported);
    await expect(readFile(bindingFile(binding.runId))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(index, 'utf8')).toBe(original);
  });

  it.each([{ id: 'other' }, { version: 2 }, { status: 'draft' }])('refuses a misfiled publication %j', async (patch) => {
    await saveAgentCollaboration(draft(), root);
    const published = await publishAgentCollaboration('flow', root, agentIds);
    await writeFile(snapshot, JSON.stringify({ ...published, ...patch }));
    await expect(getPublishedAgentCollaborationExecutionPlan('flow', 1, root, agents)).rejects.toThrow();
    await expect(prepareAgentCollaborationRun('flow', 1, root, agents)).rejects.toThrow();
    await expect(prepareBoardRunBinding(boardRequest(1), root, agents)).rejects.toThrow();
    expect(await readdir(path.join(directory, 'flow'))).toEqual(['versions']);
    expect(await readdir(directory)).not.toContain('.board-requests');
  });

  it('keeps forged capabilities out of drafts and refuses publication before creating a version', async () => {
    const input = { ...draft(batch), ...supported, capabilities: supported };
    Object.assign(input.deliveries[1]!, { ...supported, capabilities: supported });
    const saved = await saveAgentCollaboration(input, root);
    expect(await readFile(file, 'utf8')).not.toContain('supportsForEach');
    const forged = JSON.stringify({ ...saved, ...supported, capabilities: supported });
    await writeFile(file, forged);
    const issues = [{ path: 'deliveries[1].execution.mode', message: '当前运行端暂不支持按需并发' }];
    expect(validateAgentCollaboration(input, agentIds)).toEqual(issues);
    expect(validateDeliveryExecution(batch, 1, { supportsForEach: false })).toEqual(issues);
    await expect(publishAgentCollaboration('flow', root, agentIds)).rejects.toMatchObject({
      name: AgentCollaborationValidationError.name, issues,
    });
    expect(await readFile(file, 'utf8')).toBe(forged);
    expect(await readdir(directory)).toEqual(['flow.json']);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    expect(await readFile(snapshot, 'utf8')).not.toContain('supportsForEach');
  });

  it('keeps a supported version readable and lets an older host publish an explicit once revision', async () => {
    await saveAgentCollaboration(draft(batch), root);
    await publishAgentCollaboration('flow', root, agentIds, supported);
    const original = await readFile(snapshot, 'utf8');
    const revision = await reviseAgentCollaboration('flow', root);
    expect(revision.deliveries[1]?.execution).toEqual(batch);
    revision.deliveries[1]!.execution = { mode: 'once' };
    await saveAgentCollaboration(revision, root);
    const next = await publishAgentCollaboration('flow', root, agentIds);
    expect(next.deliveries[1]?.execution).toStrictEqual({ mode: 'once' });
    expect((await getPublishedAgentCollaboration('flow', 1, root))?.deliveries[1]?.execution).toEqual(batch);
    expect(await readFile(snapshot, 'utf8')).toBe(original);
  });
});
