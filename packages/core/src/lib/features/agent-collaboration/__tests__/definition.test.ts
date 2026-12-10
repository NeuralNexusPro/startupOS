import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { AgentCollaborationValidationError, getAgentCollaboration, getPublishedAgentCollaboration, listAgentCollaborations, publishAgentCollaboration, reviseAgentCollaboration, saveAgentCollaboration, validateAgentCollaboration } from '../definition';
import { buildAgentCollaborationExecutionPlan, getPublishedAgentCollaborationExecutionPlan } from '../execution-plan';
import { getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, readAgentCollaborationRunBinding } from '../run-binding';
import type { AgentCollaborationDefinition } from '../types';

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
