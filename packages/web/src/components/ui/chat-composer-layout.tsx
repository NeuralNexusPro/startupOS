'use client';

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';

import { cn } from '@originos/core/lib/utils';

const ComposerHeightContext = createContext(0);

export interface ChatComposerLayoutProps {
  children: ReactNode;
  composer: ReactNode;
  className?: string;
}

/**
 * The parent must have a bounded height. Children own a min-h-0/flex-1 scroll
 * viewport with ChatComposerSpacer as its last child (after task/confirmation
 * cards). The composer is out of flow; only its card enables pointer events.
 * Measure the visible overlay, including its gutters, on every size change.
 * Keep 40% of even a short viewport available for messages; the card scrolls
 * internally when its editor/attachments would otherwise fill the viewport.
 */
export const ChatComposerLayout = ({
  children,
  composer,
  className,
}: ChatComposerLayoutProps): ReactElement => {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) {
      return;
    }
    // offsetHeight uses layout pixels even when a window has a scale transform.
    const measure = (): void => setHeight(overlay.offsetHeight);
    measure();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(overlay);
    window.addEventListener('resize', measure);
    return (): void => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  return (
    <ComposerHeightContext.Provider value={height}>
      <div
        data-chat-composer-layout
        className={cn(
          'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
          className
        )}
      >
        {children}
        <div
          ref={overlayRef}
          data-chat-composer-overlay
          className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex max-h-[60%] flex-col bg-transparent"
        >
          {composer}
        </div>
      </div>
    </ComposerHeightContext.Provider>
  );
};

/** Native SVG height reserves exact layout space without inline CSS or a second editor. */
export const ChatComposerSpacer = ({
  scrollRef,
}: {
  scrollRef: RefObject<HTMLDivElement>;
}): ReactElement | null => {
  const height = useContext(ComposerHeightContext);
  const previousHeight = useRef(height);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (scroll && height !== previousHeight.current) {
      const previousDistance =
        scroll.scrollHeight -
        height +
        previousHeight.current -
        scroll.clientHeight -
        scroll.scrollTop;
      // Follow composer growth only when reading the tail; preserve history position.
      if (previousDistance <= 80) {
        scroll.scrollTop = scroll.scrollHeight;
      }
    }
    previousHeight.current = height;
  }, [height, scrollRef]);

  return height > 0 ? (
    <svg
      data-chat-composer-spacer
      aria-hidden="true"
      focusable="false"
      width="1"
      height={height}
      className="pointer-events-none block w-full shrink-0"
    />
  ) : null;
};
