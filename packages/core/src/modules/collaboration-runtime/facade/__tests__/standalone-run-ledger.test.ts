import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { prepareAgentCollaborationRun, publishAgentCollaboration, saveAgentCollaboration } from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { CollaborationExecutionStore } from '../contract-execution';
import { resolveCollaborationRunLedgerPath } from '../contract-execution-ledger';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe('standalone run in collaboration execution store', () => {
  it('creates one durable prepared ledger from a published binding without a project', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-run-ledger-')); roots.push(root);
    await saveAgentCollaboration({
      id: 'collab-one', name: '发布协作', goal: '完成发布', finalDeliverable: '发布方案', status: 'draft',
      deliveries: [
        { id: 'research', agentId: 'agent-a', title: '研究', artifactName: '研究报告',
          externalInputs: ['用户目标'], criteria: [{ id: 'c1', check: 'human', description: '内容准确' }],
          dependsOn: [], requiresHitl: true, approverName: '用户', notificationConnectorIds: [] },
        { id: 'plan', agentId: 'agent-b', title: '规划', artifactName: '发布方案', artifactPath: 'plan.md',
          criteria: [{ id: 'c2', check: 'artifact_exists', description: '文件存在' }],
          dependsOn: ['research'], requiresHitl: false, notificationConnectorIds: [] },
      ],
    }, root);
    const agents = [{ id: 'agent-a', agentType: 'assistant' as const }, { id: 'agent-b', agentType: 'role-agent' as const }];
    await publishAgentCollaboration('collab-one', root, new Set(agents.map((agent) => agent.id)));
    const binding = await prepareAgentCollaborationRun('collab-one', 1, root, agents);
    const store = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    const first = await store.createStandaloneRunLedger('collab-one', binding.runId);
    expect(first.status).toBe('prepared');
    expect(first.workItems[1]?.dependsOn).toEqual([`${binding.runId}:research`]);
    expect(await store.createStandaloneRunLedger('collab-one', binding.runId)).toEqual(first);
    const restarted = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    expect(await restarted.inspectStandaloneRun('collab-one', binding.runId)).toEqual(first);
    const ledgerPath = resolveCollaborationRunLedgerPath(root, binding.scope, binding.runId);
    expect(ledgerPath).not.toContain(`${path.sep}projects${path.sep}`);
    const tampered = JSON.parse(readFileSync(ledgerPath, 'utf8')) as typeof first;
    writeFileSync(ledgerPath, JSON.stringify({ ...tampered, definitionVersion: 2 }));
    await expect(restarted.inspectStandaloneRun('collab-one', binding.runId)).rejects.toThrow('不一致');
  });
});
