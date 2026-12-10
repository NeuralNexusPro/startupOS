import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../../paths';
import { listUserAgents, type UserAgent } from '../user-registry';
import { getPublishedAgentCollaboration } from './definition';
import { buildAgentCollaborationExecutionPlan, type AgentCollaborationExecutionPlan } from './execution-plan';

export interface AgentCollaborationRunBinding {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly preparedAt: string;
  readonly plan: AgentCollaborationExecutionPlan;
}

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;

export function getAgentCollaborationRunDirectory(
  definitionId: string,
  runId: string,
  root = getDataRoot(),
): string {
  if (!IDENTIFIER.test(definitionId) || !IDENTIFIER.test(runId)) throw new Error('协作运行标识无效');
  return path.join(root, 'agent-collaborations', definitionId, 'runs', runId);
}

/** Freeze a published definition and its resolved Agent identities for a future run. */
export async function prepareAgentCollaborationRun(
  definitionId: string,
  definitionVersion: number,
  root = getDataRoot(),
  availableAgents: readonly Pick<UserAgent, 'id' | 'agentType'>[] = listUserAgents(),
): Promise<AgentCollaborationRunBinding> {
  const definition = await getPublishedAgentCollaboration(definitionId, definitionVersion, root);
  if (!definition) throw new Error('已发布的协作版本不存在');
  const plan = buildAgentCollaborationExecutionPlan(definition, availableAgents);
  const runId = `run-${randomUUID()}`;
  const binding: AgentCollaborationRunBinding = {
    runId,
    scope: { kind: 'agent-collaboration', definitionId },
    definitionVersion,
    preparedAt: new Date().toISOString(),
    plan,
  };
  const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'binding.json'), `${JSON.stringify(binding, null, 2)}\n`, { flag: 'wx' });
  return binding;
}

export async function readAgentCollaborationRunBinding(
  definitionId: string,
  runId: string,
  root = getDataRoot(),
): Promise<AgentCollaborationRunBinding | null> {
  const file = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'binding.json');
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('协作运行绑定已损坏');
  const binding = value as AgentCollaborationRunBinding;
  if (binding.runId !== runId || binding.scope?.kind !== 'agent-collaboration'
    || binding.scope.definitionId !== definitionId || binding.plan?.definitionId !== definitionId
    || binding.plan.definitionVersion !== binding.definitionVersion || !Array.isArray(binding.plan.levels)) {
    throw new Error('协作运行绑定与作用域不匹配');
  }
  const published = await getPublishedAgentCollaboration(definitionId, binding.definitionVersion, root);
  if (!published) throw new Error('协作运行绑定引用的已发布版本不存在');
  const agents = binding.plan.levels.flat().map((step) => ({ id: step.agentId, agentType: step.agentType }));
  let expected: AgentCollaborationExecutionPlan;
  try { expected = buildAgentCollaborationExecutionPlan(published, agents); }
  catch { throw new Error('协作运行绑定与已发布契约不一致'); }
  if (JSON.stringify(binding.plan) !== JSON.stringify(expected)) {
    throw new Error('协作运行绑定与已发布契约不一致');
  }
  return binding;
}
