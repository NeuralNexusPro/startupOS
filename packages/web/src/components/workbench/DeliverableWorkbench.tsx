'use client';

import { useLayoutEffect, useRef } from 'react';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { ReadOnlyWorkbenchHeader } from './ReadOnlyWorkbenchHeader';
import { staticReport } from './static-report';

import type { StandaloneDeliverable } from '@originos/core/modules/collaboration-runtime/facade';

export const ReadOnlyMarkdown = ({ text }: { text: string }): React.ReactElement =>
  <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml disallowedElements={['a', 'img', 'input']} unwrapDisallowed>
    {text}
  </ReactMarkdown>;

export type Preview = { kind: 'html' | 'markdown' | 'text'; content: string };

export function previewContent(file: StandaloneDeliverable, bytes: Uint8Array): Preview | undefined {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (file.artifactDisplay === 'default') {
    // An authorized row can contain arbitrary tool output. Never infer an active format from its name.
    const sample = bytes.subarray(0, 64 * 1024);
    try {
      const text = decoder.decode(sample, { stream: sample.length < bytes.length });
      if (text && !text.includes('\0')) {
        return { kind: 'text', content: sample.length === bytes.length ? text : `${text  }\n…（仅显示前 64 KiB）` };
      }
    } catch { /* Show a bounded byte sample instead. */ }
    const hex = Array.from(bytes.subarray(0, 256), byte => byte.toString(16).padStart(2, '0')).join(' ');
    return { kind: 'text', content: `二进制文件 · ${bytes.length} 字节（最多显示前 256 字节）\n${hex}` };
  }
  const text = decoder.decode(bytes);
  if (file.artifactDisplay === 'markdown') { return { kind: 'markdown', content: text }; }
  const content = staticReport(text);
  return content ? { kind: 'html', content } : undefined;
}

interface Props {
  file: StandaloneDeliverable;
  preview: Preview;
  onBack: () => void;
}

// Native modal keeps keyboard navigation inside this workbench without giving the document a bridge.
export const DeliverableWorkbench = ({ file, preview, onBack }: Props): React.ReactElement => {
  const dialog = useRef<HTMLDialogElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (panel.showModal) { panel.showModal(); }
    else { panel.open = true; }
    back.current?.focus();
    // A click in an opaque-origin document otherwise traps Escape inside the sandbox.
    // Restore the host control without reaching into the report or enabling scripts.
    let timer: number | undefined;
    function returnFocus(): void {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (frame.current && document.activeElement === frame.current) { back.current?.focus({ preventScroll: true }); }
      }, 0);
    }
    window.addEventListener('blur', returnFocus);
    return (): void => {
      window.removeEventListener('blur', returnFocus);
      window.clearTimeout(timer);
      panel.close?.();
    };
  }, []);
  return <dialog ref={dialog} aria-label={`交付物预览 · ${file.displayName}`}
    className="m-auto h-full max-h-full w-full max-w-5xl overflow-hidden bg-card p-0 text-card-foreground shadow-xl backdrop:bg-black/40 sm:h-5/6 sm:w-5/6 sm:rounded-lg"
    onCancel={event => { event.preventDefault(); onBack(); }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onBack(); }
    }}>
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <ReadOnlyWorkbenchHeader title={file.displayName} onBack={onBack} backRef={back}>
        {file.state === 'pending_hitl' && <span className="text-xs font-medium text-yellow-600">待验收</span>}
      </ReadOnlyWorkbenchHeader>
      {preview.kind === 'html'
        ? <iframe ref={frame} sandbox="" referrerPolicy="no-referrer" title={file.displayName} srcDoc={preview.content}
          className="min-h-0 w-full flex-1 border-0 bg-white" />
        : <article tabIndex={0} className="prose min-h-0 max-w-none flex-1 overflow-auto break-words p-4 dark:prose-invert">
          {preview.kind === 'markdown' ? <ReadOnlyMarkdown text={preview.content} />
            : <pre className="whitespace-pre-wrap break-all">{preview.content}</pre>}
        </article>}
    </div>
  </dialog>;
};
