import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { AgentCollaborationExecutionPlan, CollaborationPlanStep } from './execution-plan';

export type DeliveryCheckResult =
  | { status: 'rework'; reason: string }
  | { status: 'pending_hitl'; approverName: string }
  | { status: 'accepted' };

/** Machine checks only. Human approval must arrive through the runtime audit ledger. */
export async function checkSubmittedDelivery(
  step: Pick<CollaborationPlanStep, 'criteria' | 'artifactPath' | 'requiresHitl' | 'approverName'>,
  artifactRoot: string,
): Promise<DeliveryCheckResult> {
  if (step.criteria.some((criterion) => criterion.check === 'artifact_exists')) {
    const relative = step.artifactPath;
    if (!relative || relative.includes('\\') || path.isAbsolute(relative)
      || relative.includes(':') || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('交付产物路径无效');
    }
    let root: string;
    let target: string;
    try {
      root = await fs.realpath(artifactRoot);
      target = await fs.realpath(path.join(root, relative));
      if (!target.startsWith(`${root}${path.sep}`) || !(await fs.stat(target)).isFile()) {
        return { status: 'rework', reason: '产物不是运行目录内的文件' };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { status: 'rework', reason: '缺少约定的交付产物' };
      }
      throw error;
    }
  }
  if (step.requiresHitl || step.criteria.some((criterion) => criterion.check === 'human')) {
    if (!step.approverName?.trim()) throw new Error('人工验收缺少审批人');
    return { status: 'pending_hitl', approverName: step.approverName };
  }
  return { status: 'accepted' };
}

/** acceptedIds must come from persisted approval receipts, never from a Worker claim. */
export function getReadyDeliverySteps(
  plan: AgentCollaborationExecutionPlan,
  acceptedIds: ReadonlySet<string>,
  startedIds: ReadonlySet<string>,
): CollaborationPlanStep[] {
  return plan.levels.flat().filter((step) => !acceptedIds.has(step.deliveryId)
    && !startedIds.has(step.deliveryId)
    && step.dependsOn.every((id) => acceptedIds.has(id)));
}
