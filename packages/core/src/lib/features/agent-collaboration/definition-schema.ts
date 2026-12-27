import { z } from 'zod';

import type {
  AgentCollaborationDefinition, CollaborationEditorLayout, CollaborationValidationIssue, DeliveryExecution,
} from './types';

function hasOwn<K extends string>(value: object, key: K): value is Record<K, unknown> {
  return Object.hasOwn(value, key);
}

/** Parse an explicitly supplied setting. Paths are relative to execution. */
export function parseDeliveryExecution(value: unknown): DeliveryExecution | CollaborationValidationIssue {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !hasOwn(value, 'mode')
    || (value.mode !== 'once' && value.mode !== 'forEach')) {
    return { path: 'mode', message: '请选择有效的执行方式' };
  }
  if (value.mode === 'once' && hasOwn(value, 'maxConcurrency')) {
    return { path: 'maxConcurrency', message: '执行一次不能设置最大并发数' };
  }
  const extra = Object.keys(value).find((key) => key !== 'mode' && key !== 'maxConcurrency');
  if (extra !== undefined) return { path: extra, message: '不支持此执行设置' };
  if (value.mode === 'once') return { mode: 'once' };
  const limit = hasOwn(value, 'maxConcurrency') ? value.maxConcurrency : undefined;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
    return { path: 'maxConcurrency', message: `请输入大于 0 的整数，且不能超过 ${Number.MAX_SAFE_INTEGER}` };
  }
  return { mode: 'forEach', maxConcurrency: limit };
}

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
export const inputSchema = z.object({
  id: z.string().optional(), name: z.string(), goal: z.string(), finalDeliverable: z.string(),
  editorLayout: z.unknown().optional(),
  deliveries: z.array(deliverySchema), status: z.enum(['draft', 'published']),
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
export function normalizeLayout(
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
