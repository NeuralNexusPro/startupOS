import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, publishAgentCollaboration, saveAgentCollaboration } from '../../../../lib/features/agent-collaboration';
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
    let now = new Date('2026-12-10T00:00:00Z');
    const store = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root, { clock: () => now });
    const first = await store.createStandaloneRunLedger('collab-one', binding.runId);
    expect(first.status).toBe('prepared');
    expect(first.workItems[1]?.dependsOn).toEqual([`${binding.runId}:research`]);
    expect(await store.createStandaloneRunLedger('collab-one', binding.runId)).toEqual(first);
    const research = first.workItems[0]!;
    const plan = first.workItems[1]!;
    const claim = { definitionId: 'collab-one', runId: binding.runId, workItemId: research.id,
      operationId: 'claim-research', payloadHash: 'sha256:research', expectedRunRevision: 0,
      expectedWorkItemRevision: 0, leaseMs: 1000 };
    await expect(store.claimStandaloneWorkItem({ ...claim, workItemId: plan.id, operationId: 'claim-plan' }))
      .rejects.toThrow('上游交付尚未验收通过');
    const claimed = await store.claimStandaloneWorkItem(claim);
    expect(claimed.workItems[0]).toMatchObject({ status: 'running', revision: 1, claimOperationId: 'claim-research' });
    expect(await store.claimStandaloneWorkItem(claim)).toEqual(claimed);
    await expect(store.claimStandaloneWorkItem({ ...claim, payloadHash: 'different' }))
      .rejects.toThrow('操作 ID 与已有请求冲突');
    now = new Date('2026-12-10T00:00:02Z');
    const retried = await store.claimStandaloneWorkItem({ ...claim, operationId: 'claim-retry',
      expectedRunRevision: 1, expectedWorkItemRevision: 1 });
    expect(retried.revision).toBe(2);
    const submitted = await store.submitStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: research.id, claimOperationId: 'claim-retry', operationId: 'submit-research',
      payloadHash: 'sha256:research-output', evidenceText: '研究结论与依据',
      expectedRunRevision: 2, expectedWorkItemRevision: 2 });
    expect(submitted.workItems[0]?.status).toBe('waiting_hitl');
    await expect(store.claimStandaloneWorkItem({ ...claim, workItemId: plan.id, operationId: 'claim-plan',
      expectedRunRevision: 3 })).rejects.toThrow('上游交付尚未验收通过');
    await expect(store.decideStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: research.id, operationId: 'approve-research', payloadHash: 'sha256:approval',
      approverName: '其他人', decision: 'approve', expectedRunRevision: 3, expectedWorkItemRevision: 3 }))
      .rejects.toThrow('不是指定审批人');
    const rejected = await store.decideStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: research.id, operationId: 'reject-research', payloadHash: 'sha256:rejection',
      approverName: '用户', decision: 'reject', note: '请补充依据',
      expectedRunRevision: 3, expectedWorkItemRevision: 3 });
    expect(rejected.workItems[0]).toMatchObject({ status: 'revision', approvalReceipt: { decision: 'reject' } });
    await expect(store.claimStandaloneWorkItem({ ...claim, workItemId: plan.id,
      operationId: 'claim-plan', expectedRunRevision: 4 }))
      .rejects.toThrow('上游交付尚未验收通过');
    const researchRetry = await store.claimStandaloneWorkItem({ ...claim, operationId: 'claim-after-reject',
      expectedRunRevision: 4, expectedWorkItemRevision: 4 });
    expect(researchRetry.workItems[0]?.status).toBe('running');
    const resubmitted = await store.submitStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: research.id, claimOperationId: 'claim-after-reject', operationId: 'submit-after-reject',
      payloadHash: 'sha256:revised-research', evidenceText: '补充了依据的研究结论',
      expectedRunRevision: 5, expectedWorkItemRevision: 5 });
    expect(resubmitted.workItems[0]?.status).toBe('waiting_hitl');
    const approval = { definitionId: 'collab-one', runId: binding.runId,
      workItemId: research.id, operationId: 'approve-research', payloadHash: 'sha256:approval',
      approverName: '用户', decision: 'approve' as const, expectedRunRevision: 6, expectedWorkItemRevision: 6 };
    const approved = await store.decideStandaloneDelivery(approval);
    expect(approved.workItems[0]?.status).toBe('completed');
    expect(await store.decideStandaloneDelivery(approval)).toEqual(approved);
    await expect(store.decideStandaloneDelivery({ ...approval, decision: 'revise' }))
      .rejects.toThrow('操作 ID 与已有请求冲突');
    const downstream = await store.claimStandaloneWorkItem({ ...claim, workItemId: plan.id,
      operationId: 'claim-plan', expectedRunRevision: 7, expectedWorkItemRevision: 0 });
    expect(downstream.workItems[1]?.status).toBe('running');
    const missing = await store.submitStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: plan.id, claimOperationId: 'claim-plan', operationId: 'submit-plan-missing',
      payloadHash: 'sha256:missing', expectedRunRevision: 8, expectedWorkItemRevision: 1 });
    expect(missing.workItems[1]).toMatchObject({ status: 'revision', machineReceipt: { status: 'rework' } });
    const planRetry = await store.claimStandaloneWorkItem({ ...claim, workItemId: plan.id,
      operationId: 'claim-plan-retry', expectedRunRevision: 9, expectedWorkItemRevision: 2 });
    expect(planRetry.workItems[1]?.status).toBe('running');
    const artifactRoot = path.join(getAgentCollaborationRunDirectory('collab-one', binding.runId, root), 'artifacts');
    mkdirSync(artifactRoot, { recursive: true });
    writeFileSync(path.join(artifactRoot, 'plan.md'), '# 发布方案');
    const submitPlan = { definitionId: 'collab-one', runId: binding.runId,
      workItemId: plan.id, claimOperationId: 'claim-plan-retry', operationId: 'submit-plan',
      payloadHash: 'sha256:plan-output', expectedRunRevision: 10, expectedWorkItemRevision: 3 };
    const completed = await store.submitStandaloneDelivery(submitPlan);
    expect(completed.status).toBe('completed');
    expect(completed.workItems.map((item) => item.status)).toEqual(['completed', 'completed']);
    expect(await store.submitStandaloneDelivery(submitPlan)).toEqual(completed);
    await expect(store.submitStandaloneDelivery({ ...submitPlan, payloadHash: 'different' }))
      .rejects.toThrow('操作 ID 与已有请求冲突');
    const restarted = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    expect(await restarted.inspectStandaloneRun('collab-one', binding.runId)).toEqual(completed);
    const ledgerPath = resolveCollaborationRunLedgerPath(root, binding.scope, binding.runId);
    expect(ledgerPath).not.toContain(`${path.sep}projects${path.sep}`);
    const tampered = JSON.parse(readFileSync(ledgerPath, 'utf8')) as typeof first;
    writeFileSync(ledgerPath, JSON.stringify({ ...tampered, definitionVersion: 2 }));
    await expect(restarted.inspectStandaloneRun('collab-one', binding.runId)).rejects.toThrow('不一致');
  });
});
