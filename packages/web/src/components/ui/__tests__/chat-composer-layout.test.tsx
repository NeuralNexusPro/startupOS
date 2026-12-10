import { useRef } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatComposerLayout,
  ChatComposerSpacer,
} from '../chat-composer-layout';
import { ChatInputBar, type ChatInputBarProps } from '../chat-input-bar';
import { ChatMessageList } from '../chat/ChatMessageList';
import { CUIDialogPanel } from '@/components/interview/CUIDialogPanel';

// jsdom has no layout engine: these tests explicitly model viewport dimensions.
// CSS positioning, hit testing and the blur appearance still need browser QA.
let overlayHeight = 160;
const observations: Array<{
  target?: Element;
  resize: ResizeObserverCallback;
  disconnect: ReturnType<typeof vi.fn>;
}> = [];

beforeEach(() => {
  overlayHeight = 160;
  observations.length = 0;
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.hasAttribute('data-chat-composer-overlay')
        ? overlayHeight
        : 0;
    }
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      record: (typeof observations)[number];
      constructor(resize: ResizeObserverCallback) {
        this.record = { resize, disconnect: vi.fn() };
        observations.push(this.record);
      }
      observe(target: Element) {
        this.record.target = target;
      }
      disconnect() {
        this.record.disconnect();
      }
    }
  );
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function resize(height: number) {
  act(() => {
    overlayHeight = height;
    for (const observation of observations) {
      if (observation.target?.hasAttribute('data-chat-composer-overlay')) {
        observation.resize([], {} as ResizeObserver);
      }
    }
  });
}

function Fixture({
  visible = true,
  ...props
}: Partial<ChatInputBarProps> & { visible?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <ChatComposerLayout
      composer={visible && <ChatInputBar onSubmit={() => false} {...props} />}
    >
      <div
        ref={scrollRef}
        data-testid="scroll"
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <button type="button">最后一条消息</button>
        <ChatComposerSpacer scrollRef={scrollRef} />
      </div>
    </ChatComposerLayout>
  );
}

function mockScrollGeometry(scroll: HTMLElement, top: number) {
  Object.defineProperties(scroll, {
    clientHeight: { configurable: true, value: 400 },
    scrollHeight: {
      configurable: true,
      get: () =>
        1000 + Number(scroll.querySelector('svg')?.getAttribute('height') ?? 0),
    },
  });
  scroll.scrollTop = top;
}

describe('floating composer layout contract', () => {
  it('overlays a single editor on the full scroll viewport and makes gutters transparent/pass-through', () => {
    const { container } = render(<Fixture lightBg />);
    const overlay = container.querySelector('[data-chat-composer-overlay]');
    const scroll = screen.getByTestId('scroll');
    const card = container.querySelector('.backdrop-blur-3xl');
    expect(overlay).toHaveClass(
      'absolute',
      'inset-x-0',
      'bottom-0',
      'pointer-events-none',
      'bg-transparent',
      'max-h-[60%]'
    );
    expect(scroll.parentElement).toBe(overlay?.parentElement);
    expect(scroll).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    expect(card?.parentElement).toHaveClass(
      'pointer-events-none',
      'bg-transparent',
      'min-h-0'
    );
    expect(card).toHaveClass(
      'pointer-events-auto',
      'overflow-y-auto',
      'rounded-3xl',
      'supports-[backdrop-filter:blur(0)]:bg-card/85'
    );
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    expect(container.querySelector('[style]')).toBeNull();
    const spacer = scroll.lastElementChild;
    expect(spacer).toHaveAttribute('height', '160');
    expect(spacer).toHaveAttribute('aria-hidden', 'true');
    expect(spacer).toHaveAttribute('focusable', 'false');
  });

  it('tracks grow/shrink from multiline, attachments, previews and window resizing without remounting the draft', () => {
    const { container, rerender } = render(<Fixture />);
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '# 原文\n\n多行内容' },
    });
    resize(260);
    expect(
      container.querySelector('[data-chat-composer-spacer]')
    ).toHaveAttribute('height', '260');
    rerender(<Fixture uploadedFiles={[{ name: '图.png', size: 1 }]} />);
    resize(340);
    expect(
      container.querySelector('[data-chat-composer-spacer]')
    ).toHaveAttribute('height', '340');
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    resize(200);
    expect(
      container.querySelector('[data-chat-composer-spacer]')
    ).toHaveAttribute('height', '200');
    fireEvent.click(screen.getByRole('button', { name: '返回编辑' }));
    expect(screen.getByRole('textbox')).toHaveValue('# 原文\n\n多行内容');
    act(() => {
      overlayHeight = 180;
      window.dispatchEvent(new Event('resize'));
    });
    expect(
      container.querySelector('[data-chat-composer-spacer]')
    ).toHaveAttribute('height', '180');
  });

  it('keeps the last message above a growing card when the reader is at the tail', () => {
    render(<Fixture />);
    const scroll = screen.getByTestId('scroll');
    mockScrollGeometry(scroll, 760);
    resize(360);
    expect(scroll.scrollTop).toBe(scroll.scrollHeight);
  });

  it('does not pull a reader away from older messages when the card grows or shrinks', () => {
    render(<Fixture />);
    const scroll = screen.getByTestId('scroll');
    mockScrollGeometry(scroll, 200);
    resize(360);
    expect(scroll.scrollTop).toBe(200);
    resize(140);
    expect(scroll.scrollTop).toBe(200);
  });

  it('removes reserved space when the normal composer is replaced by an in-flow confirmation', () => {
    const { container, rerender } = render(<Fixture />);
    rerender(<Fixture visible={false} />);
    resize(0);
    expect(container.querySelector('[data-chat-composer-spacer]')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('disconnects measurements on unmount', () => {
    const { unmount } = render(<Fixture />);
    const measurement = observations.find((entry) =>
      entry.target?.hasAttribute('data-chat-composer-overlay')
    );
    unmount();
    expect(measurement?.disconnect).toHaveBeenCalledOnce();
  });

  it('puts task/confirmation content before the spacer in the actual shared message scroller', () => {
    const { container } = render(
      <ChatComposerLayout composer={<ChatInputBar onSubmit={() => false} />}>
        <ChatMessageList
          messages={[{ role: 'user', content: '消息' }]}
          isLoading={false}
          isThinking={false}
          footerContent={<button>确认任务</button>}
        />
      </ChatComposerLayout>
    );
    const spacer = container.querySelector('[data-chat-composer-spacer]');
    const confirmation = screen.getByRole('button', { name: '确认任务' });
    expect(confirmation.nextElementSibling).toBe(spacer);
    expect(spacer?.parentElement).toHaveClass(
      'overflow-y-auto',
      'min-h-0',
      'flex-1'
    );
  });

  it('keeps the interview handoff inside the real scroller, above its dynamic spacer', () => {
    const onOpenSolutionDesign = vi.fn();
    const { container } = render(
      <CUIDialogPanel
        sessionId="test"
        messages={[]}
        isLoading={false}
        onSendMessage={() => false}
        interviewComplete
        onOpenSolutionDesign={onOpenSolutionDesign}
      />
    );
    const card = screen.getByRole('region', { name: '访谈已完成' });
    expect(card.nextElementSibling).toBe(
      container.querySelector('[data-chat-composer-spacer]')
    );
    expect(card.parentElement).toHaveClass('overflow-y-auto');
    expect(card.closest('[data-chat-composer-overlay]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '进入解决方案设计' }));
    expect(onOpenSolutionDesign).toHaveBeenCalledOnce();
  });
});
