import type { AgentCollaborationExecutionPlan } from '@originos/core/lib/features/agent-collaboration';
import type {
  AgentCollaborationDefinition as Definition, CollaborationExecutionCapabilities, CollaborationValidationIssue,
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

export const definitions = {
  list: (signal: AbortSignal): Promise<Definition[]> => request('', { signal }),
  async capabilities(signal: AbortSignal): Promise<CollaborationExecutionCapabilities> {
    const data = await request<Partial<CollaborationExecutionCapabilities>>(
      '?view=capabilities', { signal, cache: 'no-store' },
    ).catch(() => undefined);
    signal.throwIfAborted();
    return { supportsForEach: data?.supportsForEach === true };
  },
  save: ({ id, name, goal, finalDeliverable, deliveries, editorLayout }: Definition): Promise<Definition> =>
    send('POST', { id, name, goal, finalDeliverable, deliveries, editorLayout }),
  version: (id: string, action: 'publish' | 'revise'): Promise<Definition> => send('PATCH', { id, action }),
  plan: ({ id, version }: Definition, signal: AbortSignal): Promise<AgentCollaborationExecutionPlan> => request(
    `?${new URLSearchParams({ view: 'plan', id, version: String(version) })}`, { signal },
  ),
};
