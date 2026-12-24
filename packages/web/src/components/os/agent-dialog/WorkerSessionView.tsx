'use client';

import { memo, useEffect, useRef, useState } from 'react';

import { sanitizeAgentDisplayContent } from '@originos/core/lib/integrations/pi-agent/display-content';
import { ArrowLeft, Lock, RefreshCw, Wrench } from 'lucide-react';

import {
  createWorkerSessionReader, type WorkerSessionEvent, type WorkerSessionSelection, type WorkerSessionState,
} from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';
import { ChatMessage } from '@/components/ui/chat-message';
import { WorkbenchSidebar } from '@/components/workbench';

interface WorkerSessionViewProps {
  selection: WorkerSessionSelection;
  title: string;
  onBack: () => void;
}

const toolProgress = { started: '已开始', working: '执行中', completed: '已完成', failed: '执行失败' };
const clock = (timestamp: number): string => new Date(timestamp).toLocaleTimeString('zh-CN');
const SPLIT_WIDTH = 720;
const NO_MODEL = '暂无可验证的模型回执，无法打开本次模型。';

function progressAnnouncement(event?: WorkerSessionEvent): string {
  if (!event) { return ''; }
  const progress = event.type === 'tool' ? `${event.toolName} ${toolProgress[event.state]}` : '有新的公开消息';
  return `第 ${event.sequence} 条记录，${progress}`;
}

/** Ordinary Markdown can fetch images, open links, or run diagrams. Keep such records inert. */
const PublicEvent = memo(function PublicEvent({ event }: { event: WorkerSessionEvent }) {
  if (event.type === 'message') {
    const content = sanitizeAgentDisplayContent(event.content);
    if (!content) { return null; }
    if (/^[\p{L}\p{N}\s，。！？、：；（）“”《》…*_-]+$/u.test(content)) {
      return <ChatMessage message={{ role: 'assistant', content, timestamp: event.timestamp }} />;
    }
    return (
      <div className="rounded-2xl bg-gray-100 px-4 py-3 text-sm text-gray-900">
        <p className="whitespace-pre-wrap break-words">{content}</p>
        <span className="mt-1 block text-xs text-gray-500">{clock(event.timestamp)}</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 px-2 text-xs text-gray-600 dark:text-gray-300">
      <Wrench aria-hidden="true" className="h-4 w-4 shrink-0" />
      <span className="min-w-0 truncate font-mono" title={event.toolName}>{event.toolName}</span>
      <span className={event.state === 'failed' ? 'shrink-0 text-red-600' : 'shrink-0'}>{toolProgress[event.state]}</span>
      <span className="ml-auto shrink-0">{clock(event.timestamp)}</span>
    </div>
  );
});

const Transcript = ({ events, truncated }: Pick<WorkerSessionState, 'events' | 'truncated'>): JSX.Element => {
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    const node = list.current;
    if (node && follow.current) { node.scrollTop = node.scrollHeight; }
  }, [events]);
  return (
    <div
      ref={list} role="region" aria-label="公开执行记录" tabIndex={0}
      className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
      onScroll={({ currentTarget }) => {
        follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 48;
      }}
    >
      {truncated && <p className="text-center text-xs text-gray-500">仅显示最近的记录，较早的内容已裁剪。</p>}
      {events.length === 0 && <p className="text-center text-sm text-gray-500">暂无公开消息或工具进度</p>}
      {events.map(event => <PublicEvent key={event.sequence} event={event} />)}
    </div>
  );
};

