import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

import { getDataRoot } from '../../paths';
import { listUserAgents } from '../user-registry';
import { collaborationIdPattern, parseDeliveryExecution, validateAgentCollaboration, validateDeliveryGraph } from './editor';
import type {
  AgentCollaborationDefinition, CollaborationEditorLayout, CollaborationExecutionCapabilities, CollaborationValidationIssue,
} from './types';

export { validateAgentCollaboration } from './editor';

const criterionSchema = z.object({ id: z.string(), description: z.string(), check: z.enum(['artifact_exists', 'human']) });
const executionSchema = z.unknown().transform((value, context) => {
  const parsed = parseDeliveryExecution(value);
  if (!('path' in parsed)) return parsed;
  context.addIssue({ code: 'custom', path: [parsed.path], message: parsed.message });
  return z.NEVER;
});
const deliverySchema = z.object({
  id: z.string(), agentId: z.string(), title: z.string(), artifactName: z.string(),
  artifactPath: z.string().optional(), externalInputs: z.array(z.string()).optional(),
  artifactDisplay: z.enum(['default', 'markdown', 'html']).optional(),
  criteria: z.array(criterionSchema), dependsOn: z.array(z.string()),
  execution: executionSchema.optional(),
  requiresHitl: z.boolean(), approverName: z.string().optional(),
  notificationConnectorIds: z.array(z.string()),
});
const inputSchema = z.object({
  id: z.string().optional(), name: z.string(), goal: z.string(), finalDeliverable: z.string(),
  editorLayout: z.unknown().optional(),
  deliveries: z.array(deliverySchema), status: z.enum(['draft', 'published']),
});
const storedSchema = inputSchema.extend({
  id: z.string(), version: z.number().int().safe().positive(), createdAt: z.string(), updatedAt: z.string(),
});

const coordinate = z.number().finite().min(-1e7).max(1e7);
const pointSchema = z.object({ x: coordinate, y: coordinate });
const layoutSchema = z.object({
  schemaVersion: z.literal(1),
  viewport: pointSchema.extend({ zoom: z.number().finite().min(0.05).max(8) }),
  nodes: z.unknown(),
});

// Inspect only current delivery keys. Ignore stale or invalid coordinates without
// rejecting an otherwise recoverable contract or persisting arbitrary UI data.
function normalizeLayout(
  value: unknown, deliveries: AgentCollaborationDefinition['deliveries'],
): CollaborationEditorLayout | undefined {
  const result = layoutSchema.safeParse(value);
  if (!result.success) return undefined;
  const { nodes, viewport } = result.data;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return undefined;
  const positions: CollaborationEditorLayout['nodes'] = Object.create(null);
  for (const { id } of deliveries) {
    if (!Object.prototype.hasOwnProperty.call(nodes, id)) continue;
    const point = pointSchema.safeParse((nodes as Record<string, unknown>)[id]);
    if (point.success) positions[id] = { x: point.data.x, y: point.data.y };
  }
  return { schemaVersion: 1, viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom }, nodes: positions };
}

function parseContract<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success === false) {
    throw new AgentCollaborationValidationError(result.error.issues.map(({ path, message }) => ({
      path: path.map((part, i) => typeof part === 'number' ? `[${part}]` : i ? `.${part}` : part).join(''),
      message,
    })));
  }
  return result.data;
}

function parseDefinition(json: string): AgentCollaborationDefinition {
  const source = JSON.parse(json) as AgentCollaborationDefinition;
  const definition = parseContract(storedSchema, source) as AgentCollaborationDefinition;
  if (definition.status === 'published') {
    const issues = validateDeliveryGraph(definition.deliveries);
    if (issues.length) throw new AgentCollaborationValidationError(issues);
    // Frozen plans compare JSON bytes. Keep the original key order of validated
    // criteria, which predate the schema and are copied verbatim into each step.
    for (const [index, delivery] of definition.deliveries.entries()) {
      delivery.criteria = source.deliveries[index]!.criteria;
    }
  }
  if (definition.editorLayout !== undefined) {
    definition.editorLayout = normalizeLayout(definition.editorLayout, definition.deliveries);
  }
  return definition;
}

// The launchable-version scan isolates malformed snapshots (TypeError) but
// propagates storage failures. Direct callers still receive every field issue.
export class AgentCollaborationValidationError extends TypeError {
  constructor(readonly issues: readonly CollaborationValidationIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join('；'));
    this.name = 'AgentCollaborationValidationError';
  }
}

function directory(root: string): string { return path.join(root, 'agent-collaborations'); }
function filePath(root: string, id: string): string {
  if (!collaborationIdPattern.test(id)) throw new Error('协作 ID 无效');
  return path.join(directory(root), `${id}.json`);
}
function versionPath(root: string, id: string, version: number): string {
  if (!collaborationIdPattern.test(id)) throw new Error('协作 ID 无效');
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
    try { return parseDefinition(await fs.readFile(path.join(directory(root), name), 'utf8')); }
    catch { return null; }
  }));
  return entries.filter((entry): entry is AgentCollaborationDefinition => entry !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function getAgentCollaboration(id: string, root = getDataRoot()): Promise<AgentCollaborationDefinition | null> {
  try { return parseDefinition(await fs.readFile(filePath(root, id), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function getPublishedAgentCollaboration(
  id: string, version: number, root = getDataRoot(),
): Promise<AgentCollaborationDefinition | null> {
  try { return parseDefinition(await fs.readFile(versionPath(root, id, version), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

export async function saveAgentCollaboration(
  value: Omit<AgentCollaborationDefinition, 'id' | 'version' | 'createdAt' | 'updatedAt'> & { id?: string },
  root = getDataRoot(),
): Promise<AgentCollaborationDefinition> {
  // Persist only the parsed contract, never host flags or other request properties.
  const input = parseContract(inputSchema, value) as typeof value;
  if (input.status !== 'draft') throw new Error('交付契约只能通过发布操作锁定');
  const id = input.id ?? `collab-${randomUUID()}`;
  const previous = await getAgentCollaboration(id, root);
  if (previous?.status === 'published') throw new Error('已发布协作不可覆盖，请创建新版本');
  const now = new Date().toISOString();
  const definition: AgentCollaborationDefinition = {
    ...input, id, version: previous?.version ?? 1,
    editorLayout: normalizeLayout(input.editorLayout === undefined ? previous?.editorLayout : input.editorLayout, input.deliveries),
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
  capabilities?: CollaborationExecutionCapabilities,
): Promise<AgentCollaborationDefinition> {
  const draft = await getAgentCollaboration(id, root);
  if (!draft || draft.status !== 'draft') throw new Error('没有可发布的协作草稿');
  const issues = validateAgentCollaboration(draft, availableAgentIds, capabilities);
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
