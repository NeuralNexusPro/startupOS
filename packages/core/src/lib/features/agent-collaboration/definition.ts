import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { getDataRoot } from '../../paths';
import { listUserAgents } from '../user-registry';
import type { AgentCollaborationDefinition, CollaborationValidationIssue } from './types';

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const criterionSchema = z.object({ id: z.string(), description: z.string(), check: z.enum(['artifact_exists', 'human']) });
const deliverySchema = z.object({
  id: z.string(), agentId: z.string(), title: z.string(), artifactName: z.string(),
  artifactPath: z.string().optional(), externalInputs: z.array(z.string()).optional(),
  criteria: z.array(criterionSchema), dependsOn: z.array(z.string()),
  requiresHitl: z.boolean(), approverName: z.string().optional(),
  notificationConnectorIds: z.array(z.string()),
});
const inputSchema = z.object({
  id: z.string().optional(), name: z.string(), goal: z.string(), finalDeliverable: z.string(),
  deliveries: z.array(deliverySchema), status: z.enum(['draft', 'published']),
});

export function validateAgentCollaboration(
  definition: AgentCollaborationDefinition,
  availableAgentIds: ReadonlySet<string>,
): CollaborationValidationIssue[] {
  const issues: CollaborationValidationIssue[] = [];
  const add = (path: string, message: string): void => { issues.push({ path, message }); };
  if (!ID.test(definition.id)) add('id', '协作 ID 无效');
  if (!definition.name.trim()) add('name', '请输入协作名称');
  if (!definition.goal.trim()) add('goal', '请输入协作目标');
  if (!definition.finalDeliverable.trim()) add('finalDeliverable', '请输入最终交付物');
  if (definition.deliveries.length < 2) add('deliveries', '至少选择两个交付任务');
  const ids = new Set<string>();
  const artifactPaths = new Set<string>();
  for (const [index, delivery] of definition.deliveries.entries()) {
    const prefix = `deliveries[${index}]`;
    if (!ID.test(delivery.id) || ids.has(delivery.id)) add(`${prefix}.id`, '交付任务 ID 无效或重复');
    ids.add(delivery.id);
    if (!availableAgentIds.has(delivery.agentId)) add(`${prefix}.agentId`, '所选 Agent 不存在');
    if (!delivery.title.trim()) add(`${prefix}.title`, '请输入任务名称');
    if (!delivery.artifactName.trim()) add(`${prefix}.artifactName`, '请输入交付物名称');
    if (delivery.dependsOn.length === 0 && !(delivery.externalInputs ?? []).some((input) => input.trim())) {
      add(`${prefix}.externalInputs`, '起始任务需要定义外部输入');
    }
    if ((delivery.externalInputs ?? []).some((input) => !input.trim())) add(`${prefix}.externalInputs`, '外部输入不能为空');
    if (delivery.criteria.length === 0) add(`${prefix}.criteria`, '请定义完成标准');
    if (delivery.criteria.some((criterion) => criterion.check === 'artifact_exists')) {
      const artifactPath = delivery.artifactPath?.trim() ?? '';
      const segments = artifactPath.split('/');
      if (!artifactPath || artifactPath.includes('\\') || path.isAbsolute(artifactPath) || artifactPath.includes(':')
        || segments.some((segment) => segment === '..' || segment === '.' || !segment)) {
        add(`${prefix}.artifactPath`, '自动检查需要安全的产物相对路径');
      } else {
        const key = artifactPath.toLocaleLowerCase();
        if (artifactPaths.has(key)) add(`${prefix}.artifactPath`, '产物路径不能与其他交付任务重复');
        artifactPaths.add(key);
      }
    }
    const criterionIds = new Set<string>();
    for (const [criterionIndex, criterion] of delivery.criteria.entries()) {
      if (!ID.test(criterion.id) || criterionIds.has(criterion.id)) {
        add(`${prefix}.criteria[${criterionIndex}].id`, '完成标准 ID 无效或重复');
      }
      criterionIds.add(criterion.id);
    }
    if (delivery.criteria.some((criterion) => !criterion.description.trim())) add(`${prefix}.criteria`, '完成标准不能为空');
    if (delivery.criteria.some((criterion) => criterion.check === 'human') && !delivery.requiresHitl) {
      add(`${prefix}.requiresHitl`, '定性完成标准必须开启人工确认');
    }
    if (delivery.requiresHitl && !delivery.approverName?.trim()) add(`${prefix}.approverName`, '请指定审批人');
  }
  const adjacency = new Map(definition.deliveries.map((delivery) => [delivery.id, delivery.dependsOn]));
  for (const [index, delivery] of definition.deliveries.entries()) {
    for (const parent of delivery.dependsOn) {
      if (!adjacency.has(parent) || parent === delivery.id) add(`deliveries[${index}].dependsOn`, '依赖的交付任务无效');
    }
    if (new Set(delivery.dependsOn).size !== delivery.dependsOn.length) {
      add(`deliveries[${index}].dependsOn`, '上游交付任务不能重复');
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const parent of adjacency.get(id) ?? []) if (adjacency.has(parent) && visit(parent)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  if ([...adjacency.keys()].some(visit)) add('deliveries', '交付依赖不能形成循环');
  return issues;
}

export class AgentCollaborationValidationError extends Error {
  constructor(readonly issues: readonly CollaborationValidationIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join('；'));
    this.name = 'AgentCollaborationValidationError';
  }
}

function directory(root: string): string { return path.join(root, 'agent-collaborations'); }
function filePath(root: string, id: string): string {
  if (!ID.test(id)) throw new Error('协作 ID 无效');
  return path.join(directory(root), `${id}.json`);
}
function versionPath(root: string, id: string, version: number): string {
  if (!ID.test(id)) throw new Error('协作 ID 无效');
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('协作版本无效');
  return path.join(directory(root), id, 'versions', `v${version}.json`);
}

export async function listAgentCollaborations(root = getDataRoot()): Promise<AgentCollaborationDefinition[]> {
  let names: string[];
  try { names = await fs.readdir(directory(root)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
    try { return JSON.parse(await fs.readFile(path.join(directory(root), name), 'utf8')) as AgentCollaborationDefinition; }
    catch { return null; }
  }));
  return entries.filter((entry): entry is AgentCollaborationDefinition => entry !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function getAgentCollaboration(id: string, root = getDataRoot()): Promise<AgentCollaborationDefinition | null> {
  try { return JSON.parse(await fs.readFile(filePath(root, id), 'utf8')) as AgentCollaborationDefinition; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function getPublishedAgentCollaboration(
  id: string, version: number, root = getDataRoot(),
): Promise<AgentCollaborationDefinition | null> {
  try { return JSON.parse(await fs.readFile(versionPath(root, id, version), 'utf8')) as AgentCollaborationDefinition; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function saveAgentCollaboration(
  input: Omit<AgentCollaborationDefinition, 'id' | 'version' | 'createdAt' | 'updatedAt'> & { id?: string },
  root = getDataRoot(),
): Promise<AgentCollaborationDefinition> {
  inputSchema.parse(input);
  if (input.status !== 'draft') throw new Error('交付契约只能通过发布操作锁定');
  const id = input.id ?? `collab-${randomUUID()}`;
  const previous = await getAgentCollaboration(id, root);
  if (previous?.status === 'published') throw new Error('已发布协作不可覆盖，请创建新版本');
  const now = new Date().toISOString();
  const definition: AgentCollaborationDefinition = {
    ...input, id, version: previous?.version ?? 1,
    createdAt: previous?.createdAt ?? now, updatedAt: now,
  };
  await fs.mkdir(directory(root), { recursive: true });
  const target = filePath(root, id);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(definition, null, 2)}\n`, { flag: 'wx' });
  await fs.rename(temporary, target);
  return definition;
}

export async function publishAgentCollaboration(
  id: string,
  root = getDataRoot(),
  availableAgentIds = new Set(listUserAgents().map((agent) => agent.id)),
): Promise<AgentCollaborationDefinition> {
  const draft = await getAgentCollaboration(id, root);
  if (!draft || draft.status !== 'draft') throw new Error('没有可发布的协作草稿');
  const issues = validateAgentCollaboration(draft, availableAgentIds);
  if (issues.length) throw new AgentCollaborationValidationError(issues);
  const published: AgentCollaborationDefinition = { ...draft, status: 'published', updatedAt: new Date().toISOString() };
  const snapshot = versionPath(root, id, published.version);
  await fs.mkdir(path.dirname(snapshot), { recursive: true });
  await fs.writeFile(snapshot, `${JSON.stringify(published, null, 2)}\n`, { flag: 'wx' });
  const current = filePath(root, id);
  const temporary = `${current}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(published, null, 2)}\n`, { flag: 'wx' });
    await fs.rename(temporary, current);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    await fs.rm(snapshot, { force: true });
    throw error;
  }
  return published;
}

export async function reviseAgentCollaboration(id: string, root = getDataRoot()): Promise<AgentCollaborationDefinition> {
  const published = await getAgentCollaboration(id, root);
  if (!published || published.status !== 'published') throw new Error('只能从已发布协作创建新版本');
  const next: AgentCollaborationDefinition = {
    ...published, version: published.version + 1, status: 'draft', updatedAt: new Date().toISOString(),
  };
  const current = filePath(root, id);
  const temporary = `${current}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
  await fs.rename(temporary, current);
  return next;
}
