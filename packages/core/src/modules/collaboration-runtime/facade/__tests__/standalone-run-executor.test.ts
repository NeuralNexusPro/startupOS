import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { prepareAgentCollaborationRun, publishAgentCollaboration, saveAgentCollaboration } from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { NotificationManager, NotificationType } from '../../../../lib/integrations/pi-agent/notification-system';
import { CollaborationExecutionStore } from '../contract-execution';
import { executeStandaloneWorkItem, type StandaloneRunExecutionPorts } from '../standalone-run-executor';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

describe('standalone two-stage execution', () => {
  it('runs real Worker ports in delivery order and waits for HITL before downstream', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-executor-')); roots.push(root);
    const agents = [{ id: 'agent-a', agentType: 'assistant' as const }, { id: 'agent-b', agentType: 'role-agent' as const }];
    await saveAgentCollaboration({
      id: 'collab-one', name: '方案协作', goal: '完成方案', finalDeliverable: '方案', status: 'draft',
      deliveries: [
        { id: 'research', agentId: 'agent-a', title: '研究', artifactName: '研究报告', artifactPath: 'research.md',
          externalInputs: ['用户目标'], criteria: [
            { id: 'c1', check: 'artifact_exists', description: '文件存在' },
            { id: 'c2', check: 'human', description: '结论可信' },
          ], dependsOn: [], requiresHitl: true, approverName: '用户', notificationConnectorIds: [] },
        { id: 'plan', agentId: 'agent-b', title: '规划', artifactName: '方案', artifactPath: 'plan.md',
          criteria: [{ id: 'c3', check: 'artifact_exists', description: '文件存在' }],
          dependsOn: ['research'], requiresHitl: false, notificationConnectorIds: [] },
      ],
    }, root);
    await publishAgentCollaboration('collab-one', root, new Set(agents.map((agent) => agent.id)));
    const binding = await prepareAgentCollaborationRun('collab-one', 1, root, agents);
    const store = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    const initial = await store.createStandaloneRunLedger('collab-one', binding.runId);
    const executed: string[] = [];
    let planInputPath = '';
    let failFirstResearch = true;
    const ports: StandaloneRunExecutionPorts = {
      resolveIdentity: async (item) => ({ entryType: item.agentType === 'assistant' ? 'agent' : 'role-agent',
        entryId: item.assignedAgentId, agentBaseDir: root }),
      worker: { execute: async (request) => {
        executed.push(request.item.deliveryId);
        if (request.item.deliveryId === 'plan') planInputPath = request.upstreamArtifacts[0]?.path ?? '';
        if (request.item.deliveryId === 'research' && failFirstResearch) {
          failFirstResearch = false;
          throw new Error('模型暂不可用');
        }
        mkdirSync(request.artifactRoot, { recursive: true });
        writeFileSync(path.join(request.artifactRoot, request.item.artifactPath!), request.item.deliveryId);
        return { sessionId: `session-${request.item.deliveryId}`, evidenceText: `${request.item.deliveryId} 证据` };
      } },
    };
    const researchId = initial.workItems[0]!.id;
    const planId = initial.workItems[1]!.id;
    await expect(executeStandaloneWorkItem(store, { definitionId: 'collab-one', runId: binding.runId,
      workItemId: researchId, operationId: 'failed-research' }, root, ports)).rejects.toThrow('模型暂不可用');
    expect((await store.inspectStandaloneRun('collab-one', binding.runId)).workItems[0])
      .toMatchObject({ status: 'revision', failureReason: '模型暂不可用' });
    const research = await executeStandaloneWorkItem(store, { definitionId: 'collab-one', runId: binding.runId,
      workItemId: researchId, operationId: 'execute-research' }, root, ports);
    expect(research.workItems[0]).toMatchObject({ status: 'waiting_hitl', workerReceipt: { sessionId: 'session-research' } });
    const notificationManager = new NotificationManager(root);
    const hitlNotifications = await notificationManager.listNotifications();
    expect(hitlNotifications).toHaveLength(1);
    expect(hitlNotifications[0]).toMatchObject({ type: NotificationType.SYSTEM_MESSAGE,
      payload: { source: 'agent-collaboration', runId: binding.runId, workItemId: researchId } });
    const duplicateNotice = await notificationManager.createNotification(
      NotificationType.SYSTEM_MESSAGE, 'Agent 协作交付等待验收', '重复投递',
      { source: 'agent-collaboration' },
      { sessionId: binding.runId,
        idempotencyKey: `agent-collaboration:collab-one:${binding.runId}:${researchId}:execute-research` },
    );
    expect(duplicateNotice.id).toBe(hitlNotifications[0]!.id);
    expect(await notificationManager.listNotifications()).toHaveLength(1);
    expect(await store.readStandaloneEvidence('collab-one', binding.runId, researchId)).toBe('research 证据');
    await expect(executeStandaloneWorkItem(store, { definitionId: 'collab-one', runId: binding.runId,
      workItemId: planId, operationId: 'execute-plan' }, root, ports)).rejects.toThrow('上游交付尚未验收通过');
    expect(executed).toEqual(['research', 'research']);
    const approved = await store.decideStandaloneDelivery({ definitionId: 'collab-one', runId: binding.runId,
      workItemId: researchId, operationId: 'approve-research', payloadHash: 'approval',
      approverName: '用户', decision: 'approve', expectedRunRevision: research.revision,
      expectedWorkItemRevision: research.workItems[0]!.revision });
    const executePlan = { definitionId: 'collab-one', runId: binding.runId,
      workItemId: planId, operationId: 'execute-plan' };
    const [done, duplicate] = await Promise.all([
      executeStandaloneWorkItem(store, executePlan, root, ports),
      executeStandaloneWorkItem(store, executePlan, root, ports),
    ]);
    expect(duplicate).toEqual(done);
    expect(done.status).toBe('completed');
    expect(executed).toEqual(['research', 'research', 'plan']);
    expect(planInputPath).toBe(path.join(root, 'agent-collaborations', 'collab-one', 'runs', binding.runId, 'artifacts', 'research.md'));
    expect(approved.workItems[1]?.status).toBe('pending');
    const restarted = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    expect((await restarted.inspectStandaloneRun('collab-one', binding.runId)).status).toBe('completed');
    expect((await restarted.listStandaloneRuns('collab-one')).map((run) => run.runId)).toEqual([binding.runId]);
    writeFileSync(path.join(root, 'agent-collaborations', 'collab-one', 'runs', binding.runId,
      'artifacts', research.workItems[0]!.workerReceipt!.evidenceRef), '被篡改的证据');
    await expect(restarted.readStandaloneEvidence('collab-one', binding.runId, researchId))
      .rejects.toThrow('交付证据已变更');

    const oversizedBinding = await prepareAgentCollaborationRun('collab-one', 1, root, agents);
    const oversizedRun = await store.createStandaloneRunLedger('collab-one', oversizedBinding.runId);
    const oversizedResearch = oversizedRun.workItems[0]!;
    const oversizedPorts: StandaloneRunExecutionPorts = {
      resolveIdentity: ports.resolveIdentity,
      worker: { execute: async (request) => {
        mkdirSync(request.artifactRoot, { recursive: true });
        writeFileSync(path.join(request.artifactRoot, 'research.md'), '研究结论');
        return { sessionId: 'oversized-session', evidenceText: '证'.repeat(100_001) };
      } },
    };
    await expect(executeStandaloneWorkItem(store, {
      definitionId: 'collab-one', runId: oversizedBinding.runId,
      workItemId: oversizedResearch.id, operationId: 'oversized-research',
    }, root, oversizedPorts)).rejects.toThrow('交付证据过长');
    const afterSubmitFailure = await store.inspectStandaloneRun('collab-one', oversizedBinding.runId);
    expect(afterSubmitFailure.workItems.map((entry) => entry.status)).toEqual(['revision', 'pending']);
    expect(afterSubmitFailure.workItems[0]?.failureReason).toBe('交付证据过长');
  });
});
