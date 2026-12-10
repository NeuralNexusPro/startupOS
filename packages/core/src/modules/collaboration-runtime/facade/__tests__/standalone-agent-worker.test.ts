import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildStandaloneWorkerPrompt, standaloneWorkerSessionId, type StandaloneWorkerRequest } from '../standalone-agent-worker';

function request(): StandaloneWorkerRequest {
  return {
    runId: 'run-one', operationId: 'claim-one', goal: '整理发布方案', finalDeliverable: '可审核的方案',
    item: {
      id: 'run-one:plan', deliveryId: 'plan', assignedAgentId: 'agent-a', agentType: 'assistant',
      dependsOn: ['run-one:research'], externalInputs: [], inputArtifactRefs: ['artifact:run-one:research'],
      outputArtifactRef: 'artifact:run-one:plan', artifactPath: 'plans/release.md',
      criteria: [{ id: 'criterion-one', check: 'artifact_exists', description: '方案文件存在' }],
      requiresHitl: false, status: 'running', revision: 1,
    },
    artifactRoot: path.join(path.sep, 'tmp', 'acb', 'artifacts'),
    upstreamArtifacts: [{ name: '研究报告', path: path.join(path.sep, 'tmp', 'acb', 'artifacts', 'research.md') }],
    identity: { entryType: 'agent', entryId: 'agent-a', agentBaseDir: path.join(path.sep, 'tmp', 'agents', 'agent-a') },
  };
}

describe('standalone Agent Worker request', () => {
  it('builds an exact delivery prompt with accepted upstream artifacts', () => {
    const prompt = buildStandaloneWorkerPrompt(request());
    expect(prompt).toContain('交付位置：' + path.join(path.sep, 'tmp', 'acb', 'artifacts', 'plans', 'release.md'));
    expect(prompt).toContain('已验收上游交付：研究报告');
    expect(prompt).toContain('方案文件存在');
  });

  it('uses a stable session per claim and a new session after retry', () => {
    const first = request();
    expect(standaloneWorkerSessionId(first)).toBe(standaloneWorkerSessionId(first));
    expect(standaloneWorkerSessionId({ ...first, operationId: 'claim-two' })).not.toBe(standaloneWorkerSessionId(first));
  });
});
