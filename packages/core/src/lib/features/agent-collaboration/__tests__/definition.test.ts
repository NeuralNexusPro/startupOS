import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AgentCollaborationValidationError, getAgentCollaboration, getPublishedAgentCollaboration, listAgentCollaborations, publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration, validateAgentCollaboration } from '../definition';
import { buildAgentCollaborationExecutionPlan, getPublishedAgentCollaborationExecutionPlan } from '../execution-plan';
import { getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, readAgentCollaborationRunBinding } from '../run-binding';
import { connectionError, cycleIds, parseCollaborationFlow, removeDelivery } from '../editor';
import type { AgentCollaborationDefinition, CollaborationEditorLayout } from '../types';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function root(): string { const value = mkdtempSync(path.join(os.tmpdir(), 'originos-acb-')); roots.push(value); return value; }
function definition(): AgentCollaborationDefinition {
  return {
    id: 'collab-one', name: '发布准备', goal: '准备发布', finalDeliverable: '发布方案',
    deliveries: [
      { id: 'research', agentId: 'agent-a', title: '研究', artifactName: '调研报告', externalInputs: ['用户提供的需求'], criteria: [{ id: 'c1', check: 'human', description: '结论可追溯' }], dependsOn: [], requiresHitl: true, approverName: '用户', notificationConnectorIds: [] },
      { id: 'plan', agentId: 'agent-b', title: '规划', artifactName: '发布方案', artifactPath: 'plans/release.md', criteria: [{ id: 'c2', check: 'artifact_exists', description: '方案文件存在' }], dependsOn: ['research'], requiresHitl: false, notificationConnectorIds: [] },
    ], version: 1, status: 'draft', createdAt: '', updatedAt: '',
  };
}

