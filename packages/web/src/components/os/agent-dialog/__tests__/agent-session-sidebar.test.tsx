import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgentSessionSidebar,
  getSessionTitle,
  type AgentSessionSidebarProps,
  type SessionHistoryItem,
} from '../AgentSessionSidebar';

function localTime(daysAgo: number, hour = 0, minute = 0, second = 0): number {
  return new Date(2026, 2, 9 - daysAgo, hour, minute, second).getTime();
}

function session(summary: string, updatedAt = localTime(0)): SessionHistoryItem {
  return { sessionId: `agent-pm-${summary}`, summary, createdAt: updatedAt, updatedAt, messageCount: 3 };
}

function props(sessions: readonly SessionHistoryItem[] = []): AgentSessionSidebarProps {
  return {
    sessions,
    activeSessionId: null,
    switchingSessionId: null,
    loading: false,
    disabled: false,
    onSelect: vi.fn(),
    onDelete: vi.fn(),
    onRetry: vi.fn(),
    onOpenWorkspace: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(localTime(0, 12));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AgentSessionSidebar', () => {
  it('groups by local calendar boundaries and sorts by last activity without mutating the history', () => {
    const sessions = Object.freeze([
      session('一周前', localTime(7)),
      session('昨晚', localTime(1, 23, 59)),
      session('零点', localTime(0)),
      session('旧记录', localTime(8, 23, 59)),
      { ...session('最近更新', localTime(0, 11)), createdAt: localTime(10) },
      session('前天', localTime(2, 23, 59)),
    ]);
    render(<AgentSessionSidebar {...props(sessions)} activeSessionId="agent-pm-昨晚" />);

    const nav = within(screen.getByRole('navigation', { name: '会话列表' }));
    expect(nav.getByRole('heading', { name: '会话' })).toBeInTheDocument();
    expect(nav.getByText('6')).toBeInTheDocument();
    expect(nav.getAllByRole('list').map((list) => list.getAttribute('aria-label'))).toEqual([
      '今天',
      '昨天',
      '过去 7 天',
      '更早',
    ]);
    const titles = (label: string): (string | null)[] =>
      within(nav.getByRole('list', { name: label }))
        .getAllByRole('listitem')
        .map((row) => row.textContent);
    expect(titles('今天')).toEqual(['最近更新', '零点']);
    expect(titles('昨天')).toEqual(['昨晚']);
    expect(titles('过去 7 天')).toEqual(['前天', '一周前']);
    expect(titles('更早')).toEqual(['旧记录']);
    expect(nav.getByRole('button', { current: true })).toHaveAccessibleName('昨晚');
    expect(nav.getByRole('button', { name: '昨晚' })).toHaveAttribute('title', expect.stringContaining('3 条消息'));
    expect(nav.queryByRole('button', { name: /新建会话|收起会话列表/ })).toBeNull();
  });

  it('moves an open history to yesterday at midnight and omits empty groups', () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(localTime(0, 23, 59, 59));
    render(<AgentSessionSidebar {...props([session('计划')])} />);
    expect(screen.getByRole('list')).toHaveAccessibleName('今天');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('list')).toHaveAccessibleName('昨天');
  });

  it('keeps a single-line summary and distinguishes empty or greeting-only sessions by creation time', () => {
    const title = '整理项目资料'.repeat(10);
    const first = { ...session('   '), sessionId: 'agent-pm-001', messageCount: 0, createdAt: localTime(0, 9) };
    const next = { ...session(''), sessionId: 'agent-pm-002', userMessageCount: 0, createdAt: localTime(0, 9, 0, 5) };
    const badDates = { ...session('', NaN), sessionId: 'agent-pm-003' };
    const items = [{ ...session(`  ${title}\n  摘要  `), updatedAt: NaN }, first, next, badDates];
    render(<AgentSessionSidebar {...props(items)} />);

    const today = within(screen.getByRole('list', { name: '今天' }));
    expect(today.getByText(`${title} 摘要`)).toHaveClass('truncate');
    expect(getSessionTitle(first)).toMatch(/^新会话 .*09:00:00$/);
    expect(getSessionTitle(next)).toMatch(/^新会话 .*09:00:05$/);
    expect(today.getByRole('button', { name: getSessionTitle(next) })).toBeEnabled();
    const older = within(screen.getByRole('list', { name: '更早' }));
    expect(older.getByRole('button', { name: /^未命名会话/ })).toHaveAttribute(
      'title',
      expect.stringContaining('时间未知'),
    );
  });

  it('delegates selection including the current item and keeps keyboard deletion independent', async () => {
    const user = userEvent.setup();
    const handlers = props([session('当前'), session('目标')]);
    render(<AgentSessionSidebar {...handlers} activeSessionId="agent-pm-当前" />);

    await user.tab();
    expect(screen.getByRole('button', { name: '当前' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(handlers.onSelect).toHaveBeenCalledWith('agent-pm-当前');
    await user.tab();
    const remove = screen.getByRole('button', { name: '删除会话 当前' });
    expect(remove).toHaveFocus();
    expect(remove).toHaveClass('group-hover:opacity-100', 'group-focus-within:opacity-100');
    await user.keyboard('{Enter}');
    expect(handlers.onDelete).toHaveBeenCalledWith('agent-pm-当前');
    expect(handlers.onSelect).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '目标' }));
    expect(handlers.onSelect).toHaveBeenLastCalledWith('agent-pm-目标');
    await user.click(screen.getByRole('button', { name: '打开工作区' }));
    expect(handlers.onOpenWorkspace).toHaveBeenCalledTimes(1);
  });

  it('separates loading, retry and empty feedback while keeping workspace access', () => {
    const handlers = props();
    const { rerender } = render(<AgentSessionSidebar {...handlers} loading />);
    expect(screen.getByRole('status')).toHaveTextContent('正在加载会话');
    expect(screen.queryByText('暂无历史会话')).toBeNull();
    rerender(<AgentSessionSidebar {...handlers} error="会话加载失败" />);
    expect(screen.getByRole('alert')).toHaveTextContent('会话加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(handlers.onRetry).toHaveBeenCalledTimes(1);
    rerender(<AgentSessionSidebar {...handlers} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('暂无历史会话');
    fireEvent.click(screen.getByRole('button', { name: '打开工作区' }));
    expect(handlers.onOpenWorkspace).toHaveBeenCalledTimes(1);
  });

  it('locks actions during restore, keeps the current marker on failure and allows retry', () => {
    const handlers = { ...props([session('原会话'), session('待恢复')]), activeSessionId: 'agent-pm-原会话' };
    const { rerender } = render(<AgentSessionSidebar {...handlers} switchingSessionId="agent-pm-待恢复" />);
    expect(screen.getByRole('status')).toHaveTextContent('切换中');
    expect(screen.getByRole('button', { busy: true })).toHaveAccessibleName('待恢复');
    expect(screen.getByRole('button', { current: true })).toHaveAccessibleName('原会话');
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(handlers.onSelect).not.toHaveBeenCalled();
    expect(handlers.onDelete).not.toHaveBeenCalled();
    expect(handlers.onOpenWorkspace).not.toHaveBeenCalled();
    rerender(<AgentSessionSidebar {...handlers} error="恢复失败" disabled />);
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
    rerender(<AgentSessionSidebar {...handlers} error="恢复失败" />);
    expect(screen.getByRole('button', { current: true })).toHaveAccessibleName('原会话');
    fireEvent.click(screen.getByRole('button', { name: '待恢复' }));
    expect(handlers.onSelect).toHaveBeenCalledWith('agent-pm-待恢复');
  });

  it('mounts controls near the viewport in long histories and preserves the active row', () => {
    type Notify = (entries: Pick<IntersectionObserverEntry, 'target' | 'isIntersecting'>[]) => void;
    let notify: Notify;
    const observed: Element[] = [];
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      vi.fn((callback: Notify) => {
        notify = callback;
        return {
          observe: (target: Element): void => {
            observed.push(target);
          },
          disconnect,
        };
      }),
    );
    const items = Array.from({ length: 100 }, (_, index) => session(`记录${index}`));
    const { unmount } = render(<AgentSessionSidebar {...props(items)} activeSessionId="agent-pm-记录70" />);
    expect(screen.getByRole('button', { current: true })).toHaveAccessibleName('记录70');
    expect(screen.queryByText('记录50')).toBeNull();
    const target = observed[50]!;
    act(() => notify([{ target, isIntersecting: true }]));
    expect(screen.getByRole('button', { name: '记录50' })).toBeEnabled();
    act(() => notify([{ target, isIntersecting: false }]));
    expect(screen.queryByText('记录50')).toBeNull();
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
