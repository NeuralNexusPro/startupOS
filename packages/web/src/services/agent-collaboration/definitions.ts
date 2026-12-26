import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { z } from 'zod';

import { desktopHost, dispatchDesktop } from './batch-bridge';

import type { AgentCollaborationExecutionPlan, listLaunchableAgentCollaborations } from '@originos/core/lib/features/agent-collaboration';
import type {
  AgentCollaborationDefinition as Definition, CollaborationExecutionCapabilities, CollaborationFlowData, CollaborationValidationIssue,
} from '@originos/core/lib/features/agent-collaboration/types';

export class DefinitionError extends Error {
  constructor(message: string, readonly issues: CollaborationValidationIssue[] = []) {
    super(message);
  }
}

async function request<T>(query: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/agent-collaborations${query}`, options);
  const result = await response.json() as { data?: T; error?: string; issues?: CollaborationValidationIssue[] };
  if (!response.ok || result.error || !result.data) {
    throw new DefinitionError(result.error || '协作请求失败，请重试', result.issues);
  }
  return result.data;
}

const send = (method: 'POST' | 'PATCH', body: object): Promise<Definition> => request('', {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const capabilitiesReply = z.object({ status: z.literal('capabilities'), supportsForEach: z.boolean() }).strict();
const targetsReply = z.object({
  status: z.literal('launchable'),
  data: z.array(z.object({
    id: z.string().regex(collaborationIdPattern), version: z.number().int().positive().safe(), name: z.string(),
    deliveryCount: z.number().int().positive().safe(), publishedAt: z.string(),
  }).strict()),
}).strict();
const issuesReply = z.object({
  status: z.literal('invalid'), issues: z.array(z.object({ path: z.string(), message: z.string() }).strict()),
}).strict();

async function publishOnDesktop(id: string): Promise<Definition> {
  const reply = await dispatchDesktop({ action: 'publish', id }) as { status?: string; data?: Definition } | undefined;
  const invalid = issuesReply.safeParse(reply);
  if (invalid.success) { throw new DefinitionError('交付契约校验未通过', invalid.data.issues); }
  if (reply?.status !== 'published' || reply.data?.id !== id || reply.data.status !== 'published'
    || !Number.isSafeInteger(reply.data.version) || reply.data.version < 1 || !Array.isArray(reply.data.deliveries)) {
    throw new DefinitionError('发布结果未确认，请刷新协作列表核对');
  }
  return reply.data;
}

export const definitions = {
  async launchable(): ReturnType<typeof listLaunchableAgentCollaborations> {
    if (!desktopHost()) { return request('?view=launchable', { cache: 'no-store' }); }
    const reply = targetsReply.safeParse(await dispatchDesktop({ action: 'launchable' }));
    if (!reply.success) { throw new DefinitionError('无法读取可发起协作'); }
    return reply.data.data;
  },
  list: (signal: AbortSignal): Promise<Definition[]> => request('', { signal }),
  async capabilities(signal: AbortSignal): Promise<CollaborationExecutionCapabilities> {
    const data = desktopHost() ? capabilitiesReply.safeParse(await dispatchDesktop({ action: 'capabilities' })).data
      : await request<Partial<CollaborationExecutionCapabilities>>(
        '?view=capabilities', { signal, cache: 'no-store' },
      ).catch(() => undefined);
    signal.throwIfAborted();
    return { supportsForEach: data?.supportsForEach === true };
  },
  save: ({ id, name, goal, finalDeliverable, deliveries, editorLayout }: Definition): Promise<Definition> =>
    send('POST', { id, name, goal, finalDeliverable, deliveries, editorLayout }),
  // Omit the source ID even for a full snapshot. The server allocates a new draft.
  create: ({ name, goal, finalDeliverable, deliveries, editorLayout }: CollaborationFlowData): Promise<Definition> =>
    send('POST', { name, goal, finalDeliverable, deliveries, editorLayout }),
  version: (id: string, action: 'publish' | 'revise'): Promise<Definition> =>
    action === 'publish' && desktopHost() ? publishOnDesktop(id) : send('PATCH', { id, action }),
  plan: ({ id, version }: Definition, signal: AbortSignal): Promise<AgentCollaborationExecutionPlan> => request(
    `?${new URLSearchParams({ view: 'plan', id, version: String(version) })}`, { signal },
  ),
};
