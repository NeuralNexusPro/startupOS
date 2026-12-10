'use client';

import type { ReactElement } from 'react';

import { cn } from '@originos/core/lib/utils';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** A passive draft preview: no HTML, embedded media, or automatic image requests. */
export const ChatMarkdownPreview = ({
  content,
  lightBg,
}: {
  content: string;
  lightBg?: boolean;
}): ReactElement => {
  return (
    <div
      role="region"
      aria-label="Markdown 预览"
      tabIndex={0}
      className={cn(
        'prose prose-sm max-h-60 min-h-24 max-w-none overflow-auto break-words px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 prose-pre:overflow-x-auto',
        lightBg
          ? 'prose-slate'
          : 'text-text-primary prose-headings:text-text-primary prose-p:text-text-primary prose-a:text-blue-500 prose-blockquote:text-text-primary prose-strong:text-text-primary prose-code:text-text-primary prose-pre:bg-muted/60 prose-pre:text-text-primary prose-li:text-text-primary prose-th:text-text-primary'
      )}
    >
      {content.trim() ? (
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          skipHtml
          urlTransform={defaultUrlTransform}
          components={{
            img: ({ alt }) => (
              <span className="text-sm opacity-70">
                [图片：{alt || '未命名'}，预览不加载]
              </span>
            ),
            a: ({ href, children }) =>
              href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              ) : (
                <span>{children}</span>
              ),
          }}
        >
          {content}
        </ReactMarkdown>
      ) : (
        <p className="text-sm opacity-70">暂无预览内容</p>
      )}
    </div>
  );
};
