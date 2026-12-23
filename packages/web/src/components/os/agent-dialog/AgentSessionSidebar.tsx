'use client';

import { memo, useEffect, useId, useSyncExternalStore, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react';

import { FolderOpen, Loader2, Trash2 } from 'lucide-react';

import type { AssistantSessionSummary, AssistantWindowStore } from '@originos/core/lib/integrations/pi-agent/hooks';

export interface SessionHistoryItem {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount?: number;
  summary?: string;
}

export interface AgentSessionSidebarProps {
  assistantStore?: AssistantWindowStore;
  sessions: readonly SessionHistoryItem[];
  activeSessionId: string | null;
  switchingSessionId: string | null;
  loading: boolean;
  disabled: boolean;
  error?: string;
  onRetry: () => void;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenWorkspace: () => void;
}

const titleTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const detailTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

export function getSessionTitle(session: SessionHistoryItem): string {
  const summary = session.summary?.trim().replace(/\s+/g, ' ');
  if (summary) {
    return summary;
  }

  const label = (session.userMessageCount ?? session.messageCount) === 0 ? '新会话' : '未命名会话';
  const created = new Date(session.createdAt).getTime() || new Date(session.updatedAt).getTime();
  return `${label} ${created ? titleTime.format(created) : session.sessionId.slice(-6)}`;
}

function localMidnight(): number {
  return new Date().setHours(0, 0, 0, 0);
}

function shiftDay(midnight: number, days: number): number {
  const date = new Date(midnight);
  return date.setDate(date.getDate() + days);
}

type SessionRow = { session: SessionHistoryItem; timestamp: number };
type SessionGroups = Record<'今天' | '昨天' | '过去 7 天' | '更早', SessionRow[]>;

function groupSessions(sessions: readonly SessionHistoryItem[], today: number): SessionGroups {
  const yesterday = shiftDay(today, -1);
  const weekStart = shiftDay(today, -7);
  const groups: SessionGroups = { 今天: [], 昨天: [], '过去 7 天': [], 更早: [] };
  const rows = sessions.map((session) => ({
    session,
    timestamp: new Date(session.updatedAt).getTime() || new Date(session.createdAt).getTime() || 0,
  }));
  for (const row of rows.sort((a, b) => b.timestamp - a.timestamp)) {
    const { timestamp } = row;
    if (timestamp >= today) {
      groups.今天.push(row);
    } else if (timestamp >= yesterday) {
      groups.昨天.push(row);
    } else if (timestamp >= weekStart) {
      groups['过去 7 天'].push(row);
    } else {
      groups.更早.push(row);
    }
  }
  return groups;
}

// Long histories keep fixed-height placeholders. Mount controls near the viewport and retain keyboard focus.
function useVisibleSessions(root: RefObject<HTMLDivElement>, groups: SessionGroups, count: number): Set<string> | null {
  const [visible, setVisible] = useState(() => new Set<string>());
  const virtual = count > 50 && typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    if (!virtual || !root.current) {
      return;
    }
    const ids = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const id = target.getAttribute('data-session-id');
          if (!id) {
            continue;
          }
          if (isIntersecting || target.matches(':focus-within')) {
            ids.add(id);
          } else {
            ids.delete(id);
          }
        }
        setVisible(new Set(ids));
      },
      { root: root.current, rootMargin: '360px 0px' },
    );
    root.current.querySelectorAll('[data-session-id]').forEach((row) => observer.observe(row));
    return (): void => observer.disconnect();
  }, [root, groups, virtual]);
  return virtual ? visible : null;
}

const focusRing =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600';

const phaseLabels: Record<AssistantSessionSummary['phase'], string> = {
  idle: '', submitting: '提交中', accepted: '运行中', running: '运行中', scheduled: '待续跑',
  waiting_user: '待答', saving: '保存中', stopping: '停止中', paused: '已暂停', stopped: '已停止',
  completed: '', failed: '失败', save_failed: '保存失败', unknown: '待核实',
};

type SessionEntryProps = SessionRow &
  Pick<AgentSessionSidebarProps, 'disabled' | 'onSelect' | 'onDelete'> & {
    summary?: AssistantSessionSummary;
    deleteLocked: boolean;
    active: boolean;
    switching: boolean;
    offscreen: boolean;
  };

const SessionEntry = memo(function SessionEntry({
  session,
  timestamp,
  summary,
  deleteLocked,
  active,
  switching,
  offscreen,
  disabled,
  onSelect,
  onDelete,
}: SessionEntryProps): ReactElement {
  const id = session.sessionId;
  const hintId = useId();
  if (offscreen && !active && !switching) {
    return <li data-session-id={id} aria-hidden="true" className="h-9" />;
  }

  const title = getSessionTitle(session);
  const date = timestamp ? detailTime.format(timestamp) : '时间未知';
  const phase = summary && phaseLabels[summary.phase];
  const deleteHint = summary?.canDelete === false ? '请先停止会话并等待保存完成' : undefined;
  const failed = summary?.phase === 'failed' || summary?.phase === 'save_failed';
  const colors = active
    ? 'bg-blue-100/80 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300'
    : 'hover:bg-gray-200/60 focus-within:bg-gray-200/60 dark:hover:bg-white/5 dark:focus-within:bg-white/5';

  return (
    <li data-session-id={id} className={`group flex h-9 items-center rounded-lg transition-colors ${colors}`}>
      <button
        type="button"
        title={`${title}\n${date} · ${session.messageCount} 条消息`}
        aria-current={active ? 'true' : undefined}
        aria-busy={switching || undefined}
        disabled={disabled}
        onClick={() => onSelect(id)}
        className={`flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2 text-left disabled:cursor-not-allowed ${focusRing}`}
      >
        <span className="truncate">{title}</span>
        {phase && (
          <span className={`shrink-0 text-xs ${failed ? 'text-red-600 dark:text-red-300' : 'text-blue-700 dark:text-blue-300'}`}>{phase}</span>
        )}
        {summary?.unread && (
          <span className="shrink-0 rounded-full bg-blue-600 px-1.5 text-xs leading-5 text-white">未读</span>
        )}
        {switching && (
          <Loader2
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-blue-600 motion-safe:animate-spin dark:text-blue-300"
          />
        )}
      </button>
      <button
        type="button"
        aria-label={`删除会话 ${title}`}
        title={deleteHint ?? '删除会话'}
        aria-describedby={deleteHint ? hintId : undefined}
        disabled={deleteLocked || Boolean(deleteHint)}
        onClick={() => onDelete(id)}
        className={`pointer-events-none mr-1 shrink-0 rounded-md p-1.5 text-gray-500 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 enabled:hover:bg-red-100 enabled:hover:text-red-600 disabled:cursor-not-allowed dark:text-gray-400 dark:enabled:hover:bg-red-900/40 dark:enabled:hover:text-red-300 ${focusRing}`}
      >
        <Trash2 aria-hidden="true" className="h-4 w-4" />
      </button>
      {deleteHint && <span id={hintId} className="sr-only">{deleteHint}</span>}
    </li>
  );
});

