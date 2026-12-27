import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useNotificationStore } from '@/store/notificationStore';

import { SystemNotificationToastHost } from '../SystemNotificationToastHost';

function emit(detail: { title: string; body: string; activationTarget?: { entryType: 'skill'; entryId: string } }): void {
  act(() => { window.dispatchEvent(new CustomEvent('originos:system-notification', { detail })); });
}

describe('SystemNotificationToastHost details and actions', () => {
  it('shows a new batch issue once and opens its exact attempt only on click', () => {
    const saved = useNotificationStore.getState();
    const markRead = vi.fn();
    const onActivate = vi.fn();
    const target = { entryType: 'agent-collaboration', entryId: 'flow', runId: 'run',
      batchItem: { workItemId: 'parent', itemId: 'item', attemptId: 'try' } };
    const notice = { id: 'issue', type: 'system_message', status: 'pending', title: '第 1 项待补料',
      message: '请补充尺寸', createdAt: Date.now(), updatedAt: Date.now(),
      payload: { source: 'agent-collaboration', kind: 'batch-item-issue', activationTarget: target } };
    const view = render(<SystemNotificationToastHost onActivate={onActivate} />);
    try {
      act(() => useNotificationStore.setState({ markNotificationRead: markRead, notifications: [notice,
        { ...notice, id: 'old', createdAt: 1 }, { ...notice, id: 'read', status: 'read' }] }));
      expect(onActivate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /立即处理：第 1 项待补料/ }));
      expect(onActivate).toHaveBeenCalledWith(target);
      expect(markRead).toHaveBeenCalledWith('issue');
      act(() => useNotificationStore.setState({ notifications: [{ ...notice }] }));
      expect(screen.queryByText(notice.title)).not.toBeInTheDocument();
    } finally {
      view.unmount();
      useNotificationStore.setState(saved);
    }
  });

  it('expands a non-actionable toast to show its full details', () => {
    render(<SystemNotificationToastHost />);
    emit({ title: '需要人工查看的完整标题', body: '第一段完整内容\n第二段完整内容' });
    const toast = screen.getByRole('button', { name: /查看详情：需要人工查看的完整标题/ });
    expect(toast).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toast);

    expect(toast).toHaveAttribute('aria-expanded', 'true');
    expect(toast).toHaveTextContent(/第一段完整内容\s+第二段完整内容/);
    expect(toast.querySelector('.whitespace-pre-wrap')).not.toHaveClass('line-clamp-3');
  });

  it('executes an actionable toast directly', () => {
    const onActivate = vi.fn();
    render(<SystemNotificationToastHost onActivate={onActivate} />);
    emit({ title: '处理邮件', body: '请处理', activationTarget: { entryType: 'skill', entryId: 'mail-triage' } });

    fireEvent.click(screen.getByRole('button', { name: /立即处理：处理邮件/ }));

    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onActivate).toHaveBeenCalledWith({ entryType: 'skill', entryId: 'mail-triage' });
    expect(screen.queryByText('处理邮件')).not.toBeInTheDocument();
  });
});