describe('agent collaboration definition', () => {
  it('requires HITL for a human criterion and rejects circular handoffs', () => {
    const value = definition();
    value.deliveries[0]!.requiresHitl = false;
    value.deliveries[0]!.dependsOn = ['plan'];
    const issues = validateAgentCollaboration(value, new Set(['agent-a', 'agent-b']));
    expect(issues.map((issue) => issue.path)).toContain('deliveries[0].requiresHitl');
    expect(issues).toContainEqual({ path: 'deliveries', message: '交付依赖不能形成循环' });
  });

  it('requires a source for entry work and a safe path for file checks', () => {
    const value = definition();
    value.deliveries[0]!.externalInputs = [];
    value.deliveries[1]!.artifactPath = '../secret.md';
    const issues = validateAgentCollaboration(value, new Set(['agent-a', 'agent-b']));
    expect(issues.map((issue) => issue.path)).toContain('deliveries[0].externalInputs');
    expect(issues.map((issue) => issue.path)).toContain('deliveries[1].artifactPath');
  });

  it('rejects invalid published snapshot identifiers', async () => {
    await expect(getPublishedAgentCollaboration('../escape', 1, root())).rejects.toThrow('协作 ID 无效');
  });

  it('persists a valid collaboration independently of project data', async () => {
    const dataRoot = root();
    const value = definition();
    const saved = await saveAgentCollaboration(value, dataRoot);
    expect(saved.version).toBe(1);
    expect((await getAgentCollaboration(saved.id, dataRoot))?.deliveries[1]?.dependsOn).toEqual(['research']);
    expect((await listAgentCollaborations(dataRoot)).map((entry) => entry.id)).toEqual(['collab-one']);
  });

  it('allows an incomplete draft to be resumed before publication', async () => {
    const dataRoot = root();
    const value = definition();
    value.deliveries = [];
    const saved = await saveAgentCollaboration(value, dataRoot);
    expect((await getAgentCollaboration(saved.id, dataRoot))?.deliveries).toEqual([]);
  });

  it('returns field paths when an incomplete draft cannot be published', async () => {
    const dataRoot = root();
    const value = definition();
    value.deliveries[0]!.approverName = '';
    await saveAgentCollaboration(value, dataRoot);
    await expect(publishAgentCollaboration('collab-one', dataRoot, new Set(['agent-a', 'agent-b'])))
      .rejects.toMatchObject<AgentCollaborationValidationError>({
        name: 'AgentCollaborationValidationError',
        issues: [{ path: 'deliveries[0].approverName', message: '请指定审批人' }],
      });
  });

  it('locks a published version while a revised draft remains editable', async () => {
    const dataRoot = root();
    const agents = new Set(['agent-a', 'agent-b']);
    await saveAgentCollaboration(definition(), dataRoot);
    const published = await publishAgentCollaboration('collab-one', dataRoot, agents);
    expect(published.status).toBe('published');
    await expect(saveAgentCollaboration({ ...definition(), name: '覆盖' }, dataRoot)).rejects.toThrow('不可覆盖');
    const draft = await reviseAgentCollaboration('collab-one', dataRoot);
    expect(draft.version).toBe(2);
    await saveAgentCollaboration({ ...draft, name: '第二版' }, dataRoot);
    expect((await getPublishedAgentCollaboration('collab-one', 1, dataRoot))?.name).toBe('发布准备');
    expect((await getAgentCollaboration('collab-one', dataRoot))?.name).toBe('第二版');
    await expect(saveAgentCollaboration({ ...definition(), status: 'published' }, dataRoot)).rejects.toThrow('只能通过发布');
  });

  it('resolves delivery order from the published snapshot and rejects unsupported agents', () => {
    const value = { ...definition(), status: 'published' as const };
    const agents = [{ id: 'agent-a', agentType: 'role-agent' as const }, { id: 'agent-b', agentType: 'assistant' as const }];
    const plan = buildAgentCollaborationExecutionPlan(value, agents);
    expect(plan.levels.map((level) => level.map((step) => step.deliveryId))).toEqual([['research'], ['plan']]);
    expect(plan.levels[1]?.[0]?.artifactPath).toBe('plans/release.md');
    expect(() => buildAgentCollaborationExecutionPlan(value, [{ ...agents[0]!, agentType: 'unknown' }, agents[1]!]))
      .toThrow('Agent 类型不可运行');
  });

  it('prepares a standalone run from a locked version without creating project data', async () => {
    const dataRoot = root();
    const agents = [{ id: 'agent-a', agentType: 'role-agent' as const }, { id: 'agent-b', agentType: 'assistant' as const }];
    await saveAgentCollaboration(definition(), dataRoot);
    await publishAgentCollaboration('collab-one', dataRoot, new Set(agents.map((agent) => agent.id)));
    const binding = await prepareAgentCollaborationRun('collab-one', 1, dataRoot, agents);
    expect(binding.scope).toEqual({ kind: 'agent-collaboration', definitionId: 'collab-one' });
    expect(binding.plan.levels[1]?.[0]?.deliveryId).toBe('plan');
    expect(existsSync(getAgentCollaborationRunDirectory('collab-one', binding.runId, dataRoot))).toBe(true);
    expect(await readAgentCollaborationRunBinding('collab-one', binding.runId, dataRoot)).toEqual(binding);
    expect(existsSync(path.join(dataRoot, 'projects'))).toBe(false);
  });

  it('rejects a frozen binding whose delivery owner was changed after preparation', async () => {
    const dataRoot = root();
    const agents = [{ id: 'agent-a', agentType: 'role-agent' as const }, { id: 'agent-b', agentType: 'assistant' as const }];
    await saveAgentCollaboration(definition(), dataRoot);
    await publishAgentCollaboration('collab-one', dataRoot, new Set(agents.map((agent) => agent.id)));
    const binding = await prepareAgentCollaborationRun('collab-one', 1, dataRoot, agents);
    const modified = { ...binding, plan: { ...binding.plan, levels: binding.plan.levels.map((level, index) =>
      index === 0 ? level.map((step) => ({ ...step, agentId: 'agent-b' })) : level) } };
    writeFileSync(path.join(getAgentCollaborationRunDirectory('collab-one', binding.runId, dataRoot), 'binding.json'), JSON.stringify(modified));
    await expect(readAgentCollaborationRunBinding('collab-one', binding.runId, dataRoot))
      .rejects.toThrow('与已发布契约不一致');
  });

  it('previews only a published version and keeps its order after a draft revision', async () => {
    const dataRoot = root();
    const agents = [{ id: 'agent-a', agentType: 'role-agent' as const }, { id: 'agent-b', agentType: 'assistant' as const }];
    await saveAgentCollaboration(definition(), dataRoot);
    await expect(getPublishedAgentCollaborationExecutionPlan('collab-one', 1, dataRoot, agents))
      .rejects.toThrow('已发布的协作版本不存在');
    await publishAgentCollaboration('collab-one', dataRoot, new Set(agents.map((agent) => agent.id)));
    const revised = await reviseAgentCollaboration('collab-one', dataRoot);
    await saveAgentCollaboration({ ...revised, finalDeliverable: '修改后的目标' }, dataRoot);
    const plan = await getPublishedAgentCollaborationExecutionPlan('collab-one', 1, dataRoot, agents);
    expect(plan.finalDeliverable).toBe('发布方案');
    expect(plan.levels.map((level) => level.map((step) => step.deliveryId))).toEqual([['research'], ['plan']]);
    expect(existsSync(path.join(dataRoot, 'projects'))).toBe(false);
  });
});

