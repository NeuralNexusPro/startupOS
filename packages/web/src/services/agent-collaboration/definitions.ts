import type { AgentCollaborationExecutionPlan } from '@originos/core/lib/features/agent-collaboration';
import type { AgentCollaborationDefinition as Definition, CollaborationValidationIssue } from '@originos/core/lib/features/agent-collaboration/types';

export class DefinitionError extends Error {
  constructor(message: string, readonly issues: CollaborationValidationIssue[] = []) {
    super(message);
  }
}

async function request<T>(query: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/agent-collaborations${query}`, options);
  const result = await response.json() as { data?: T; error?: string; issues?: CollaborationValidationIssue[] };
  if (!response.ok || !result.data) {throw new DefinitionError(result.error || '协作请求失败，请重试', result.issues);}
  return result.data;
}

const send = (method: 'POST' | 'PATCH', body: object): Promise<Definition> => request('', {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

export const definitions = {
  list: (signal: AbortSignal) => request<Definition[]>('', { signal }),
  save: ({ id, name, goal, finalDeliverable, deliveries, editorLayout }: Definition) =>
    send('POST', { id, name, goal, finalDeliverable, deliveries, editorLayout }),
  version: (id: string, action: 'publish' | 'revise') => send('PATCH', { id, action }),
  plan: ({ id, version }: Definition, signal: AbortSignal) => request<AgentCollaborationExecutionPlan>(
    `?${new URLSearchParams({ view: 'plan', id, version: String(version) })}`, { signal },
  ),
};
