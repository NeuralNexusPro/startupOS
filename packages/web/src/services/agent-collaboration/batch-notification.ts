export interface BatchIssueTarget {
  workItemId: string;
  itemId: string;
  attemptId: string;
}

/** These are look-up keys only. The board must still load and match the current run and attempt. */
export function parseBatchIssueTarget(value: unknown): BatchIssueTarget | undefined {
  if (!value || typeof value !== 'object') { return; }
  const { workItemId, itemId, attemptId } = value as Record<string, unknown>;
  const valid = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512;
  if (valid(workItemId) && valid(itemId) && valid(attemptId)) { return { workItemId, itemId, attemptId }; }
  return undefined;
}
