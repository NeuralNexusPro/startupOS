import { describe, expect, it } from 'vitest';
import { createPresentationToolReceipt } from '../../../features/agent/presentation/receipt';
import { mapSessionToolExecutions } from '../session-restore';

describe('shared question receipt restoration', () => {
  it('persists the question payload and restores it without a workbench action', () => {
    const receipt = createPresentationToolReceipt({ sessionId: 's', toolCallId: 'q',
      toolName: 'ask_user_question', result: { details: { type: 'ask_user_question',
        question: '请选择模式', options: [{label: '预览', description: '先查看方案'}], multiSelect: false } } });
    expect(receipt).not.toBeNull();
    const restored = mapSessionToolExecutions([{...receipt, id: 'r', timestamp: 20}]);
    expect(restored).toHaveLength(1);
    expect(restored[0].result).toMatchObject({details: {question: '请选择模式', questionId: 'q'}});
  });
  it('does not persist malformed or failed question calls', () => {
    expect(createPresentationToolReceipt({ sessionId: 's', toolCallId: 'q', toolName: 'ask_user_question',
      result: {details: {type: 'ask_user_question', question: '模式', options: ['bad']}} })).toBeNull();
    expect(createPresentationToolReceipt({ sessionId: 's', toolCallId: 'q', toolName: 'ask_user_question',
      isError: true, result: {} })).toBeNull();
  });
});
