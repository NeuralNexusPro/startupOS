import { describe, expect, it } from 'vitest';

import type { AgentCollaborationRunBinding, CollaborationPlanStep } from '../../../../lib/features/agent-collaboration';
import { planStandaloneWorkItems } from '../standalone-work-item-plan';

function step(deliveryId: string, dependsOn: string[] = []): CollaborationPlanStep {
  return {
    deliveryId, agentId: `agent-${deliveryId}`, agentType: 'assistant', title: deliveryId,
    artifactName: `${deliveryId} result`, externalInputs: dependsOn.length ? [] : ['用户目标'],
    dependsOn, criteria: [{ id: `criterion-${deliveryId}`, description: '文件存在', check: 'artifact_exists' }],
    requiresHitl: deliveryId === 'research', approverName: deliveryId === 'research' ? '用户' : undefined,
    notificationConnectorIds: [], artifactPath: `${deliveryId}.md`,
  };
}
function binding(): AgentCollaborationRunBinding {
  return {
    runId: 'run-one', scope: { kind: 'agent-collaboration', definitionId: 'collab-one' },
    definitionVersion: 1, preparedAt: '2026-12-10T00:00:00Z',
    plan: { definitionId: 'collab-one', definitionVersion: 1, goal: '完成方案',
      finalDeliverable: '方案', levels: [[step('research')], [step('plan', ['research'])]] },
  };
}

describe('standalone WorkItem planning', () => {
  it('maps delivery owners, artifact handoff and HITL without a project ID', () => {
    const items = planStandaloneWorkItems(binding());
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: 'run-one:research', assignedAgentId: 'agent-research',
      externalInputs: ['用户目标'], outputArtifactRef: 'artifact:run-one:research', requiresHitl: true });
    expect(items[1]).toMatchObject({ id: 'run-one:plan', dependsOn: ['run-one:research'],
      inputArtifactRefs: ['artifact:run-one:research'], outputArtifactRef: 'artifact:run-one:plan' });
  });

  it('rejects a binding whose version or dependency no longer matches its plan', () => {
    expect(() => planStandaloneWorkItems({ ...binding(), definitionVersion: 2 })).toThrow('不一致');
    const value = binding();
    const broken = { ...value, plan: { ...value.plan, levels: [[step('plan', ['missing'])]] } };
    expect(() => planStandaloneWorkItems(broken)).toThrow('上游尚未完成');
  });

  it('ACB.7-C5 copies the setting without expanding the parent or defaulting legacy deliveries', () => {
    for (const execution of [{ mode: 'forEach', maxConcurrency: 1 }, { mode: 'once' }] as const) {
      const source = binding();
      const model = { ...step('plan', ['research']), execution };
      const items = planStandaloneWorkItems({
        ...source, plan: { ...source.plan, levels: [[step('research')], [model]] },
      });
      expect(items).toHaveLength(2);
      expect(items[0]).not.toHaveProperty('execution');
      expect(items[1]?.execution).toStrictEqual(execution);
      expect(items[1]?.execution).not.toBe(execution);
    }
  });
});
