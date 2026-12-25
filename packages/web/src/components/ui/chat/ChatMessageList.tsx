'use client';

import { useRef, useEffect, useMemo } from 'react';
import { Loader2, Wrench } from 'lucide-react';
import type { AgentContextTokenEstimate, AgentTokenUsage } from '@originos/core/types';
import { summarizeSessionTokenUsage } from '@originos/core/lib/integrations/pi-agent/token-usage';
import { cn } from '@originos/core/lib/utils';
import { ChatComposerSpacer } from '../chat-composer-layout';
import { sanitizeAgentDisplayContent } from '@originos/core/lib/integrations/pi-agent/display-content';
import ToolExecutionFrame, { type ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import { MarkdownContent, extractAskUserQuestionPayload, parseAskUserQuestion, removeYamlBlock, AskUserQuestionComponent, type ChatMessageData } from '@/components/ui/chat-message';

// ============================================================================
// Types
// ============================================================================

export interface ChatMessageItem extends ChatMessageData {
  id?: string;
  userAttachments?: React.ReactNode;
  usage?: AgentTokenUsage;
  contextTokenEstimate?: AgentContextTokenEstimate;
}

export interface ChatMessageListProps {
  messages: ChatMessageItem[];
  /** Agent is thinking (processing request, no content yet) */
  isLoading: boolean;
  /** Agent is actively generating content */
  isThinking: boolean;
  /** Tool execution list (optional — some dialogs don't have tools) */
  toolExecutions?: ToolExecution[];
  onOpenToolInWorkbench?: (execution: ToolExecution) => void;
  /** Callback for AskUserQuestion answers */
  onQuestionAnswer?: (messageIndex: number | string, selectedLabels: string[]) => void;
  /** Set of already-answered question indices */
  answeredQuestions?: Set<number | string>;
  /** Custom empty state */
  emptyState?: React.ReactNode;
  /** Whether to show timestamps on messages */
  showTimestamps?: boolean;
  /** Custom className for the scroll container */
  className?: string;
  /** Content wrapper className for each assistant message */
  assistantMessageClassName?: string;
  /** Additional content to render inside each assistant message bubble (e.g. ThinkingProcess) */
  assistantMessageExtra?: (message: ChatMessageItem, index: number) => React.ReactNode;
  /** Message indices to skip rendering (e.g. hidden system messages) */
  skipIndices?: Set<number>;
  /** Interactive task content rendered inside the conversation scroll area. */
  footerContent?: React.ReactNode;
  /** Force the restored conversation into view when its session becomes ready. */
  scrollToBottomKey?: string;
}

// ============================================================================
// Streaming animation components
// ============================================================================

function StreamingDots() {
  return (
    <div className="flex items-center gap-1.5">
      <span className="w-2 h-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '0ms' }} />
      <span className="w-2 h-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '150ms' }} />
      <span className="w-2 h-2 rounded-full bg-primary animate-bounce" style={{ animationDelay: '300ms' }} />
    </div>
  );
}

function parseToolQuestion(toolExecution: ToolExecution) {
  const fromArgs = extractAskUserQuestionPayload(toolExecution.args);
  if (fromArgs) return fromArgs;

  const fromResult = extractAskUserQuestionPayload(toolExecution.result);
  if (fromResult) return fromResult;

  if (typeof toolExecution.result === 'string') {
    return parseAskUserQuestion(toolExecution.result);
  }

  const result = toolExecution.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
  const contentText = result?.content?.find((content) => content.type === 'text')?.text ?? '';
  if (!contentText) return null;

  return parseAskUserQuestion(contentText);
}

// ============================================================================
// ChatMessageList Component
// ============================================================================

export type ChatTranscriptEntry = {
  id: string;
  role: 'assistant';
  content: string;
  timestamp: number;
} | { id: string; tools: ToolExecution[] };

export interface ChatTranscript {
  entries: ChatTranscriptEntry[];
  label: string;
  truncated: boolean;
  emptyText: string;
  context?: React.ReactNode;
  outcome?: React.ReactNode;
}

const ChatTools = ({ tools, onOpen, children, recorded }: {
  tools: ToolExecution[];
  onOpen?: (tool: ToolExecution) => void;
  children?: React.ReactNode;
  recorded?: boolean;
}): JSX.Element => {
  return (
    <div className="flex min-w-0 items-start justify-start gap-2">
      <div className="mt-3 size-2 shrink-0 rounded-full bg-primary" />
      <div className={cn('min-w-0 max-w-[85%] rounded-2xl rounded-tl-sm border px-4 py-3 text-sm',
        recorded ? 'border-border bg-card text-card-foreground' : 'border-white/40 bg-white/60')}>
        <div className={cn('mb-2 flex items-center gap-1.5 text-xs', recorded ? 'text-muted-foreground' : 'text-gray-500')}>
          <Wrench aria-hidden="true" className="size-3" />
          <span className="font-medium">工具执行</span>
        </div>
        <ToolExecutionFrame executions={tools} onOpenInWorkbench={onOpen} />
        {children}
      </div>
    </div>
  );
};

const emptyChat: ChatMessageListProps = { messages: [], isLoading: false, isThinking: false };

export const ChatMessageList = (props: ChatMessageListProps | { transcript: ChatTranscript }): JSX.Element => {
  const transcript = 'transcript' in props ? props.transcript : undefined;
  const {
    messages,
    isLoading,
    isThinking,
    toolExecutions,
    onOpenToolInWorkbench,
    onQuestionAnswer,
    answeredQuestions = new Set(),
    emptyState,
    showTimestamps = false,
    className,
    assistantMessageClassName,
    assistantMessageExtra,
    skipIndices = new Set(),
    footerContent,
    scrollToBottomKey,
  }: ChatMessageListProps = 'transcript' in props ? emptyChat : props;
  const entries: (ChatTranscriptEntry | ChatMessageItem)[] = transcript?.entries ?? messages;
  const listRef = useRef<HTMLDivElement>(null);
  const prevLengthRef = useRef(0);
  const lastScrollTimeRef = useRef(0);
  const isNearBottomRef = useRef(true);
  const pendingScrollFrameRef = useRef<number | null>(null);
  const usageKey = messages.flatMap((message) => message.usage
    ? [`${message.usage.input}:${message.usage.output}:${message.usage.cacheRead}:${message.usage.cacheWrite}:${message.usage.totalTokens}`]
    : []).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- usageKey changes only on session load/message_end.
  const tokenUsage = useMemo(() => summarizeSessionTokenUsage(messages), [usageKey]);
  const contextEstimate = [...messages].reverse().find((message) => message.contextTokenEstimate)?.contextTokenEstimate;

  const SCROLL_THROTTLE_MS = 100;
  const BOTTOM_THRESHOLD_PX = 80;

  const scheduleScroll = (force = false) => {
    if (!force && !isNearBottomRef.current) return;
    const now = Date.now();
    if (!force && now - lastScrollTimeRef.current < SCROLL_THROTTLE_MS) return;
    lastScrollTimeRef.current = now;
    if (pendingScrollFrameRef.current !== null) {
      if (!force) return;
      cancelAnimationFrame(pendingScrollFrameRef.current);
    }
    pendingScrollFrameRef.current = requestAnimationFrame(() => {
      pendingScrollFrameRef.current = null;
      const list = listRef.current;
      if (!list || (!force && !isNearBottomRef.current)) return;
      if (list.scrollTo) { list.scrollTo({ top: list.scrollHeight, behavior: 'auto' }); }
      else { list.scrollTop = list.scrollHeight; }
      isNearBottomRef.current = true;
    });
  };

  const handleScroll = () => {
    const list = listRef.current;
    if (!list) return;
    const distanceFromBottom = list.scrollHeight - list.scrollTop - list.clientHeight;
    isNearBottomRef.current = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
  };

  const handleAttachmentResize = (): void => {
    // Images can finish loading after the new-message scroll, even mid-stream.
    lastScrollTimeRef.current = 0;
    scheduleScroll();
  };

  useEffect(() => () => {
    if (pendingScrollFrameRef.current !== null) {
      cancelAnimationFrame(pendingScrollFrameRef.current);
    }
  }, []);

  // Auto-scroll on new messages
  const recordedEntries = transcript?.entries;
  useEffect(() => {
    if (recordedEntries) {
      const list = listRef.current;
      if (list && isNearBottomRef.current) { list.scrollTop = list.scrollHeight; }
      return;
    }
    if (messages.length > prevLengthRef.current) {
      lastScrollTimeRef.current = 0; // reset throttle for new messages
      scheduleScroll(true);
    }
    prevLengthRef.current = messages.length;
  }, [messages.length, recordedEntries, transcript?.outcome]);

  useEffect(() => {
    if (!scrollToBottomKey) return;
    // Wait for the restored history to render inside the scroll container.
    const frame = requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list) return;
      list.scrollTop = list.scrollHeight;
      isNearBottomRef.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [scrollToBottomKey]);

  // Also scroll on streaming content updates (throttled)
  useEffect(() => {
    const hasStreaming = messages.some(m => m.isStreaming);
    if (hasStreaming) scheduleScroll();
  }, [messages]);

  // Also scroll when tool executions change
  useEffect(() => {
    scheduleScroll();
  }, [toolExecutions]);

  // A question is an actionable turn boundary: bring its card into view even
  // when earlier assistant content has moved the viewport away from the bottom.
  const pendingQuestionKey = (toolExecutions ?? [])
    .filter(tool => tool.name === 'ask_user_question' && tool.status !== 'error'
      && !answeredQuestions.has(`tool-question-${tool.id}`) && parseToolQuestion(tool))
    .map(tool => tool.id).join('|');
  useEffect(() => {
    if (pendingQuestionKey) scheduleScroll(true);
  }, [pendingQuestionKey]);

  // Keep an interactive task form/card in view when it is opened or updated.
  const hasFooterContent = Boolean(footerContent);
  useEffect(() => {
    if (hasFooterContent) scheduleScroll(true);
  }, [hasFooterContent]);

  // Determine if we should show thinking/loading indicators
  const lastMsg = messages[messages.length - 1];
  const hasStreamingMsg = lastMsg?.role === 'assistant' && lastMsg?.isStreaming;
  // 末尾消息为空且非流式的 assistant 占位时，只显示「正在处理...」气泡（两个指示器互斥）
  const showProcessingPlaceholder = isThinking
    && lastMsg?.role === 'assistant'
    && !lastMsg?.isStreaming
    && !lastMsg?.content;
  const showThinkingIndicator = isThinking && !hasStreamingMsg && !showProcessingPlaceholder;

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {tokenUsage && (
        <details className="shrink-0 border-b border-gray-200/60 px-4 py-2 text-xs text-gray-500">
          <summary className="cursor-pointer select-none">
            Token {tokenUsage.totalTokens.toLocaleString()} · 输入 {tokenUsage.input.toLocaleString()} · 输出 {tokenUsage.output.toLocaleString()} · 缓存读 {tokenUsage.cacheRead.toLocaleString()} · 缓存写 {tokenUsage.cacheWrite.toLocaleString()}
          </summary>
          {contextEstimate && (
            <div className="mt-1 pl-3 text-gray-400">
              上下文估算 {contextEstimate.total.toLocaleString()} · 系统 {contextEstimate.stableSystem.toLocaleString()} · 会话 {contextEstimate.sessionContext.toLocaleString()} · 召回 {contextEstimate.turnRecall.toLocaleString()} · 历史 {contextEstimate.history.toLocaleString()}
            </div>
          )}
        </details>
      )}
      <div
        ref={listRef}
        onScroll={handleScroll}
        role={transcript ? 'region' : undefined}
        aria-label={transcript?.label}
        tabIndex={transcript ? 0 : undefined}
        className={cn('min-h-0 flex-1 overflow-y-auto space-y-4 bg-transparent px-4 py-5',
          transcript && 'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring')}
      >
      {/* Empty state */}
      {transcript?.context}
      {transcript?.truncated && <p className="text-center text-xs text-muted-foreground">仅显示最近的记录，较早的内容已裁剪。</p>}
      {transcript && entries.length === 0 && <p className="text-center text-sm text-muted-foreground">{transcript.emptyText}</p>}
      {!transcript && messages.length === 0 && !isLoading && !isThinking && (
        emptyState || (
          <div className="text-center text-gray-500 text-sm">
            开始对话...
          </div>
        )
      )}

      {/* Messages */}
      {entries.map((entry, index) => {
        if ('tools' in entry) { return <ChatTools key={entry.id} tools={entry.tools} recorded />; }
        const msg: ChatMessageItem = entry;
        // Skip indices (e.g. hidden system messages)
        if (skipIndices.has(index)) return null;

        const key = msg.id || `msg-${index}`;
        const isUser = msg.role === 'user';

        if (isUser) {
          const hasText = msg.content.trim().length > 0;
          if (!hasText && !msg.userAttachments) {
            return null;
          }
          const timestamp = showTimestamps && msg.timestamp !== undefined
            ? new Date(msg.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
            : null;
          return (
            <div key={key} className="flex min-w-0 flex-col items-end gap-2">
              {msg.userAttachments && (
                <div
                  className="min-w-0 max-w-[85%]"
                  onLoadCapture={handleAttachmentResize}
                  onErrorCapture={handleAttachmentResize}
                >
                  {msg.userAttachments}
                </div>
              )}
              {hasText ? (
                <div className="min-w-0 max-w-[85%] rounded-2xl rounded-tr-sm px-4 py-3 text-sm bg-primary text-white">
                  <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                  {timestamp && <div className="mt-1 text-xs text-white/60">{timestamp}</div>}
                </div>
              ) : timestamp && <div className="text-xs text-muted-foreground">{timestamp}</div>}
            </div>
          );
        }

        const safeContent = sanitizeAgentDisplayContent(msg.content);

        // Skip empty non-streaming assistant messages
        if (!safeContent && !msg.isStreaming) return null;

        // Parse AskUserQuestion
        const parsedQuestion = onQuestionAnswer ? parseAskUserQuestion(safeContent) : null;
        const isAnswered = answeredQuestions.has(index);
        const displayContent = parsedQuestion ? removeYamlBlock(safeContent) : safeContent;

        return (
          <div key={key} className="flex min-w-0 justify-start gap-2 items-start">
            <div className="w-2 h-2 rounded-full bg-primary mt-3 shrink-0" />
            <div className={cn('min-w-0 max-w-[85%] rounded-2xl rounded-tl-sm px-4 py-3 text-sm border', transcript ? 'border-border bg-card text-card-foreground' : 'border-white/40 bg-white/60 text-gray-900', assistantMessageClassName)}>
              {assistantMessageExtra?.(msg, index)}
              {transcript && displayContent && (
                <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{displayContent}</p>
              )}
              {!transcript && displayContent && (
                <div className="prose prose-sm max-w-none prose-p:leading-relaxed">
                  <MarkdownContent content={displayContent} isStreaming={msg.isStreaming} />
                </div>
              )}
              {msg.isStreaming && !displayContent && (
                <StreamingDots />
              )}
              {parsedQuestion && onQuestionAnswer && !isAnswered && (
                <AskUserQuestionComponent
                  parsedQuestion={parsedQuestion}
                  onAnswer={onQuestionAnswer.bind(null, index)}
                  disabled={false}
                />
              )}
              {transcript && msg.timestamp !== undefined && (
                <div className="mt-1 text-xs tabular-nums text-muted-foreground">{new Date(msg.timestamp).toLocaleTimeString('zh-CN')}</div>
              )}
              {showTimestamps && !!msg.timestamp && (
                <div className="text-xs mt-1 text-gray-500">
                  {new Date(msg.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                </div>
              )}
            </div>
          </div>
        );
      })}

      {/* Thinking indicator (no streaming content yet) */}
      {showThinkingIndicator && (
        <div className="flex justify-start gap-2 items-start">
          <div className="w-2 h-2 rounded-full bg-primary mt-3 shrink-0" />
          <div className="rounded-2xl rounded-tl-sm px-4 py-3 bg-white/60 border border-white/40">
            <StreamingDots />
          </div>
        </div>
      )}

      {/* Processing indicator (thinking with placeholder assistant message) */}
      {showProcessingPlaceholder && (
        <div className="flex justify-start gap-2 items-start">
          <div className="w-2 h-2 rounded-full bg-primary mt-3 shrink-0" />
          <div className="rounded-2xl rounded-tl-sm px-4 py-3 text-sm bg-white/60 border border-white/40 text-gray-500">
            <div className="flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              <span className="text-xs">正在处理...</span>
            </div>
          </div>
        </div>
      )}

      {/* Tool execution frames */}
      {toolExecutions && toolExecutions.length > 0 && (
        <ChatTools tools={toolExecutions} onOpen={onOpenToolInWorkbench}>
          {/* AskUserQuestion tool args/results rendered as interactive cards */}
          {toolExecutions
            .filter(t => t.name === 'ask_user_question')
            .map((toolExec) => {
              const parsed = parseToolQuestion(toolExec);
              if (!parsed) { return null; }
              const questionKey = `tool-question-${toolExec.id}`;
              const isAnswered = answeredQuestions.has(questionKey);
              return (
                <div key={toolExec.id} className="mt-3 pt-3 border-t border-gray-200/50">
                  {parsed && onQuestionAnswer && !isAnswered && (
                    <AskUserQuestionComponent
                      parsedQuestion={parsed}
                      onAnswer={onQuestionAnswer.bind(null, questionKey)}
                      disabled={toolExec.status === 'error'}
                    />
                  )}
                </div>
              );
            })}
        </ChatTools>
      )}

      {transcript?.outcome}
      {footerContent}
      <ChatComposerSpacer scrollRef={listRef} />
      </div>
    </div>
  );
};
