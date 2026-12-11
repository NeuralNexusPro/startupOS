/**
 * NotificationPanel Component
 * Dropdown panel showing notification list
 */

import { useState } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';

import { useNotificationStore, type Notification } from '@/store/notificationStore';
import type { SystemNotificationActivationTarget } from './SystemNotificationToastHost';

interface NotificationPanelProps {
  onClose: () => void;
}

function formatTime(timestamp: number): string {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (hours < 24) return `${hours} 小时前`;
  if (days < 7) return `${days} 天前`;
  return new Date(timestamp).toLocaleDateString('zh-CN');
}

function getStatusBadge(status: string): string {
  switch (status) {
    case 'pending':
      return 'bg-amber-500/15 text-amber-800 dark:text-amber-300';
    case 'read':
    case 'dismissed':
      return 'bg-secondary text-muted-foreground';
    case 'approved':
      return 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300';
    case 'rejected':
      return 'bg-red-500/15 text-red-800 dark:text-red-300';
    default:
      return 'bg-secondary text-muted-foreground';
  }
}

function getStatusLabel(status: string): string {
  switch (status) {
    case 'pending':
      return '未读';
    case 'read':
      return '已读';
    case 'dismissed':
      return '已关闭';
    case 'approved':
      return '已批准';
    case 'rejected':
      return '已拒绝';
    default:
      return status;
  }
}

export default function NotificationPanel({ onClose }: NotificationPanelProps) {
  const notifications = useNotificationStore((s) => s.notifications);
  const dismissNotification = useNotificationStore((s) => s.dismissNotification);
  const markNotificationRead = useNotificationStore((s) => s.markNotificationRead);
  const markAllRead = useNotificationStore((s) => s.markAllRead);

  const activeNotifications = notifications.filter(
    (n) => n.status !== 'dismissed'
  );

  if (activeNotifications.length === 0) {
    return (
      <div className="topbar-menu-surface overflow-hidden rounded-lg">
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <h3 className="text-sm font-semibold text-foreground">通知</h3>
          <button
            onClick={onClose}
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="px-4 py-8 text-center">
          <p className="text-sm text-muted-foreground">暂无通知</p>
        </div>
      </div>
    );
  }

  return (
    <div className="topbar-menu-surface flex max-h-96 flex-col overflow-hidden rounded-lg">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
        <h3 className="text-sm font-semibold text-foreground">通知</h3>
        <div className="flex items-center gap-2">
          <button
            onClick={markAllRead}
            className="text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            全部已读
          </button>
          <button
            onClick={onClose}
            className="text-muted-foreground transition-colors hover:text-foreground"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
      </div>

      <div className="overflow-y-auto flex-1">
        {activeNotifications.map((notification) => (
          <NotificationItem
            key={notification.id}
            notification={notification}
            onDismiss={dismissNotification}
            onInspect={async () => {
              if (notification.status === 'pending') {
                await markNotificationRead(notification.id);
              }
            }}
            onActivate={async (target) => {
              if (notification.status === 'pending') {
                await markNotificationRead(notification.id);
              }
              window.dispatchEvent(new CustomEvent('originos:notification-activate', { detail: target }));
              onClose();
            }}
          />
        ))}
      </div>
    </div>
  );
}