const ExecutionRecord = ({ state }: { state: WorkerSessionState }): JSX.Element => {
  const host = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(true);
  const [showWorkbench, setShowWorkbench] = useState(false);
  useEffect(() => {
    const node = host.current;
    if (!node) { return; }
    if (typeof ResizeObserver === 'undefined') {
      const measure = (): void => setCompact((node.clientWidth || window.innerWidth) < SPLIT_WIDTH);
      measure();
      window.addEventListener('resize', measure);
      return (): void => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry) { setCompact(entry.contentRect.width < SPLIT_WIDTH); }
    });
    observer.observe(node);
    return (): void => observer.disconnect();
  }, []);

  const { executionSession, events, preview } = state;
  const showModel = !compact || showWorkbench;
  const completedTool = events.some(event => event.type === 'tool' && event.state === 'completed');
  return (
    <div ref={host} className="flex min-h-0 flex-1 flex-col">
      <span role="status" className="sr-only">{progressAnnouncement(events.at(-1))}</span>
      {compact && (
        <div role="group" aria-label="切换查看内容" className="flex gap-1 border-b border-gray-200 px-3 py-1 dark:border-gray-700">
          <Button type="button" size="sm" variant={showWorkbench ? 'ghost' : 'secondary'} aria-pressed={!showWorkbench}
            onClick={() => setShowWorkbench(false)}>会话</Button>
          <Button type="button" size="sm" variant={showWorkbench ? 'secondary' : 'ghost'} aria-pressed={showWorkbench}
            onClick={() => setShowWorkbench(true)}>工作台</Button>
        </div>
      )}
      <div className={preview ? 'flex min-h-0 flex-1' : 'flex min-h-0 flex-1 flex-col justify-center'}>
        {(!compact || !showWorkbench) && <Transcript events={events} truncated={state.truncated} />}
        {showModel && preview && executionSession && (
          <WorkbenchSidebar sessionId={executionSession.sessionId} agentId={executionSession.agentId} readOnlyPreview={preview} />
        )}
        {showModel && !preview && (compact || completedTool) && (
          <p className="w-full self-center px-4 py-2 text-center text-xs text-gray-500">{NO_MODEL}</p>
        )}
      </div>
    </div>
  );
};

const SelectedAttempt = ({ selection, title, onBack }: WorkerSessionViewProps): JSX.Element => {
  // A parent board refresh may recreate an equivalent selection. Subscribe once per keyed attempt.
  const [binding] = useState(selection);
  const [reader] = useState(createWorkerSessionReader);
  const [state, setState] = useState<WorkerSessionState>();
  useEffect(() => reader.subscribe(binding, setState), [binding, reader]);

  return (
    <section className="native-no-drag flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-white text-gray-900 dark:bg-gray-900 dark:text-gray-100">
      <header className="flex shrink-0 items-center gap-2 border-b border-gray-200 px-3 py-2 dark:border-gray-700">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft aria-hidden="true" className="mr-1 h-4 w-4" />返回
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-bold" title={title}>{title}</h2>
          <p className="truncate text-xs text-gray-500 dark:text-gray-400">{selection.agentId}</p>
        </div>
        <span className="flex shrink-0 items-center gap-1 rounded bg-blue-50 px-2 py-1 text-xs text-blue-600">
          <Lock aria-hidden="true" className="h-3 w-3" />只读
        </span>
      </header>
      {(!state || state.status === 'loading') && (
        <p role="status" className="p-4 text-sm">正在读取执行记录…</p>
      )}
      {state?.status === 'unavailable' && (
        <p role="alert" className="p-4 text-sm">本次执行记录不可用。{state.error === 'mismatch'
          ? '记录与所选执行不匹配。' : '记录已缺失或你没有查看权限。'}</p>
      )}
      {state?.status === 'disconnected' && (
        <div className="flex shrink-0 items-center justify-between gap-2 bg-yellow-50 px-3 py-1 text-xs text-yellow-800">
          <span role="status">已于 {clock(state.disconnectedAt)} 断开连接
            {state.lastUpdatedAt !== undefined && `，记录更新于 ${clock(state.lastUpdatedAt)}`}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={reader.reconnect}>
            <RefreshCw aria-hidden="true" className="mr-1 h-3 w-3" />重新连接
          </Button>
        </div>
      )}
      {(state?.status === 'available' || state?.status === 'disconnected') && <ExecutionRecord state={state} />}
    </section>
  );
};

/** A new selection must discard all content before the first render, including A → B → A. */
export const WorkerSessionView = (props: WorkerSessionViewProps): JSX.Element => {
  const { definitionId, runId, workItemId, itemId, attemptId, agentId, agentType, expectedSessionId } = props.selection;
  const key = JSON.stringify([definitionId, runId, workItemId, itemId, attemptId, agentId, agentType, expectedSessionId]);
  return <SelectedAttempt key={key} {...props} />;
};
