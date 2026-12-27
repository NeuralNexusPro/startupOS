/**
 * MessageList Component
 * Displays conversation messages with auto-scroll and Markdown support
 * Uses the shared ChatMessageList component.
 */

import type { ReactNode } from 'react';

import { ChatMessageList, type ChatMessageItem } from '@/components/ui/chat';
import type { ChatTranscript } from '@/components/ui/chat/ChatMessageList';
import type { ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';

import type { ThinkingData } from '@originos/core/types';

export interface Message extends ChatMessageItem {
  // AI Thinking data
  thinking?: ThinkingData;
}

interface MessageListProps {
  messages: Message[];
  isLoading: boolean;
  toolExecutions?: ToolExecution[];
  onOpenToolInWorkbench?: (execution: ToolExecution) => void;
  onQuestionAnswer?: (messageIndex: number | string, selectedLabels: string[]) => void;
  answeredQuestions?: Set<number | string>;
  taskContent?: ReactNode;
}

const MessageList = (props: MessageListProps | { transcript: ChatTranscript }): JSX.Element => {
  if ('transcript' in props) { return <ChatMessageList transcript={props.transcript} />; }
  const { messages, isLoading, toolExecutions, onOpenToolInWorkbench, onQuestionAnswer, answeredQuestions, taskContent } = props;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ChatMessageList
        messages={messages}
        isLoading={isLoading}
        isThinking={isLoading}
        toolExecutions={toolExecutions}
        onOpenToolInWorkbench={onOpenToolInWorkbench}
        onQuestionAnswer={onQuestionAnswer}
        answeredQuestions={answeredQuestions}
        footerContent={taskContent}
      />
    </div>
  );
};

export default MessageList;
