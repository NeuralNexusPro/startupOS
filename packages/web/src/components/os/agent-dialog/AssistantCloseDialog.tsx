import { useContext, useEffect, useId, useLayoutEffect, useRef, type RefObject } from 'react';

import { useStore } from 'zustand';

import { AppWindowManager } from '@/services/AppWindowManager';
import { useAppWindowStore } from '@/store/appWindowStore';

import { getSessionTitle } from './AgentSessionSidebar';
import { AppWindowIdContext } from '../window/AppWindowContext';

import type { AssistantWindow } from './use-assistant-window';
import type { AssistantCloseState } from '@originos/core/lib/integrations/pi-agent/hooks';

const resultLabels = {
  completed: '已完成',
  stopped: '已停止',
  stopping: '正在停止',
  unknown: '待核实',
  stop_failed: '停止失败',
  save_failed: '保存失败',
  release_failed: '释放失败',
};

const button =
  'rounded-lg px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2';

interface CloseDialogProps {
  runtime: AssistantWindow;
  background: RefObject<HTMLDivElement>;
}

function closeHeading(phase: AssistantCloseState['phase'], count: number): string {
  switch (phase) {
    case 'failed':
      return '无法确认运行状态，窗口已保留';
    case 'incomplete':
      return '关闭未完成，窗口已保留';
    case 'cancelling':
      return '正在返回窗口';
    case 'confirming':
      return '正在停止并保存';
    case 'preview':
      return count ? `还有 ${count} 个会话正在运行` : '正在确认运行状态';
  }
  return '正在确认运行状态';
}

