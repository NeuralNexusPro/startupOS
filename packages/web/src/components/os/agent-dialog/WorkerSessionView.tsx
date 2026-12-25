'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

import { ArrowLeft, Lock, RefreshCw } from 'lucide-react';

import {
  boardApi, createWorkerSessionReader, type ItemHistory, type WorkerSessionEvent, type WorkerSessionSelection, type WorkerSessionState,
} from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';
import type { ChatTranscriptEntry } from '@/components/ui/chat/ChatMessageList';
import { WorkbenchSidebar } from '@/components/workbench';

import { AgentDialogFrame } from './AgentDialogFrame';
import MessageList from './MessageList';

interface WorkerSessionViewProps {
  taskTitle?: string;
  failure?: string;
  item?: { name: string; status: ItemHistory['attempts'][number]['status']; reason?: string };
  selection: WorkerSessionSelection;
  title: string;
  onBack: () => void;
}

const toolProgress = { started: '已开始', working: '执行中', completed: '已完成', failed: '执行失败' };
const toolStatus = { started: 'running', working: 'running', completed: 'completed', failed: 'error' } as const;
const clock = (timestamp: number): string => new Date(timestamp).toLocaleTimeString('zh-CN');
const SPLIT_WIDTH = 720;
const NO_MODEL = '暂无可验证的模型回执，无法打开本次模型。';

function progressAnnouncement(event?: WorkerSessionEvent): string {
  if (!event) { return ''; }
  const progress = event.type === 'tool' ? `${event.toolName} ${toolProgress[event.state]}` : '有新的公开消息';
  return `第 ${event.sequence} 条记录，${progress}`;
}

function transcriptEntries(events: readonly WorkerSessionEvent[], running: boolean): ChatTranscriptEntry[] {
  const entries: ChatTranscriptEntry[] = [];
  const latest = new Map<string, number>();
  for (const event of events) {
    if (event.type === 'tool') { latest.set(event.toolCallId, event.sequence); }
  }
  for (const event of events) {
    const id = String(event.sequence);
    if (event.type === 'message') {
      entries.push({ id, role: 'assistant', content: event.content, timestamp: event.timestamp });
      continue;
    }
    const previous = entries.at(-1);
    const group: Extract<ChatTranscriptEntry, { tools: unknown }> = previous && 'tools' in previous ? previous : { id, tools: [] };
    if (group !== previous) { entries.push(group); }
    group.tools.push({
      id, name: event.toolName, status: toolStatus[event.state], timestamp: event.timestamp,
      history: { label: event.state === 'completed' && event.toolName === 'build_model_item'
        ? '调用结束' : toolProgress[event.state], active: running && latest.get(event.toolCallId) === event.sequence },
    });
  }
  return entries;
}

const outcomeLabels = {
  failed: '本次执行失败', needs_input: '需要补充资料', unknown: '执行结果待核对', canceled: '已取消',
  submitted: '本项产物已提交', not_dispatched: '未派发', running: '正在执行',
};

type RecordProps = Omit<WorkerSessionViewProps, 'onBack'> & { state: WorkerSessionState };

function waitingForProgress(events: readonly WorkerSessionEvent[]): boolean {
  return events.length === 1 && events[0]?.type === 'tool' && events[0].state === 'started';
}

const Transcript = ({ state, selection, item, taskTitle, failure }: RecordProps): JSX.Element => {
  const { definitionId, runId, workItemId, itemId, attemptId } = selection;
  const { events, truncated } = state;
  const [reason, setReason] = useState<string>();
  const running = state.status === 'available' && (!item || item.status === 'running');
  const entries = useMemo(() => transcriptEntries(events, running), [events, running]);
  // A running attempt may finish while this viewer is open. Read its own reason only.
  useEffect(() => {
    setReason(undefined);
    if (!itemId || item?.reason || (item?.status !== 'failed' && item?.status !== 'needs_input')) { return; }
    let current = true;
    void boardApi.itemHistory({ definitionId, runId, workItemId, itemId }).then(history => {
      if (current && history.status === 'available') {
        setReason(history.attempts.find(entry => entry.attemptId === attemptId && entry.confirmed)?.reason);
      }
    });
    return (): void => { current = false; };
  }, [definitionId, runId, workItemId, itemId, attemptId, item?.reason, item?.status]);
  const detail = item?.reason ?? reason ?? failure;
  const context = taskTitle && (
    <div className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-tr-sm bg-secondary px-4 py-3 text-sm text-secondary-foreground">
      <p className="mb-1 text-xs font-medium">本次任务</p>
      <p className="font-medium [overflow-wrap:anywhere]">{taskTitle}</p>
      {item && <p className="mt-1 [overflow-wrap:anywhere]">{item.name}</p>}
    </div>
  );
  const outcome = (item || detail) && (
    <div className="flex flex-col gap-1 border-l-2 border-primary pl-3 text-sm leading-relaxed text-foreground">
      {item && <p className="font-semibold">{outcomeLabels[item.status]}</p>}
      {detail && <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{detail}</p>}
      {item?.status === 'needs_input' && <p>返回任务详情即可补充资料。</p>}
      {item?.status === 'running' && waitingForProgress(events)
        && <p className="text-muted-foreground">已收到工具启动记录，正在等待下一条进度。</p>}
    </div>
  );
  return <MessageList transcript={{
    label: '公开执行记录', entries, truncated, context, outcome, emptyText: '暂无公开消息或工具进度',
  }} />;
};

