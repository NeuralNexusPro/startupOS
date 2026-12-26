import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const html = '<!doctype html><html><body>本轮报告</body></html>';

export async function createReport(root: string, approverName?: string) {
  const feature = await import('@originos/core/lib/features/agent-collaboration');
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  const { SolutionExecutionContractStore } = await import('@originos/core/lib/features/solution');
  const contracts = new SolutionExecutionContractStore(root);
  const reader = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root);
  const definitionId = 'report-' + randomUUID();
  await feature.saveAgentCollaboration({
    id: definitionId, name: '核验', goal: '核验', finalDeliverable: '报告', status: 'draft',
    deliveries: ['report', 'finish'].map((id, i) => ({
      id, title: id, artifactName: id, agentId: 'reporter', externalInputs: ['输入'], dependsOn: i ? ['report'] : [],
      requiresHitl: !!approverName, approverName, notificationConnectorIds: [],
      criteria: [{ id: 'file', check: 'artifact_exists' as const, description: '交付文件' }],
      artifactPath: id + '.html', artifactDisplay: 'html' as const,
    })),
  }, root);
  await feature.publishAgentCollaboration(definitionId, root, new Set(['reporter']));
  const { runId } = await feature.prepareAgentCollaborationRun(definitionId, 1, root, [{ id: 'reporter', agentType: 'assistant' }]);
  const initial = await reader.createStandaloneRunLedger(definitionId, runId);
  const query = { definitionId, runId, workItemId: initial.workItems[0]!.id };
  const folder = feature.getAgentCollaborationRunDirectory(definitionId, runId, root);
  const file = path.join(folder, 'artifacts', 'report.html');
  await reader.claimStandaloneWorkItem({ ...query, operationId: 'claim', payloadHash: 'claim',
    expectedRunRevision: 0, expectedWorkItemRevision: 0 });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, html);
  const evidenceText = '已完成';
  await reader.submitStandaloneDelivery({ ...query, operationId: 'submit', claimOperationId: 'claim', evidenceText,
    payloadHash: createHash('sha256').update(evidenceText).digest('hex'), expectedRunRevision: 1, expectedWorkItemRevision: 1 });
  return { query, file, folder, disk: () => readFile(path.join(folder, 'ledger.json')) };
}