const ClosePrompt = ({
  runtime,
  background,
  close,
  onCancel,
}: CloseDialogProps & {
  close: AssistantCloseState;
  onCancel(): void;
}): JSX.Element => {
  const { manager, store } = runtime;
  const { phase, preview, incomplete, error } = close;
  const history = useStore(store, (state) => state.history);
  const titleId = useId();
  const descriptionId = useId();
  const details = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const actions = phase === 'preview' || phase === 'failed' || phase === 'incomplete';
  const checking = phase === 'checking' || (phase === 'preview' && !preview?.executions.length);
  const canCancel = actions && !checking;

  useLayoutEffect(() => {
    const content = background.current;
    if (content) {
      content.inert = true;
    }
    return (): void => {
      if (content) {
        content.inert = false;
      }
    };
  }, [background]);

  useLayoutEffect(() => {
    if (details.current) {
      details.current.scrollTop = 0;
    }
    (cancelButton.current ?? dialog.current)?.focus();
  }, [phase, preview]);

  const affected = preview?.executions ?? [];
  const rows = incomplete?.results ?? affected;
  const titles = new Map(affected.map((item) => [item.sessionId, item.title]));
  const historyById = new Map(history.map((row) => [row.sessionId, row]));
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  const names = rows.map((item) => {
    const entry = historyById.get(item.sessionId);
    const name = titles.get(item.sessionId) ?? (entry ? getSessionTitle(entry) : '未命名会话');
    if (seen.has(name)) {
      duplicates.add(name);
    }
    seen.add(name);
    return name;
  });
  const failed = phase === 'failed';
  const retry = failed || phase === 'incomplete';
  const heading = closeHeading(phase, affected.length);
  let description = '关闭将停止以下会话，已生成的内容会保留。';
  if (retry) {
    description = '已停止的会话不会重新运行。请重试或返回窗口。';
  }
  if (checking || !actions) {
    description = '请稍候，窗口将在操作完成后更新。';
  }

  return (
    <div
      className="native-no-drag absolute inset-0 z-50 flex items-center justify-center bg-black/30 p-3"
      onClick={(event) => {
        if (canCancel && event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <div
        ref={dialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={!canCancel}
        tabIndex={-1}
        className="flex max-h-full w-full max-w-md flex-col gap-3 rounded-xl bg-white p-4 shadow-xl outline-none dark:bg-gray-900"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (canCancel) {
              onCancel();
            }
          }
          if (details.current && (event.key === 'PageDown' || event.key === 'PageUp')) {
            event.preventDefault();
            details.current.scrollTop += details.current.clientHeight * (event.key === 'PageDown' ? 1 : -1);
          }
          if (event.key === 'Tab') {
            event.preventDefault();
            const buttons = dialog.current?.querySelectorAll('button');
            if (!buttons?.length) {
              return;
            }
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            (document.activeElement === first ? last : first)?.focus();
          }
        }}
      >
        <h3 id={titleId} className="shrink-0 font-bold">
          {heading}
        </h3>
        <div ref={details} className="min-h-0 overflow-y-auto overscroll-contain text-sm">
          <p id={descriptionId}>{description}</p>
          {error && (
            <p role="alert" className="mt-1 text-red-600">
              {error.message}
            </p>
          )}
          <ul className="mt-2 space-y-1">
            {rows.map((item, index) => (
              <li
                key={item.sessionId}
                className="flex items-start gap-2 rounded-md bg-gray-100 px-2 py-1 dark:bg-gray-800"
              >
                <span className="min-w-0 flex-1 break-words">
                  {names[index]}
                  {duplicates.has(names[index]!) && (
                    <span className="text-xs text-gray-600 dark:text-gray-300">
                      {`（会话 ${index + 1}）`}
                      {historyById.get(item.sessionId)?.createdAt
                        ? new Date(historyById.get(item.sessionId)!.createdAt).toLocaleString('zh-CN')
                        : ''}
                    </span>
                  )}
                </span>
                {'state' in item && <span className="shrink-0">{resultLabels[item.state]}</span>}
                {retry && !('state' in item) && <span className="shrink-0">待核实</span>}
              </li>
            ))}
          </ul>
        </div>
        {canCancel && (
          <div className="flex shrink-0 justify-end gap-2">
            <button
              type="button"
              ref={cancelButton}
              className={`${button} border border-gray-300`}
              onClick={onCancel}
            >
              {retry ? '返回窗口' : '取消'}
            </button>
            <button
              type="button"
              className={`${button} bg-red-600 text-white hover:bg-red-700`}
              onClick={() => {
                if (failed) {
                  void manager.preflightClose();
                } else if (retry) {
                  void manager.retryClose();
                } else {
                  void manager.confirmClose();
                }
              }}
            >
              {retry ? '重试' : '停止并关闭'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

/** Electron owns native close/quit. Only an in-app AppWindow requests a Web preview. */
export const AssistantCloseDialog = ({ runtime, background }: CloseDialogProps): JSX.Element | null => {
  const windowId = useContext(AppWindowIdContext);
  const requested = useAppWindowStore((state) =>
    Boolean(windowId && state.windows[windowId]?.metadata?.['closeRequested'])
  );
  const content = useAppWindowStore((state) => (windowId ? state.windows[windowId]?.content : undefined));
  const { manager, store } = runtime;
  const close = useStore(store, (state) => state.close);
  const returnFocus = useRef<Element | null>(null);

  // Capture before preflight disables the composer. Restore only after cancellation
  // re-enables the original button or input, including under StrictMode.
  useLayoutEffect(() => {
    if (requested) {
      returnFocus.current = document.activeElement;
    } else {
      const target = returnFocus.current;
      returnFocus.current = null;
      if (target instanceof HTMLElement && target.isConnected) {
        target.focus();
      }
    }
  }, [requested]);

  useEffect(() => {
    if (requested) {
      void manager.preflightClose();
    }
  }, [requested, manager]);

  useEffect(() => {
    if (!requested || !windowId || !content) {
      return;
    }
    if (close.phase === 'preview' && !close.preview?.executions.length) {
      void manager.confirmClose();
    }
    if (close.phase === 'closed') {
      AppWindowManager.getInstance().handleAssistantWindowClosed(windowId, content);
    }
  }, [close, content, manager, requested, windowId]);

  if (!windowId || !requested || close.phase === 'open' || close.phase === 'closed') {
    return null;
  }
  const cancel = async (): Promise<void> => {
    if (await manager.cancelClose()) {
      useAppWindowStore.getState().cancelClose(windowId);
    }
  };
  return (
    <ClosePrompt runtime={runtime} background={background} close={close} onCancel={() => void cancel()} />
  );
};
