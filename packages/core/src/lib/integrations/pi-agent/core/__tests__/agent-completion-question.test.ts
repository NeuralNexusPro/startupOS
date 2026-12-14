import { describe, expect, it, vi } from 'vitest';
import {
  runJudgePendingCompletion,
  runWithCompletionGuard,
  type AgentCompletionContext,
} from '../agent-completion';

function questionContext(text: string) {
  const message = { role: 'assistant', content: [{ type: 'text', text }] };
  const prompt = vi.fn();
  const emit = vi.fn();
  const emitUiEvent = vi.fn();
  const context = {
    agent: { prompt },
    pendingCompletionCandidate: {
      message,
      text,
      stopReason: 'stop',
      toolCallCount: 0,
      repeatedResponse: false,
    },
    pendingPromiseStop: false,
    deferredAgentEndEvent: { type: 'agent_end' },
    completionToolTrace: ['ask_user_question: succeeded'],
    eventEmitter: { emit },
    emitUiEvent,
    isCompletionGuardEnabled: () => true,
    throwIfModelStreamFailed: () => undefined,
    hiddenMessages: new WeakSet<object>(),
  } as unknown as AgentCompletionContext;
  context.judgePendingCompletion = () => runJudgePendingCompletion(context);
  return { context, prompt, emit, emitUiEvent };
}

describe('ask_user_question completion', () => {
  it.each(['', '请选择下一步。'])('waits for the user without hidden recovery when final text is %j', async (text) => {
    const { context, prompt, emit, emitUiEvent } = questionContext(text);

    await runWithCompletionGuard(context, async () => undefined);

    expect(prompt).not.toHaveBeenCalled();
    expect(context.pendingCompletionCandidate).toBeNull();
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'completion_accepted', content: text }));
    expect(emitUiEvent).toHaveBeenCalledWith({ type: 'agent_end' });
  });
});
