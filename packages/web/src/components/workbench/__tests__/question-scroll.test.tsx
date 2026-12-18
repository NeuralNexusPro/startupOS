import React from 'react';
import {render, act} from '@testing-library/react';
import {it, expect, vi} from 'vitest';
import {ChatMessageList} from '@/components/ui/chat/ChatMessageList';

it('brings a new question card into view even immediately after another scroll', () => {
  vi.useFakeTimers();
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo');
  const scroll = vi.fn();
  Object.defineProperty(Element.prototype, 'scrollTo', {configurable: true, value: scroll});
  const messages = [{role: 'assistant' as const, content: '准备提问'}];
  try {
    const view = render(<ChatMessageList messages={messages} isLoading={false} isThinking={false} />);
    act(() => vi.runAllTimers());
    scroll.mockClear();
    view.rerender(<ChatMessageList messages={messages} isLoading={false} isThinking={false}
      onQuestionAnswer={() => {}} toolExecutions={[{id: 'q', name: 'ask_user_question',
        status: 'completed', timestamp: 10, args: {question: '模式', options: [{label: '预览', description: '方案'}]}}]} />);
    act(() => vi.runAllTimers());
    expect(scroll).toHaveBeenCalled();
    view.unmount();
  } finally {
    if (descriptor) Object.defineProperty(Element.prototype, 'scrollTo', descriptor);
    else Reflect.deleteProperty(Element.prototype, 'scrollTo');
    vi.useRealTimers();
  }
});
