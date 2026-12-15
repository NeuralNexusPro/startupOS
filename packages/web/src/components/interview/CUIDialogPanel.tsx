'use client';

import { useState, useEffect, useRef } from 'react';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import { ChatMessageList } from '@/components/ui/chat';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { ChatComposerLayout } from '@/components/ui/chat-composer-layout';
import type { ChatImageReference } from '@originos/core/types/chat-image';
import { useChatAttachments } from '@/lib/hooks/use-file-upload';
import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import type { AgentContextTokenEstimate, AgentTokenUsage } from '@originos/core/types';

interface Message {
  role: 'user' | 'assistant';
  content: string;
  images?: ChatImageReference[];
  timestamp: number;
  isStreaming?: boolean;
  usage?: AgentTokenUsage;
  contextTokenEstimate?: AgentContextTokenEstimate;
}

interface CUIDialogPanelProps {
  sessionId: string | null;
  messages: Message[];
  isLoading: boolean;
  currentStep?: number;
  totalSteps?: number;
  canGoBack?: boolean;
  toolExecutions?: ToolExecution[];
  onSendMessage: (content: string, images?: ChatImageReference[]) => void | boolean | Promise<void | boolean>;
  supportsVision?: boolean;
  onGoBack?: () => void;
  /** Base path for file upload (optional — when provided, upload button appears) */
  uploadBasePath?: string;
  /** Stop generation callback */
  onStop?: () => void;
  /** Whether agent is currently generating response */
  isGenerating?: boolean;
  /** Canonical project facts prove that interview modeling is complete. */
  interviewComplete?: boolean;
  /** Continue the same project into solution design. */
  onOpenSolutionDesign?: () => void;
}

/**
 * CUIDialogPanel - 对话界面组件
 */
export function CUIDialogPanel({
  sessionId,
  supportsVision,
  messages,
  isLoading,
  currentStep: _currentStep,
  totalSteps: _totalSteps,
  canGoBack: _canGoBack,
  toolExecutions,
  onSendMessage,
  onGoBack: _onGoBack,
  uploadBasePath,
  onStop,
  isGenerating,
  interviewComplete = false,
  onOpenSolutionDesign,
}: CUIDialogPanelProps) {
  const [answeredQuestions, setAnsweredQuestions] = useState<Set<number | string>>(new Set());
  const [visibleToolIds, setVisibleToolIds] = useState<Set<string>>(new Set());
  const attachments = useChatAttachments(uploadBasePath ?? '', sessionId ?? uploadBasePath ?? 'interview');
  const wrappedSendMessage = (content: string) => attachments.submit(content, onSendMessage);

  // 同步 toolExecutions，新增工具时加入可见集合
  useEffect(() => {
    if (!toolExecutions || toolExecutions.length === 0) {
      setVisibleToolIds(new Set());
      return;
    }
    const newIds = new Set(visibleToolIds);
    for (const tool of toolExecutions) {
      newIds.add(tool.id);
    }
    setVisibleToolIds(newIds);
  }, [toolExecutions]);

  // 工具执行完成后 1.5s 自动从可见集合中移除
  const pendingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    if (!toolExecutions || toolExecutions.length === 0) return;

    const completedTools = toolExecutions.filter(
      t => t.status === 'completed' || t.status === 'error'
    );

    for (const tool of completedTools) {
      if (visibleToolIds.has(tool.id) && !pendingTimersRef.current.has(tool.id)) {
        const timer = setTimeout(() => {
          setVisibleToolIds(prev => {
            const next = new Set(prev);
            next.delete(tool.id);
            return next;
          });
          pendingTimersRef.current.delete(tool.id);
        }, 1500);
        pendingTimersRef.current.set(tool.id, timer);
      }
    }
  }, [toolExecutions, visibleToolIds]);

  // 组件卸载时清理所有定时器
  useEffect(() => {
    return () => {
      pendingTimersRef.current.forEach(timer => clearTimeout(timer));
      pendingTimersRef.current.clear();
    };
  }, []);

  // 根据可见集合过滤工具执行帧
  const visibleToolExecutions = (toolExecutions || []).filter(t => visibleToolIds.has(t.id));

  const handleQuestionAnswer = (messageIndex: number | string, selectedLabels: string[]) => {
    setAnsweredQuestions(prev => new Set(prev).add(messageIndex));
    void Promise.resolve(onSendMessage(selectedLabels.join(', '))).catch(console.error);
  };

  return (
    <div className="flex min-h-0 flex-col h-full bg-background text-foreground">
      <ChatComposerLayout composer={
        <ChatInputBar
          draftKey={sessionId ?? uploadBasePath}
          supportsVision={supportsVision}
          onPasteFiles={uploadBasePath ? attachments.handleUpload : undefined}
          onSubmit={wrappedSendMessage}
          lightBg
          disabled={isLoading}
          placeholder="输入你的回答..."
          onUpload={uploadBasePath ? attachments.handleUpload : undefined}
          onStop={onStop}
          isGenerating={isGenerating}
          uploadedFiles={attachments.uploadedFiles}
          onRemoveFile={attachments.onRemoveFile}
          uploadError={attachments.uploadError}
          uploading={attachments.uploading}
        />
      }>
        {/* Message list */}
        <ChatMessageList
          messages={messages.map(message => ({ ...message, content: [message.content, ...(message.images ?? []).map(image => `[图片: ${image.name ?? image.path}]`)].filter(Boolean).join('\n') }))}
          isLoading={isLoading}
          isThinking={isGenerating || isLoading}
          toolExecutions={visibleToolExecutions}
          onQuestionAnswer={handleQuestionAnswer}
          answeredQuestions={answeredQuestions}
          showTimestamps
          scrollToBottomKey={!isLoading && messages.length > 0 ? sessionId ?? 'interview-ready' : undefined}
          emptyState={
            <div className="flex items-center justify-center h-full">
              <p className="text-sm text-muted-foreground">等待 Oracle 开始访谈...</p>
            </div>
          }
          footerContent={interviewComplete && onOpenSolutionDesign && (
            <section
              aria-label="访谈已完成"
              className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-950 shadow-sm"
            >
              <div className="flex items-start gap-3">
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-semibold">访谈已完成</h3>
                  <p className="mt-1 text-sm text-emerald-800">
                    业务模型已经准备好，建议进入解决方案设计，规划 Agent 与 Skill 如何协作落地。
                  </p>
                  <button
                    type="button"
                    onClick={onOpenSolutionDesign}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 focus-visible:ring-offset-2"
                  >
                    进入解决方案设计
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </section>
          )}
        />
      </ChatComposerLayout>
    </div>
  );
}