describe('协作流文件', () => {
  it('快照和模板只保留工作流字段，导入后独立保存并保留布局、执行方式和助手引用', async () => {
    const dataRoot = root();
    const original = definition();
    original.deliveries[1]!.execution = { mode: 'forEach', maxConcurrency: 4 };
    original.deliveries[1]!.artifactDisplay = 'markdown';
    original.editorLayout = { schemaVersion: 1, viewport: { x: 8, y: 20, zoom: 1 }, nodes: { plan: { x: 4, y: 5 } } };
    await saveAgentCollaboration(original, dataRoot);
    const published = await publishAgentCollaboration(original.id, dataRoot, new Set(['agent-a', 'agent-b']), { supportsForEach: true });
    const { name, goal, finalDeliverable, deliveries, editorLayout } = published;
    const flow = parseCollaborationFlow({
      ...published, agents: [{ tools: ['private'] }], runs: [{}], supportsForEach: true,
      deliveries: deliveries.map(task => ({
        ...task, session: 'private', criteria: task.criteria.map(entry => ({ ...entry, evidence: 'private' })),
      })),
      editorLayout: { ...editorLayout, nodes: { ...editorLayout?.nodes, extra: { x: 5, y: 6 } } },
    });
    expect(flow).toEqual({ name, goal, finalDeliverable, deliveries, editorLayout });
    const copy = await saveAgentCollaboration({ ...parseCollaborationFlow(JSON.parse(JSON.stringify(flow))), status: 'draft' }, dataRoot);
    expect(copy.id).not.toBe(original.id);
    expect(copy).toMatchObject({ ...flow, status: 'draft', version: 1 });
    expect(await getAgentCollaboration(original.id, dataRoot)).toEqual(published);
    await expect(publishAgentCollaboration(copy.id, dataRoot, new Set(), { supportsForEach: true })).rejects.toThrow('所选 Agent 不存在');
  });

  it('可转移未连线的按需并发草稿，仍由发布检查要求清单来源', () => {
    const value = definition();
    value.deliveries[0]!.execution = { mode: 'forEach', maxConcurrency: 1 };
    expect(parseCollaborationFlow(value).deliveries).toEqual(value.deliveries);
    expect(validateAgentCollaboration(value, new Set(['agent-a', 'agent-b']), { supportsForEach: true }))
      .toContainEqual({ path: 'deliveries[0].dependsOn', message: '请为按需并发节点连接一个清单来源' });
  });

  it('拒绝错误结构、重复任务、断开的依赖、循环及无效并发配置', () => {
    const value = definition();
    const [a, b] = value.deliveries;
    expect(() => parseCollaborationFlow({ agentId: 'agent-a' })).toThrow('工作流格式无效');
    expect(() => parseCollaborationFlow({ ...value, deliveries: [a, a] })).toThrow('重复');
    expect(() => parseCollaborationFlow({ ...value, deliveries: [b] })).toThrow('依赖');
    expect(() => parseCollaborationFlow({ ...value, deliveries: [{ ...a, dependsOn: ['plan'] }, b] })).toThrow('循环');
    expect(() => parseCollaborationFlow({ ...value, deliveries: [a, { ...b, execution: { mode: 'forEach', maxConcurrency: 0 } }] }))
      .toThrow('maxConcurrency');
  });
});

