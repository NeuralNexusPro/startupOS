import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { getDataRoot } from '../../paths';
import { listUserAgents, type UserAgent } from '../user-registry';
import { boardInputMode, hasBoardFileSource } from './board-attachment';
import { checkBoardInputPaths, checkBoardInputVersions, openBoardInputs, prepareBoardInputs } from './board-inputs';
import {
  BoardRequestConflictError, boardRequestDigest, createOnce, normalizeBoardRequest,
  readBoardRequestIndex, requestFile, reserveBoardRequest, type BoardAgents, type BoardLaunchRequest,
} from './board-request';
import { AgentCollaborationValidationError, getPublishedAgentCollaboration } from './definition';
import { isPathCollection, validateDeliveryExecution } from './editor';
import { buildAgentCollaborationExecutionPlan, type AgentCollaborationExecutionPlan } from './execution-plan';

import type { AgentCollaborationDefinition, CollaborationExecutionCapabilities, CollaborationValidationPurpose } from './types';

export interface AgentCollaborationRunBinding {
  readonly runId: string;
  readonly scope: { readonly kind: 'agent-collaboration'; readonly definitionId: string };
  readonly definitionVersion: number;
  readonly preparedAt: string;
  readonly plan: AgentCollaborationExecutionPlan;
  readonly boardRequest?: Readonly<Pick<BoardLaunchRequest, 'requestId' | 'message' | 'attachments'>>;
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

async function buildRunPlan(
  definitionId: string, version: number, root: string, agents: readonly Pick<UserAgent, 'id' | 'agentType'>[],
  capabilities?: CollaborationExecutionCapabilities,
): Promise<AgentCollaborationExecutionPlan> {
  const snapshot = await getPublishedAgentCollaboration(definitionId, version, root);
  if (!snapshot || snapshot.id !== definitionId || snapshot.version !== version) {
    throw new Error('已发布的协作版本不存在');
  }
  return buildAgentCollaborationExecutionPlan(snapshot, agents, capabilities);
}

/** Freeze a published definition and its resolved Agent identities for a future run. */
export async function prepareAgentCollaborationRun(
  definitionId: string,
  definitionVersion: number,
  root = getDataRoot(),
  availableAgents: readonly Pick<UserAgent, 'id' | 'agentType'>[] = listUserAgents(),
  capabilities?: CollaborationExecutionCapabilities,
): Promise<AgentCollaborationRunBinding> {
  const plan = await buildRunPlan(definitionId, definitionVersion, root, availableAgents, capabilities);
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

/** Path-based sources receive opaque user instructions. A string never grants local file access. */
function checkAttachmentSource(message: string, plan: AgentCollaborationExecutionPlan): ReturnType<typeof boardInputMode> {
  const mode = boardInputMode(plan.levels.flat());
  if (mode !== 'paths' && hasBoardFileSource(message)) {
    throw new TypeError('附件不能与输入目录或批次号同时使用');
  }
  return mode;
}

/** Caller serializes this reservation and ledger initialization by request ID. */
export async function prepareBoardRunBinding(
  request: BoardLaunchRequest, root = getDataRoot(), agents: BoardAgents = listUserAgents(),
  capabilities?: CollaborationExecutionCapabilities,
): Promise<{ binding: AgentCollaborationRunBinding; replayed: boolean }> {
  const input = normalizeBoardRequest(request);
  const { definitionId, version, requestId, message, attachments } = input;
  const runId = `run-board-${requestId}`;
  const index = await readBoardRequestIndex(requestId, root);
  if (index) {
    if (index.digest !== boardRequestDigest(input) || index.definitionId !== definitionId || index.version !== version) {
      throw new BoardRequestConflictError();
    }
    const binding = await loadRunBinding(definitionId, index.runId, root, { capabilities });
    if (binding) {
      // A launch replay must verify the originals even if the first delivery has not been submitted yet.
      if (attachments && binding.plan.levels.flat().some(step => isPathCollection(step.artifactPath))) {
        await openBoardInputs(input, root, runId);
      }
      return { binding, replayed: true };
    }
  }
  if (attachments) await checkBoardInputPaths(input, root, runId);
  const plan = await buildRunPlan(definitionId, version, root, agents, capabilities);
  // The entire ordered set must be recoverable from the run before publishing a locator.
  if (attachments) {
    const mode = checkAttachmentSource(message, plan);
    await prepareBoardInputs(input, root, runId, mode === 'manifest');
  }
  const replayed = Boolean(index) || !await reserveBoardRequest(input, root);
  if (replayed && !index) {
    const concurrent = await readBoardRequestIndex(requestId, root);
    if (concurrent?.digest !== boardRequestDigest(input)) throw new BoardRequestConflictError();
  }
  const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const binding: AgentCollaborationRunBinding = {
    runId, scope: { kind: 'agent-collaboration', definitionId }, definitionVersion: version,
    preparedAt: new Date().toISOString(), plan, boardRequest: { requestId, message, ...(attachments ? { attachments } : {}) },
  };
  try {
    if (await createOnce(path.join(directory, 'binding.json'), binding)) return { binding, replayed };
    const existing = await loadRunBinding(definitionId, runId, root, { capabilities });
    if (!existing) throw new Error('无法恢复协作请求');
    return { binding: existing, replayed: true };
  } catch (error) {
    if (!attachments || replayed) throw error;
    // Under the launch lock only the creator may undo its own failed reservation.
    await fs.unlink(requestFile(root, requestId));
    throw new TypeError('无法绑定本次任务附件');
  }
}

export function readAgentCollaborationRunBinding(
  definitionId: string,
  runId: string,
  root = getDataRoot(),
  purpose: CollaborationValidationPurpose = 'inspect-frozen',
): Promise<AgentCollaborationRunBinding | null> {
  return loadRunBinding(definitionId, runId, root, purpose);
}

async function loadRunBinding(
  definitionId: string, runId: string, root: string,
  launch: CollaborationValidationPurpose | { capabilities?: CollaborationExecutionCapabilities },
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
    await verifyBoardRequest(binding, root);
  }
  const published = await getPublishedAgentCollaboration(definitionId, binding.definitionVersion, root);
  if (!published) { throw new Error('协作运行绑定引用的已发布版本不存在'); }
  verifyFrozenPlan(binding.plan, published, typeof launch === 'string' ? launch : 'current');
  if (binding.boardRequest?.attachments) { checkAttachmentSource(binding.boardRequest.message, binding.plan); }
  // A board replay can still initialize a ledger, so check the current host before returning it.
  if (typeof launch === 'object') {
    const issues = published.deliveries.flatMap((delivery, index) =>
      validateDeliveryExecution(delivery.execution, index, launch.capabilities));
    if (published.deliveries.some(row => row.execution?.mode === 'forEach')
      && launch.capabilities?.permitsBatch && !launch.capabilities.permitsBatch(published)) {
      issues.push({ path: 'deliveries', message: '当前宿主未授权此批量流程' });
    }
    if (issues.length) { throw new AgentCollaborationValidationError(issues); }
  }
  return binding;
}

async function verifyBoardRequest(binding: AgentCollaborationRunBinding, root: string): Promise<void> {
  const { boardRequest: request, definitionVersion: version, scope: { definitionId }, runId } = binding;
  if (!request || !request.message || typeof request.message !== 'string') { throw new Error('看板请求已损坏'); }
  const input = { ...request, definitionId, version };
  if (request.attachments !== undefined) {
    normalizeBoardRequest(input);
    await checkBoardInputPaths(input, root, runId);
  }
  const index = await readBoardRequestIndex(request.requestId, root);
  const digest = boardRequestDigest(input);
  if (!index || index.runId !== runId || index.definitionId !== definitionId
    || index.version !== version || index.digest !== digest) {
    if (request.attachments !== undefined) throw new TypeError('看板请求与运行绑定不一致');
    throw new Error('看板请求与运行绑定不一致');
  }
}

/** The caller has verified this binding. Checking its uploads grants no Worker access. */
export async function checkBoardRunInputVersions(binding: AgentCollaborationRunBinding, root = getDataRoot()) {
  const { boardRequest, definitionVersion: version, scope: { definitionId }, runId } = binding;
  if (boardRequest?.attachments) {
    await checkBoardInputVersions({ ...boardRequest, definitionId, version }, root, runId);
  }
}

/** Ordinary and path-based roots read the frozen inputs. Legacy dispatchers use the manifest host. */
export async function openBoardWorkerInputs(
  definitionId: string, runId: string, deliveryId: string, root = getDataRoot(),
) {
  const binding = await readAgentCollaborationRunBinding(definitionId, runId, root, 'current');
  if (!binding?.boardRequest?.attachments) throw new TypeError('运行没有已绑定的附件');
  const attachments = binding.boardRequest.attachments;
  const { boardRequest, definitionVersion: version, plan } = binding;
  const steps = plan.levels.flat();
  const target = steps.find(step => step.deliveryId === deliveryId);
  if (!target || target.execution?.mode === 'forEach') { return; }
  const manifest = !isPathCollection(target.artifactPath)
    && steps.some(step => step.execution?.mode === 'forEach' && step.dependsOn.includes(deliveryId));
  if (!manifest && target.dependsOn.length) { return; }
  const read = await openBoardInputs({ ...boardRequest, definitionId, version }, root, runId);
  if (manifest) { return; }
  return { attachments, read };
}

function verifyFrozenPlan(
  plan: AgentCollaborationExecutionPlan, published: AgentCollaborationDefinition, purpose: CollaborationValidationPurpose,
): void {
  const steps = plan.levels.flat();
  const agents = steps.map((step) => ({ id: step.agentId, agentType: step.agentType }));
  let expected: AgentCollaborationExecutionPlan;
  // Verify all recognized modes using frozen identities, even after a host downgrade.
  try { expected = buildAgentCollaborationExecutionPlan(published, agents, { supportsForEach: true }, purpose); }
  catch { throw new Error('协作运行绑定与已发布契约不一致'); }
  // Compare the persisted shape (undefined fields omitted), ignoring object key order only.
  if (!isDeepStrictEqual(plan, JSON.parse(JSON.stringify(expected)))) {
    const frozen = new Map(steps.map(step => [step.deliveryId, step.execution]));
    const index = published.deliveries.findIndex(({ id, execution }) => !isDeepStrictEqual(frozen.get(id), execution));
    const field = index < 0 ? '' : `：deliveries[${index}].execution`;
    throw new Error(`协作运行绑定与已发布契约不一致${field}`);
  }
}
