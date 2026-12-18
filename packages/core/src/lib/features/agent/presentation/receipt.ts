import type { AgentMessage } from '../../../../types/agent';
import { parseSessionPresentationAction } from './parser';

export interface PresentationToolReceiptInput {
  sessionId: string;
  toolCallId?: unknown;
  toolName?: unknown;
  result?: unknown;
  isError?: unknown;
}

/**
 * Creates the minimal persisted receipt for a presentation action.
 * The trusted binding comes from the runtime event, never from action.source.
 */
export function createPresentationToolReceipt(
  input: PresentationToolReceiptInput,
): Omit<AgentMessage, 'id' | 'timestamp'> | null {
  if (
    input.isError === true
    || typeof input.toolCallId !== 'string'
    || typeof input.toolName !== 'string'
  ) {
    return null;
  }

  // Questions are shared interactive receipts, just like workbench actions.
  if (input.toolName === 'ask_user_question' && input.result && typeof input.result === 'object') {
    const details = (input.result as Record<string, unknown>)['details'];
    if (details && typeof details === 'object') {
      const question = details as Record<string, unknown>;
      if (question['type'] === 'ask_user_question' && typeof question['question'] === 'string'
        && Array.isArray(question['options']) && question['options'].length > 0
        && question['options'].every(option => option && typeof option === 'object'
          && typeof option.label === 'string' && typeof option.description === 'string')) {
        const payload = { type: 'ask_user_question', question: question['question'],
          options: question['options'], multiSelect: question['multiSelect'] === true,
          questionId: input.toolCallId };
        if (JSON.stringify(payload).length > 16_384) return null;
        return { role: 'toolResult', content: `等待回答：${question['question']}`,
          toolCallId: input.toolCallId, toolName: input.toolName,
          toolResult: { details: payload }, isError: false,
          metadata: { presentationReceipt: true } };
      }
    }
    return null;
  }

  const parsed = parseSessionPresentationAction(input.result, {
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
  });
  if (parsed.status !== 'valid') return null;

  return {
    role: 'toolResult',
    content: `可在工作台重新打开：${parsed.action.view.title}`,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    toolResult: { presentationAction: parsed.action },
    isError: false,
    metadata: { presentationReceipt: true },
  };
}