describe('Flow delivery graph', () => {
  it('accepts fan-out and fan-in, refuses invalid links, and identifies the cycle without its downstream tasks', () => {
    const [a, b] = definition().deliveries;
    const c = { ...b!, id: 'summary', dependsOn: ['plan'] };
    const graph = [c, b!, a!];
    expect(connectionError(graph, 'research', 'summary')).toBeUndefined();
    expect(connectionError(graph, 'plan', 'summary')).toBeTruthy();
    expect(connectionError(graph, 'summary', 'summary')).toBeTruthy();
    expect(connectionError(graph, 'missing', 'summary')).toBeTruthy();
    expect(connectionError(graph, 'summary', 'research')).toContain('循环');
    expect(cycleIds(graph)).toEqual([]);
    a!.dependsOn.push('plan');
    expect(cycleIds(graph).sort()).toEqual(['plan', 'research']);
  });

  it('removes only incident links, leaving a restorable original and no implicit bypass', () => {
    const { deliveries } = definition();
    deliveries.push({ ...deliveries[1]!, id: 'summary', dependsOn: ['plan'] });
    const next = removeDelivery(deliveries, 'plan');
    expect(next.map(({ id, dependsOn }) => [id, dependsOn])).toEqual([['research', []], ['summary', []]]);
    expect(deliveries[2]?.dependsOn).toEqual(['plan']);
    expect(validateAgentCollaboration({ ...definition(), deliveries: next }, new Set(['agent-a', 'agent-b'])))
      .toContainEqual({ path: 'deliveries[1].externalInputs', message: '起始任务需要定义外部输入' });
  });

  it.each(['', '/absolute.md', '../escape.md', 'a/./b', 'a//b', 'a\\b', 'C:/plans/file'])('rejects unsafe path %s', (artifactPath) => {
    const value = definition();
    value.deliveries[1]!.artifactPath = artifactPath;
    expect(validateAgentCollaboration(value, new Set(['agent-a', 'agent-b'])))
      .toContainEqual({ path: 'deliveries[1].artifactPath', message: '自动检查需要安全的产物相对路径' });
  });

  it('rejects case-insensitive path collisions between outputs', () => {
    const value = definition();
    value.deliveries[0]!.criteria[0]!.check = 'artifact_exists';
    value.deliveries[0]!.artifactPath = 'Plans/Release.md';
    expect(validateAgentCollaboration(value, new Set(['agent-a', 'agent-b'])))
      .toContainEqual({ path: 'deliveries[1].artifactPath', message: '产物路径不能与其他交付任务重复' });
  });
});

describe('Flow layout persistence', () => {
  const layout: CollaborationEditorLayout = {
    schemaVersion: 1, viewport: { x: -40, y: 180, zoom: 0.7 },
    nodes: { research: { x: 500, y: -300 }, plan: { x: 50, y: 20 } },
  };

  it('carries layout through publication and revision, never using positions to order deliveries', async () => {
    const dataRoot = root();
    const agents = [{ id: 'agent-a', agentType: 'assistant' as const }, { id: 'agent-b', agentType: 'role-agent' as const }];
    const { id } = await saveAgentCollaboration({ ...definition(), editorLayout: layout }, dataRoot);
    await publishAgentCollaboration(id, dataRoot, new Set(agents.map((agent) => agent.id)));
    const draft = await reviseAgentCollaboration(id, dataRoot);
    expect(draft.editorLayout).toEqual(layout);
    await saveAgentCollaboration({ ...draft, editorLayout: { ...layout, nodes: {} } }, dataRoot);
    expect((await getPublishedAgentCollaboration(id, 1, dataRoot))?.editorLayout).toEqual(layout);
    const plan = await getPublishedAgentCollaborationExecutionPlan(id, 1, dataRoot, agents);
    expect(plan.levels.flat().map((step) => step.deliveryId)).toEqual(['research', 'plan']);
    expect(plan).not.toHaveProperty('editorLayout');
  });

  it('keeps surviving positions when an older client omits layout and removes a delivery', async () => {
    const dataRoot = root();
    await saveAgentCollaboration({ ...definition(), editorLayout: layout }, dataRoot);
    await saveAgentCollaboration({ ...definition(), deliveries: definition().deliveries.slice(0, 1) }, dataRoot);
    expect((await listAgentCollaborations(dataRoot))[0]?.editorLayout)
      .toEqual({ ...layout, nodes: { research: layout.nodes['research'] } });
  });

  it('filters invalid positions and ignores malformed stored viewports without rewriting the source', async () => {
    const dataRoot = root();
    const editorLayout = { ...layout, nodes: { ...layout.nodes, stale: { x: 0, y: 0 }, plan: { x: NaN, y: Infinity } } };
    const saved = await saveAgentCollaboration({ ...definition(), editorLayout }, dataRoot);
    expect(saved.editorLayout?.nodes).toEqual({ research: layout.nodes['research'] });
    const file = path.join(dataRoot, 'agent-collaborations', `${saved.id}.json`);
    const damaged = JSON.stringify({ ...saved, editorLayout: { ...layout, viewport: { ...layout.viewport, zoom: -2 } } });
    writeFileSync(file, damaged);
    const reopened = await getAgentCollaboration(saved.id, dataRoot);
    expect(reopened?.deliveries).toEqual(saved.deliveries);
    expect(reopened?.editorLayout).toBeUndefined();
    expect(readFileSync(file, 'utf8')).toBe(damaged);
  });
});

