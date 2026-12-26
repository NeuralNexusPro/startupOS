'use client';

import {
  useState,
  useRef,
  useEffect,
  useId,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';

import { cn } from '@originos/core/lib/utils';
import {
  ArrowUp,
  Paperclip,
  X,
  Loader2,
  ListTodo,
  Eye,
  Pencil,
  Square,
} from 'lucide-react';

import { ChatMarkdownPreview } from './chat-markdown-preview';

export interface UploadedFileDisplay {
  name: string;
  path?: string;
  size: number;
  inputArtifactId?: string;
  mimeType?: string;
  statusLabel?: string;
}

export interface ChatInputBarProps {
  /** Only false or a rejection means not accepted. The raw Markdown is never trimmed. */
  onSubmit: (message: string) => void | boolean | Promise<void | boolean>;
  /** Controlled drafts are cleared by their owner after acceptance. */
  value?: string;
  onValueChange?: (value: string) => void;
  inputLabel?: string;
  submitLabel?: string;
  /** Count trimmed Unicode code points without truncating edits or IME input. */
  maxCharacters?: number;
  disabled?: boolean;
  placeholder?: string;
  onUpload?: () => void | Promise<void>;
  /** Upload ownership and late-result isolation remain the caller's responsibility. */
  onPasteFiles?: (files: File[]) => void | Promise<void>;
  className?: string;
  onStop?: () => void;
  isGenerating?: boolean;
  lightBg?: boolean;
  uploadedFiles?: UploadedFileDisplay[];
  /** Allow a successfully uploaded document to be sent without a caption. */
  allowFileOnly?: boolean;
  onRemoveFile?: (index: number) => void;
  uploadError?: string | null;
  uploading?: boolean;
  onCreateTask?: () => void;
  createTaskDisabled?: boolean;
  /** Effective session capability; undefined preserves compatibility with older callers. */
  supportsVision?: boolean;
  /** Change when the conversation/draft owner changes. Resets local draft and pending UI. */
  draftKey?: string | number;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImage(file: UploadedFileDisplay): boolean {
  return file.mimeType
    ? file.mimeType.toLowerCase().startsWith('image/')
    : /\.(png|jpe?g|webp|gif|avif|bmp|svg|heic|heif|tiff?)$/i.test(file.name);
}

/** Keying the local editor also isolates completions after A -> B -> A switches. */
export const ChatInputBar = (props: ChatInputBarProps): ReactElement => {
  return <ChatInputDraft key={props.draftKey} {...props} />;
};

const ChatInputDraft = ({
  onSubmit,
  value,
  onValueChange,
  inputLabel = '消息',
  submitLabel,
  maxCharacters,
  disabled,
  placeholder = '输入消息...',
  onUpload,
  onPasteFiles,
  className,
  onStop,
  isGenerating,
  lightBg = false,
  uploadedFiles = [],
  allowFileOnly = false,
  onRemoveFile,
  uploadError,
  uploading,
  onCreateTask,
  createTaskDisabled = false,
  supportsVision,
}: ChatInputBarProps): ReactElement => {
  const [localInput, setLocalInput] = useState('');
  const input = value ?? localInput;
  const [preview, setPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pasteCount, setPasteCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const revision = useRef(0);
  const submitLock = useRef(false);
  const pasteLock = useRef(0);
  const mounted = useRef(true);
  const statusId = useId();
  const tooltipId = useId();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Native rows avoid inline sizing styles; measurement includes wrapped lines.
  useEffect(() => {
    const element = textarea.current;
    if (!element) {
      return;
    }
    const resize = (): void => {
      element.rows = 2;
      const style = getComputedStyle(element);
      const lineHeight = parseFloat(style.lineHeight) || 24;
      const padding =
        (parseFloat(style.paddingTop) || 0) +
        (parseFloat(style.paddingBottom) || 0);
      element.rows = Math.min(
        10,
        Math.max(2, Math.ceil((element.scrollHeight - padding) / lineHeight))
      );
    };
    resize();
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(resize);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [input, preview]);

  const busyUploading = Boolean(uploading) || pasteCount > 0;
  const hasImage = uploadedFiles.some(isImage);
  const canSendWithoutText = allowFileOnly ? uploadedFiles.length > 0 : hasImage;
  const trimmed = input.trim();
  const length = maxCharacters === undefined ? 0 : Array.from(trimmed).length;
  const overLimit = maxCharacters !== undefined && length > maxCharacters;
  const canSend =
    (trimmed.length > 0 || canSendWithoutText) &&
    !overLimit &&
    !(allowFileOnly && uploadError) &&
    !disabled &&
    !isGenerating &&
    !busyUploading &&
    !submitting;

  const updateDraft = (next: string): void => {
    revision.current += 1;
    if (value === undefined) { setLocalInput(next); }
    onValueChange?.(next);
  };

  const handleSubmit = async (): Promise<void> => {
    if (
      !canSend ||
      submitLock.current ||
      pasteLock.current > 0 ||
      composing.current
    ) {
      return;
    }
    if (hasImage && supportsVision === false) {
      setError('当前模型不支持图片识别');
      return;
    }
    const submittedRevision = revision.current;
    submitLock.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const accepted = await onSubmit(input);
      if (!mounted.current) {
        return;
      }
      if (accepted === false) {
        setError('消息未发送，请重试');
      } else if (revision.current === submittedRevision) {
        if (value === undefined) { updateDraft(''); }
        setPreview(false);
      }
    } catch (error) {
      if (mounted.current) {
        setError(error instanceof Error ? error.message : '发送失败，草稿已保留，请重试');
      }
    } finally {
      submitLock.current = false;
      if (mounted.current) {
        setSubmitting(false);
      }
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) {
      if (event.key === 'Escape') { event.stopPropagation(); }
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) { return; }
    event.preventDefault();
    void handleSubmit();
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    // Use one clipboard representation only: browsers expose images in both lists.
    const items = Array.from(event.clipboardData.items ?? []);
    const itemFiles = items
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    const files = (
      itemFiles.length ? itemFiles : Array.from(event.clipboardData.files ?? [])
    ).filter(
      (file): file is File => file !== null && file.type.startsWith('image/')
    );
    if (!files.length) {
      return;
    }
    // Keep the browser's native text insertion (selection, newlines and undo included).
    if (!onPasteFiles) {
      setError('当前输入不支持图片附件');
      return;
    }
    pasteLock.current += 1;
    setPasteCount(pasteLock.current);
    setError(null);
    void (async () => {
      try {
        await onPasteFiles(files);
      } catch (error) {
        if (mounted.current) {
          setError('图片上传失败，请重试');
        }
      } finally {
        pasteLock.current -= 1;
        if (mounted.current) {
          setPasteCount(pasteLock.current);
        }
      }
    })();
  };

  const toolClass = cn(
    'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-40',
    lightBg
      ? 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
      : 'text-text-secondary hover:bg-muted/70 hover:text-text-primary'
  );

  return (
    <div className={cn('pointer-events-none flex min-h-0 min-w-0 flex-col bg-transparent px-4 py-3', className)}>
      <div
        className={cn(
          'pointer-events-auto min-h-0 min-w-0 overflow-y-auto rounded-3xl border shadow-lg backdrop-blur-3xl transition-colors focus-within:ring-1 focus-within:ring-blue-500/40',
          lightBg
            ? 'border-border/40 bg-card/95 text-foreground shadow-slate-900/5 supports-[backdrop-filter:blur(0)]:bg-card/85'
            : 'border-border/40 bg-inputDark/95 text-text-primary shadow-black/10 supports-[backdrop-filter:blur(0)]:bg-inputDark/85'
        )}
      >
        {uploadedFiles.length > 0 && (
          <div
            className="flex max-h-32 flex-wrap gap-2 overflow-auto px-4 pt-3"
            aria-label="已上传附件"
          >
            {uploadedFiles.map((file, index) => (
              <span
                key={`${file.path ?? file.name}-${index}`}
                className={cn(
                  'inline-flex min-w-0 max-w-full items-center gap-2 rounded-xl border px-3 py-2 text-xs',
                  lightBg
                    ? 'border-border/40 bg-card/40'
                    : 'border-border/70 bg-muted/50'
                )}
              >
                <Paperclip className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="min-w-0 truncate" title={file.name}>
                  {file.name}
                </span>
                <span className="shrink-0 opacity-60">
                  {formatFileSize(file.size)}
                </span>
                {file.statusLabel && <span className="shrink-0">{file.statusLabel}</span>}
                {onRemoveFile && (
                  <button
                    type="button"
                    onClick={() => onRemoveFile(index)}
                    aria-label={`移除附件 ${file.name}`}
                    disabled={submitting}
                    className="shrink-0 rounded-full p-1 transition-colors hover:bg-blue-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        {preview ? (
          <ChatMarkdownPreview content={input} lightBg={lightBg} />
        ) : (
          <textarea
            ref={textarea}
            rows={2}
            autoFocus
            value={input}
            onChange={(event) => updateDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onPaste={handlePaste}
            placeholder={placeholder}
            aria-label={inputLabel}
            aria-invalid={overLimit || undefined}
            aria-describedby={statusId}
            disabled={disabled || isGenerating}
            className={cn(
              'block max-h-60 w-full min-w-0 resize-none overflow-y-auto border-0 bg-transparent px-4 py-3 text-sm leading-6 outline-none disabled:opacity-40',
              lightBg
                ? 'text-foreground placeholder:text-muted-foreground'
                : 'text-text-primary placeholder:text-text-secondary'
            )}
          />
        )}
        <div
          id={statusId}
          aria-live="polite"
          aria-atomic="true"
          className="px-4"
        >
          {busyUploading && (
            <p className="mb-2 flex items-center gap-2 text-xs opacity-70">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              上传中...
            </p>
          )}
          {(error || uploadError) && (
            <p className="mb-2 break-words rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-600">
              {error || uploadError}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-3 pt-1">
          <div className="flex flex-wrap items-center gap-1">
            {onUpload && (
              <button
                type="button"
                onClick={async () => {
                  setError(null);
                  try {
                    await onUpload();
                  } catch (cause) {
                    if (mounted.current) {
                      setError(cause instanceof Error ? cause.message : '添加附件失败，请重试');
                    }
                  }
                }}
                disabled={busyUploading}
                className={toolClass}
                title="上传文件"
                aria-label="上传文件"
              >
                <Paperclip className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setPreview((value) => !value)}
              className={toolClass}
              title={preview ? '返回编辑' : 'Markdown 预览'}
              aria-label={preview ? '返回编辑' : 'Markdown 预览'}
              aria-pressed={preview}
            >
              {preview ? (
                <Pencil className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
            {onCreateTask && (
              <div className="group relative shrink-0">
                <button
                  type="button"
                  onClick={onCreateTask}
                  disabled={createTaskDisabled || disabled || isGenerating}
                  className={toolClass}
                  aria-label="创建任务"
                  aria-describedby={tooltipId}
                >
                  <ListTodo className="h-4 w-4" aria-hidden="true" />
                </button>
                <span
                  id={tooltipId}
                  role="tooltip"
                  className="pointer-events-none absolute bottom-full left-0 z-50 mb-2 whitespace-nowrap rounded-lg bg-gray-900 px-2 py-1 text-xs text-white opacity-0 shadow transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
                >
                  创建任务
                </span>
              </div>
            )}
          </div>
          {maxCharacters !== undefined && (
            <span aria-live="polite" className={cn('text-xs', overLimit ? 'text-red-600' : 'text-muted-foreground')}>
              {input && !trimmed && !canSendWithoutText ? `请输入${inputLabel}` : `${length} / ${maxCharacters}`}
            </span>
          )}
          {onStop && isGenerating ? (
            <button
              type="button"
              onClick={onStop}
              title="停止生成"
              aria-label="停止生成"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-red-500 text-white transition-colors hover:bg-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2"
            >
              <Square className="h-3 w-3 fill-current" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                void handleSubmit();
              }}
              disabled={!canSend}
              title={submitLabel ?? '发送消息'}
              aria-label={submitLabel ?? '发送消息'}
              className={cn(
                'flex h-9 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white shadow-sm transition-colors hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40',
                submitLabel ? 'gap-1 px-3 text-sm' : 'w-9'
              )}
            >
              {submitLabel}
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