const ExecutionRecord = (props: RecordProps): JSX.Element => {
  const { state } = props;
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
  const showMissingModel = compact || (!props.item && events.some(event => event.type === 'tool' && event.state === 'completed'));
  return (
    <div ref={host} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <span role="status" className="sr-only">{progressAnnouncement(events.at(-1))}</span>
      {compact && (
        <div role="group" aria-label="切换查看内容" className="flex gap-1 border-b border-border bg-card px-3 py-1 text-card-foreground">
          <Button type="button" size="sm" variant={showWorkbench ? 'ghost' : 'secondary'} aria-pressed={!showWorkbench}
            onClick={() => setShowWorkbench(false)}>会话</Button>
          <Button type="button" size="sm" variant={showWorkbench ? 'secondary' : 'ghost'} aria-pressed={showWorkbench}
            onClick={() => setShowWorkbench(true)}>工作台</Button>
        </div>
      )}
      <div className={preview ? 'flex min-h-0 flex-1' : 'flex min-h-0 flex-1 flex-col justify-center'}>
        {(!compact || !showWorkbench) && <Transcript {...props} />}
        {showModel && preview && executionSession && (
          <WorkbenchSidebar sessionId={executionSession.sessionId} agentId={executionSession.agentId} readOnlyPreview={preview} />
        )}
        {showModel && !preview && showMissingModel && (
          <p className="w-full self-center px-4 py-2 text-center text-sm text-muted-foreground">{NO_MODEL}</p>
        )}
      </div>
    </div>
  );
};

const SelectedAttempt = (props: WorkerSessionViewProps): JSX.Element => {
  const { selection, title, onBack } = props;
  // A parent board refresh may recreate an equivalent selection. Subscribe once per keyed attempt.
  const [binding] = useState(selection);
  const [reader] = useState(createWorkerSessionReader);
  const [state, setState] = useState<WorkerSessionState>();
  useEffect(() => reader.subscribe(binding, setState), [binding, reader]);

  return (
    <AgentDialogFrame readOnly name={selection.agentId} title={title}
      icon={selection.agentType === 'role-agent' ? '🎭' : '🤖'}
      navigation={<Button type="button" variant="ghost" size="sm" className="shrink-0 px-2" onClick={onBack}>
        <ArrowLeft aria-hidden="true" className="mr-1 size-4" />返回
      </Button>}
      actions={<span className="flex shrink-0 items-center gap-1 rounded-md bg-secondary px-2 py-1 text-xs text-secondary-foreground">
        <Lock aria-hidden="true" className="size-3" />只读
      </span>}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {(!state || state.status === 'loading') && (
          <p role="status" className="p-4 text-sm">正在读取执行记录…</p>
        )}
        {state?.status === 'unavailable' && (
          <p role="alert" className="p-4 text-sm">本次执行记录不可用。{state.error === 'mismatch'
            ? '记录与所选执行不匹配。' : '记录已缺失或你没有查看权限。'}</p>
        )}
        {state?.status === 'disconnected' && (
          <div className="flex shrink-0 items-center justify-between gap-2 bg-secondary px-3 py-1 text-sm text-secondary-foreground">
            <span role="status">已于 {clock(state.disconnectedAt)} 断开连接
              {state.lastUpdatedAt !== undefined && `，记录更新于 ${clock(state.lastUpdatedAt)}`}
            </span>
            <Button type="button" size="sm" variant="ghost" onClick={reader.reconnect}>
              <RefreshCw aria-hidden="true" className="mr-1 h-3 w-3" />重新连接
            </Button>
          </div>
        )}
        {(state?.status === 'available' || state?.status === 'disconnected') && <ExecutionRecord {...props} state={state} />}
      </div>
    </AgentDialogFrame>
  );
};

/** A new selection must discard all content before the first render, including A → B → A. */
export const WorkerSessionView = (props: WorkerSessionViewProps): JSX.Element => {
  const { definitionId, runId, workItemId, itemId, attemptId, agentId, agentType, expectedSessionId } = props.selection;
  const key = JSON.stringify([definitionId, runId, workItemId, itemId, attemptId, agentId, agentType, expectedSessionId]);
  return <SelectedAttempt key={key} {...props} />;
};