describe('交付物展示方式', () => {
  const ids = new Set(['agent-a', 'agent-b']);
  const agents = [...ids].map(id => ({ id, agentType: 'assistant' as const }));
  it.each([
    ['html', 'report.HTML'], ['html', 'report.htm'], ['markdown', 'readme.md'],
    ['markdown', 'readme.markdown'], ['default', 'file.bin'],
  ] as const)('发布、修订与重放冻结 %s / %s，旧节点不补字段', async (artifactDisplay, artifactPath) => {
    const dataRoot = root();
    const draft = definition();
    Object.assign(draft.deliveries[1]!, { artifactDisplay, artifactPath });
    await saveAgentCollaboration(draft, dataRoot);
    await publishAgentCollaboration(draft.id, dataRoot, ids);
    const run = await prepareAgentCollaborationRun(draft.id, 1, dataRoot, agents);
    expect(run.plan.levels[0]![0]).not.toHaveProperty('artifactDisplay');
    expect(run.plan.levels[1]![0]).toMatchObject({ artifactDisplay, artifactPath });
    const next = await reviseAgentCollaboration(draft.id, dataRoot);
    expect(next.deliveries[1]).toMatchObject({ artifactDisplay, artifactPath });
    Object.assign(next.deliveries[1]!, { artifactDisplay: 'default', artifactPath: 'other.txt' });
    await saveAgentCollaboration(next, dataRoot);
    await publishAgentCollaboration(draft.id, dataRoot, ids);
    expect(await readAgentCollaborationRunBinding(draft.id, run.runId, dataRoot)).toEqual(run);
    const bindingFile = path.join(getAgentCollaborationRunDirectory(draft.id, run.runId, dataRoot), 'binding.json');
    writeFileSync(bindingFile, JSON.stringify(run, (key, value) => key === 'artifactDisplay' ? undefined : value));
    await expect(readAgentCollaborationRunBinding(draft.id, run.runId, dataRoot)).rejects.toThrow('不一致');
  });

  it.each(['report.md', 'a.html?bad', 'report.html.exe', '', '../a.html', 'evidence/a.html',
    '.items/a.html', '.batch/a.html', 'a\0.html', 'https://example.org/a.html', 'a/../b.html', 'a\\b.html'])(
    '人工交付也校验路径与格式 %j', async artifactPath => {
      const dataRoot = root();
      const value = definition();
      Object.assign(value.deliveries[0]!, { artifactDisplay: 'html', artifactPath });
      const issues = validateAgentCollaboration(value, ids);
      expect(issues.some(issue => issue.path.startsWith('deliveries[0].artifact'))).toBe(true);
      await saveAgentCollaboration(value, dataRoot);
      await expect(publishAgentCollaboration(value.id, dataRoot, ids)).rejects.toThrow(AgentCollaborationValidationError);
    });

  it('拒绝未知值和路径修改后的格式冲突', async () => {
    const value = definition();
    Object.assign(value.deliveries[1]!, { artifactDisplay: 'auto' });
    await expect(saveAgentCollaboration(value, root())).rejects.toThrow('artifactDisplay');
    expect(validateAgentCollaboration(value, ids).map(x => x.path)).toContain('deliveries[1].artifactDisplay');
    Object.assign(value.deliveries[1]!, { artifactDisplay: 'markdown', artifactPath: 'other.html' });
    expect(validateAgentCollaboration(value, ids).map(x => x.path)).toContain('deliveries[1].artifactDisplay');
  });
});
