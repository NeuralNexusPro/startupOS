import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { getDataRoot } from '../../paths';
import { listUserAgents, type UserAgent } from '../user-registry';
import {
  BoardRequestConflictError, boardRequestDigest, createOnce, normalizeBoardRequest,
  readBoardRequestIndex, reserveBoardRequest, type BoardAgents, type BoardLaunchRequest,
} from './board-request';
import { getPublishedAgentCollaboration } from './definition';
import { buildAgentCollaborationExecutionPlan, type AgentCollaborationExecutionPlan } from './execution-plan';

export interface AgentCollaborationRunBinding {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly preparedAt: string;
  readonly plan: AgentCollaborationExecutionPlan;
  readonly boardRequest?: { readonly requestId: string; readonly message: string };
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

/** Caller serializes this reservation and ledger initialization by request ID. */
export async function prepareBoardRunBinding(
  request: BoardLaunchRequest, root = getDataRoot(), agents: BoardAgents = listUserAgents(),
): Promise<{ binding: AgentCollaborationRunBinding; replayed: boolean }> {
  const input = normalizeBoardRequest(request);
  const { definitionId, version, requestId, message } = input;
  const index = await readBoardRequestIndex(requestId, root);
  if (index) {
    if (index.digest !== boardRequestDigest(input) || index.definitionId !== definitionId || index.version !== version) {
      throw new BoardRequestConflictError();
    }
    const binding = await readAgentCollaborationRunBinding(definitionId, index.runId, root);
    if (binding) return { binding, replayed: true };
  }
  const snapshot = await getPublishedAgentCollaboration(definitionId, version, root);
  if (!snapshot || snapshot.id !== definitionId || snapshot.version !== version) throw new Error('已发布的协作版本不存在');
  const plan = buildAgentCollaborationExecutionPlan(snapshot, agents);
  const replayed = Boolean(index) || !await reserveBoardRequest(input, root);
  if (replayed && !index) {
    const concurrent = await readBoardRequestIndex(requestId, root);
    if (concurrent?.digest !== boardRequestDigest(input)) throw new BoardRequestConflictError();
  }
  const runId = `run-board-${requestId}`;
  const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const binding: AgentCollaborationRunBinding = {
    runId, scope: { kind: 'agent-collaboration', definitionId }, definitionVersion: version,
    preparedAt: new Date().toISOString(), plan, boardRequest: { requestId, message },
  };
  if (await createOnce(path.join(directory, 'binding.json'), binding)) return { binding, replayed };
  const existing = await readAgentCollaborationRunBinding(definitionId, runId, root);
  if (!existing) throw new Error('无法恢复协作请求');
  return { binding: existing, replayed: true };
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
  if (runId.startsWith('run-board-') || binding.boardRequest) {
    const request = binding.boardRequest;
    if (!request || !request.message || typeof request.message !== 'string') throw new Error('看板请求已损坏');
    const index = await readBoardRequestIndex(request.requestId, root);
    const digest = boardRequestDigest({ definitionId, version: binding.definitionVersion, requestId: request.requestId, message: request.message });
    if (!index || index.runId !== runId || index.definitionId !== definitionId
      || index.version !== binding.definitionVersion || index.digest !== digest) throw new Error('看板请求与运行绑定不一致');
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