const noSubscription = (): (() => void) => () => undefined;

export const AgentSessionSidebar = memo(function AgentSessionSidebar({
  assistantStore,
  sessions,
  activeSessionId,
  switchingSessionId,
  loading,
  disabled,
  error,
  onRetry,
  onSelect,
  onDelete,
  onOpenWorkspace,
}: AgentSessionSidebarProps): ReactElement {
  const [today, setToday] = useState(localMidnight);
  useEffect(() => {
    const timer = window.setTimeout(() => setToday(localMidnight()), shiftDay(today, 1) - Date.now());
    return (): void => window.clearTimeout(timer);
  }, [today]);

  const groups = useMemo(() => groupSessions(sessions, today), [sessions, today]);
  const scrollRoot = useRef<HTMLDivElement>(null);
  const visible = useVisibleSessions(scrollRoot, groups, sessions.length);
  const summaries = useSyncExternalStore(
    assistantStore?.subscribe ?? noSubscription,
    () => assistantStore?.getState().summaries,
    () => undefined,
  );
  const locked = disabled || switchingSessionId !== null;

  return (
    <nav
      aria-label="会话列表"
      className="native-no-drag flex h-full min-h-0 w-full min-w-0 flex-col border-r border-gray-200/80 bg-gray-50/80 text-sm text-gray-700 dark:border-white/10 dark:bg-gray-900/80 dark:text-gray-200"
    >
      <header className="flex shrink-0 items-center gap-2 px-4 py-3">
        <h3 className="font-bold text-gray-900 dark:text-gray-100">会话</h3>
        <span className="rounded-full bg-gray-200/70 px-2 text-xs leading-5 tabular-nums text-gray-600 dark:bg-white/10 dark:text-gray-300">
          {sessions.length}
        </span>
        {switchingSessionId && (
          <span role="status" className="ml-auto text-xs text-blue-600 dark:text-blue-300">
            切换中
          </span>
        )}
      </header>

      <div ref={scrollRoot} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-2 pb-3">
        {loading && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 py-4 text-xs text-gray-500 dark:text-gray-400"
          >
            <Loader2 aria-hidden="true" className="h-4 w-4 motion-safe:animate-spin" />
            正在加载会话
          </div>
        )}
        {!loading && error && (
          <div role="alert" className="break-words px-2 py-3 text-center text-xs text-gray-600 dark:text-gray-300">
            <p>{error}</p>
            <button
              type="button"
              onClick={onRetry}
              disabled={locked}
              className={`mt-1 rounded-md px-3 py-2 text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-300 ${focusRing}`}
            >
              重试
            </button>
          </div>
        )}
        {!loading && !error && sessions.length === 0 && (
          <p role="status" className="py-4 text-center text-xs text-gray-500 dark:text-gray-400">
            暂无历史会话
          </p>
        )}

        {Object.entries(groups).map(
          ([label, rows]) =>
            rows.length > 0 && (
              <section key={label}>
                <h4 className="mb-1 px-2 text-xs leading-5 text-gray-500 dark:text-gray-400">{label}</h4>
                <ul aria-label={label}>
                  {rows.map(({ session, timestamp }, index) => (
                    <SessionEntry
                      key={session.sessionId}
                      session={session}
                      timestamp={timestamp}
                      active={session.sessionId === activeSessionId}
                      switching={session.sessionId === switchingSessionId}
                      offscreen={
                        visible !== null && !visible.has(session.sessionId) && index > 0 && index < rows.length - 1
                      }
                      summary={summaries?.get(session.sessionId)}
                      disabled={assistantStore ? disabled || switchingSessionId === session.sessionId : locked || loading}
                      deleteLocked={locked || (loading && !assistantStore)}
                      onSelect={onSelect}
                      onDelete={onDelete}
                    />
                  ))}
                </ul>
              </section>
            ),
        )}
      </div>

      <footer className="shrink-0 border-t border-gray-200/80 p-2 dark:border-white/10">
        <button
          type="button"
          disabled={locked}
          onClick={onOpenWorkspace}
          className={`flex w-full items-center gap-2 rounded-lg px-2 py-2 transition-colors enabled:hover:bg-gray-200/60 disabled:opacity-50 dark:enabled:hover:bg-white/5 ${focusRing}`}
        >
          <FolderOpen aria-hidden="true" className="h-4 w-4 text-gray-500 dark:text-gray-400" />
          打开工作区
        </button>
      </footer>
    </nav>
  );
});
