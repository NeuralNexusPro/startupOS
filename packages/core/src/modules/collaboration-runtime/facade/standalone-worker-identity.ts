import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';

import { getAgentsDataDir } from '../../../lib/paths';
import { getUserAgent, type UserAgent } from '../../../lib/features/user-registry';
import type { StandaloneWorkItemPlan } from './standalone-work-item-plan';

export interface StandaloneWorkerIdentity {
  readonly entryType: 'agent' | 'role-agent';
  readonly entryId: string;
  readonly agentBaseDir: string;
}

/** Recheck a frozen WorkItem against the live user Agent before launching it. */
export async function resolveStandaloneWorkerIdentity(
  item: StandaloneWorkItemPlan,
  agent: Pick<UserAgent, 'id' | 'agentType' | 'dirPath'> | null = getUserAgent(item.assignedAgentId),
  agentsRoot = getAgentsDataDir(),
): Promise<StandaloneWorkerIdentity> {
  if (!agent || agent.id !== item.assignedAgentId || agent.agentType !== item.agentType) {
    throw new Error(`交付任务 ${item.deliveryId} 的 Agent 已删除或类型已变更`);
  }
  const root = await fs.realpath(agentsRoot);
  let directory: string;
  try { directory = await fs.realpath(agent.dirPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`交付任务 ${item.deliveryId} 的 Agent 目录已不存在`);
    }
    throw error;
  }
  if (directory !== path.join(root, agent.id) || !directory.startsWith(`${root}${path.sep}`)) {
    throw new Error(`交付任务 ${item.deliveryId} 的 Agent 目录无效`);
  }
  let agentFile: Stats;
  try { agentFile = await fs.lstat(path.join(directory, 'Agent.md')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`交付任务 ${item.deliveryId} 缺少 Agent.md`);
    }
    throw error;
  }
  if (!agentFile.isFile()) throw new Error(`交付任务 ${item.deliveryId} 缺少 Agent.md`);
  return {
    entryType: item.agentType === 'assistant' ? 'agent' : 'role-agent',
    entryId: agent.id,
    agentBaseDir: directory,
  };
}
