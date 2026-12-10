import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { checkSubmittedDelivery, getReadyDeliverySteps } from '../delivery-gate';
import type { AgentCollaborationExecutionPlan, CollaborationPlanStep } from '../execution-plan';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function temporaryRoot(): string { const root = mkdtempSync(path.join(os.tmpdir(), 'acb-gate-')); roots.push(root); return root; }
function step(id: string, dependsOn: string[] = [], requiresHitl = false): CollaborationPlanStep {
  return {
    deliveryId: id, agentId: 'agent-a', agentType: 'assistant', title: id,
    artifactName: `${id}.md`, artifactPath: `${id}.md`, externalInputs: [], dependsOn,
    criteria: [{ id: `${id}-criterion`, check: 'artifact_exists', description: '文件存在' }],
    requiresHitl, approverName: requiresHitl ? '用户' : undefined, notificationConnectorIds: [],
  };
}

describe('standalone delivery gate', () => {
  it('requires a real artifact and holds HITL delivery until an audited approval', async () => {
    const root = temporaryRoot();
    const research = step('research', [], true);
    const plan: AgentCollaborationExecutionPlan = {
      definitionId: 'collab-one', definitionVersion: 1, goal: '交付', finalDeliverable: '方案',
      levels: [[research], [step('plan', ['research'])]],
    };
    expect(getReadyDeliverySteps(plan, new Set(), new Set()).map((item) => item.deliveryId)).toEqual(['research']);
    expect(await checkSubmittedDelivery(research, root)).toEqual({ status: 'rework', reason: '缺少约定的交付产物' });
    writeFileSync(path.join(root, 'research.md'), 'evidence');
    expect(await checkSubmittedDelivery(research, root)).toEqual({ status: 'pending_hitl', approverName: '用户' });
    expect(getReadyDeliverySteps(plan, new Set(), new Set(['research']))).toEqual([]);
    expect(getReadyDeliverySteps(plan, new Set(['research']), new Set()).map((item) => item.deliveryId)).toEqual(['plan']);
    writeFileSync(path.join(root, 'plan.md'), 'release plan');
    expect(await checkSubmittedDelivery(step('plan', ['research']), root)).toEqual({ status: 'accepted' });
  });

  it('rejects an artifact symlink escaping the run directory', async () => {
    const root = temporaryRoot();
    const outside = temporaryRoot();
    writeFileSync(path.join(outside, 'secret.md'), 'secret');
    mkdirSync(path.join(root, 'output'));
    symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'output', 'result.md'));
    expect(await checkSubmittedDelivery({ ...step('result'), artifactPath: 'output/result.md' }, root))
      .toEqual({ status: 'rework', reason: '产物不是运行目录内的文件' });
  });
});
