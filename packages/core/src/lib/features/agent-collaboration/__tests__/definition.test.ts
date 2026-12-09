import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getAgentCollaboration, listAgentCollaborations, saveAgentCollaboration, validateAgentCollaboration } from '../definition';
import type { AgentCollaborationDefinition } from '../types';

const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
function root(): string { const value = mkdtempSync(path.join(os.tmpdir(), 'originos-acb-')); roots.push(value); return value; }
function definition(): AgentCollaborationDefinition {
  return {
    id: 'collab-one', name: '发布准备', goal: '准备发布', finalDeliverable: '发布方案',
    deliveries: [
      { id: 'research', agentId: 'agent-a', title: '研究', artifactName: '调研报告', criteria: [{ id: 'c1', check: 'human', description: '结论可追溯' }], dependsOn: [], requiresHitl: true, approverName: '用户', notificationConnectorIds: [] },
      { id: 'plan', agentId: 'agent-b', title: '规划', artifactName: '发布方案', criteria: [{ id: 'c2', check: 'artifact_exists', description: '方案文件存在' }], dependsOn: ['research'], requiresHitl: false, notificationConnectorIds: [] },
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

  it('persists a valid collaboration independently of project data', async () => {
    const dataRoot = root();
    const value = definition();
    const saved = await saveAgentCollaboration(value, dataRoot, new Set(['agent-a', 'agent-b']));
    expect(saved.version).toBe(1);
    expect((await getAgentCollaboration(saved.id, dataRoot))?.deliveries[1]?.dependsOn).toEqual(['research']);
    expect((await listAgentCollaborations(dataRoot)).map((entry) => entry.id)).toEqual(['collab-one']);
  });

  it('allows an incomplete draft to be resumed before publication', async () => {
    const dataRoot = root();
    const value = definition();
    value.deliveries = [];
    const saved = await saveAgentCollaboration(value, dataRoot, new Set());
    expect((await getAgentCollaboration(saved.id, dataRoot))?.deliveries).toEqual([]);
  });
});
