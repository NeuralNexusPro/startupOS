import type {
  SessionPresentationAction,
  SessionPresentationIdempotencyResult,
} from './types';

export const DEFAULT_PRESENTATION_IDEMPOTENCY_LIMIT = 100;
export const MAX_PRESENTATION_IDEMPOTENCY_LIMIT = 1000;

export function buildSessionPresentationIdempotencyKey(action: SessionPresentationAction): string {
  return JSON.stringify([action.source.sessionId, action.source.toolCallId, action.actionId]);
}

/**
 * Pure bounded FIFO ledger update for session stores. A repeated key is kept
 * in place so duplicate events cannot extend the retention window forever.
 */
export function rememberSessionPresentationAction(
  existingKeys: readonly string[],
  key: string,
  requestedLimit = DEFAULT_PRESENTATION_IDEMPOTENCY_LIMIT,
): SessionPresentationIdempotencyResult {
  const limit = Math.min(
    MAX_PRESENTATION_IDEMPOTENCY_LIMIT,
    Math.max(1, Math.floor(requestedLimit) || DEFAULT_PRESENTATION_IDEMPOTENCY_LIMIT),
  );
  const boundedExisting = existingKeys.slice(-limit);
  if (boundedExisting.includes(key)) return { duplicate: true, keys: [...boundedExisting] };
  return { duplicate: false, keys: [...boundedExisting, key].slice(-limit) };
}