function NotificationItem({
  notification,
  onDismiss,
  onActivate,
  onInspect,
}: {
  notification: Notification;
  onDismiss: (id: string) => Promise<void>;
  onActivate: (target: SystemNotificationActivationTarget) => Promise<void>;
  onInspect: () => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const isUnread = notification.status === 'pending';
  const activationTarget = getNotificationActivationTarget(notification);
  const detailsId = `notification-details-${notification.id}`;
  const actionLabel = activationTarget ? '立即处理' : expanded ? '收起详情' : '查看详情';

  const handlePrimaryAction = (): void => {
    if (activationTarget) {
      void onActivate(activationTarget);
      return;
    }
    setExpanded((value) => !value);
    if (!expanded) void onInspect();
  };

  return (
    <div className={`relative border-b border-border/70 transition-colors ${isUnread ? 'bg-secondary/70' : ''}`}>
      <button
        type="button"
        onClick={handlePrimaryAction}
        aria-label={`${actionLabel}：${notification.title}`}
        aria-expanded={activationTarget ? undefined : expanded}
        aria-controls={activationTarget ? undefined : detailsId}
        className="w-full px-4 py-3 pr-11 text-left transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <h4 className="truncate text-sm font-medium text-foreground">
              {notification.title}
            </h4>
            <span
              className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${getStatusBadge(
                notification.status
              )}`}
            >
              {getStatusLabel(notification.status)}
            </span>
          </div>
          <p className="line-clamp-2 text-xs text-muted-foreground">
            {notification.message}
          </p>
          <span className="mt-1 block text-[10px] text-muted-foreground/80">
            {formatTime(notification.createdAt)}
          </span>
          <span className={`mt-2 inline-flex items-center gap-1 text-[11px] font-medium ${activationTarget ? 'text-primary' : 'text-muted-foreground'}`}>
            {actionLabel}
            {activationTarget ? <ArrowUpRight className="h-3 w-3" aria-hidden="true" /> : <ChevronDown className={`h-3 w-3 transition-transform ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />}
          </span>
        </div>
        </div>
      </button>
        <button
          onClick={(event) => {
            event.stopPropagation();
            void onDismiss(notification.id);
          }}
          className="absolute right-3 top-3 z-10 shrink-0 p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="关闭通知"
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      {!activationTarget && expanded && <div id={detailsId} role="region" aria-label={`通知详情：${notification.title}`} className="mx-4 mb-4 rounded border border-border bg-secondary/70 p-3">
        <h5 className="break-words text-sm font-semibold text-foreground">{notification.title}</h5>
        <p className="mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">{notification.message}</p>
        <dl className="mt-3 grid grid-cols-2 gap-2 border-t border-border pt-3 text-[11px]">
          <div><dt className="text-muted-foreground/80">类型</dt><dd className="mt-0.5 break-words text-muted-foreground">{notification.type}</dd></div>
          <div><dt className="text-muted-foreground/80">状态</dt><dd className="mt-0.5 text-muted-foreground">{getStatusLabel(notification.status)}</dd></div>
          <div className="col-span-2"><dt className="text-muted-foreground/80">时间</dt><dd className="mt-0.5 text-muted-foreground">{new Date(notification.createdAt).toLocaleString('zh-CN', { hour12: false })}</dd></div>
        </dl>
      </div>}
    </div>
  );
}

function getNotificationActivationTarget(notification: Notification): SystemNotificationActivationTarget | null {
  const activationTarget = notification.payload["activationTarget"];
  if (isActivationTarget(activationTarget)) return activationTarget;

  const action = notification.payload["action"];
  if (!action || typeof action !== 'object') return null;
  const record = action as Record<string, unknown>;
  if (record["type"] === 'agent' && typeof record["agentName"] === 'string') {
    return {
      entryType: 'agent',
      entryId: record["agentName"],
      title: typeof notification.title === 'string' ? notification.title : record["agentName"],
      ...(typeof record["prompt"] === 'string' && record["prompt"].trim() ? { initialMessage: record["prompt"].trim() } : {}),
    };
  }
  if (record["type"] === 'skill' && typeof record["skillName"] === 'string') {
    return {
      entryType: 'skill',
      entryId: record["skillName"],
      title: record["skillName"],
      ...(typeof record["prompt"] === 'string' && record["prompt"].trim() ? { initialMessage: record["prompt"].trim() } : {}),
    };
  }
  return null;
}

function isActivationTarget(value: unknown): value is SystemNotificationActivationTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Record<string, unknown>;
  return (
    (target["entryType"] === 'project' || target["entryType"] === 'agent' || target["entryType"] === 'role-agent' || target["entryType"] === 'skill' || target["entryType"] === 'agent-collaboration') &&
    typeof target["entryId"] === 'string' &&
    (target["entryType"] !== 'agent-collaboration' || typeof target["runId"] === 'string') &&
    (target["title"] === undefined || typeof target["title"] === 'string') &&
    (target["initialMessage"] === undefined || typeof target["initialMessage"] === 'string')
  );
}
