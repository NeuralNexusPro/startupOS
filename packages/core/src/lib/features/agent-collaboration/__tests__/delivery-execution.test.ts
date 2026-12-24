// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AgentCollaborationValidationError, buildAgentCollaborationExecutionPlan, getAgentCollaboration,
  getAgentCollaborationRunDirectory, getPublishedAgentCollaboration, listAgentCollaborations,
  listLaunchableAgentCollaborations, publishAgentCollaboration, readAgentCollaborationRunBinding,
  reviseAgentCollaboration, saveAgentCollaboration, validateDeliveryExecution,
  type AgentCollaborationDefinition, type CollaborationDelivery, type DeliveryExecution,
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
    const runDirectory = getAgentCollaborationRunDirectory('flow', 'old-run', root);
    const binding = {
      runId: 'old-run', scope: { kind: 'agent-collaboration', definitionId: 'flow' },
      preparedAt: legacy.createdAt, definitionVersion: 1, plan: expected,
    };
    await mkdir(runDirectory, { recursive: true });
    await writeFile(path.join(runDirectory, 'binding.json'), JSON.stringify(binding));
    const revision = await reviseAgentCollaboration('flow', root);
    await saveAgentCollaboration(revision, root);
    const next = await publishAgentCollaboration('flow', root, agentIds);
    expect(next.editorLayout).toEqual(legacy.editorLayout);
    expect(next.deliveries).toStrictEqual(legacy.deliveries);
    expect(buildAgentCollaborationExecutionPlan(next, agents)).toEqual({ ...expected, definitionVersion: 2 });
    expect(await readFile(file, 'utf8')).not.toContain('"execution"');
    expect(await readFile(snapshot, 'utf8')).toBe(bytes);
    expect(await readAgentCollaborationRunBinding('flow', 'old-run', root)).toEqual(binding);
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
