'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

import { parseWorkerPresentation, type SessionPresentationArtifactView, type SessionPresentationView } from '@originos/core/lib/features/agent/presentation';
import { ExternalLink, Loader2, PanelRight, PanelRightClose, RefreshCw, X } from 'lucide-react';

import { readWorkerArtifact } from '@/services/agent-collaboration/deliverables';
import { loadedAgentViewer } from '@/services/conversation-workbench';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { WorkspaceWindow } from '@/components/os/workspace';

import { BatchWorkbench, type BatchWorkbenchProps } from './BatchWorkbench';
import { getWorkbenchArtifactRenderer, type WorkbenchRendererResource } from './renderer-registry';

import type { WorkerSessionPreview, WorkerSessionScope } from '@/services/agent-collaboration/board';

interface WorkbenchSidebarProps {
  sessionId: string;
  keepOpenWhenEmpty?: boolean;
  onOpenLegacyWorkspace?: () => void;
  onOpenWorkspaceView?: () => void;
  triggerRef?: RefObject<HTMLButtonElement>;
}

const MIN_WORKBENCH_WIDTH = 240;
const MAX_WORKBENCH_WIDTH = 1200;
const MIN_CHAT_WIDTH = 240;
const toolbarButton = 'rounded p-1 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:hover:bg-white/10';
const WORKBENCH_WIDTH_CLASSES = [
  'w-[240px]', 'w-[260px]', 'w-[280px]', 'w-[300px]', 'w-[320px]', 'w-[340px]',
  'w-[360px]', 'w-[380px]', 'w-[400px]', 'w-[420px]', 'w-[440px]', 'w-[460px]',
  'w-[480px]', 'w-[500px]', 'w-[520px]', 'w-[540px]', 'w-[560px]', 'w-[580px]',
  'w-[600px]', 'w-[620px]', 'w-[640px]', 'w-[660px]', 'w-[680px]', 'w-[700px]',
  'w-[720px]', 'w-[740px]', 'w-[760px]', 'w-[780px]', 'w-[800px]', 'w-[820px]',
  'w-[840px]', 'w-[860px]', 'w-[880px]', 'w-[900px]', 'w-[920px]', 'w-[940px]',
  'w-[960px]', 'w-[980px]', 'w-[1000px]', 'w-[1020px]', 'w-[1040px]', 'w-[1060px]',
  'w-[1080px]', 'w-[1100px]', 'w-[1120px]', 'w-[1140px]', 'w-[1160px]', 'w-[1180px]',
  'w-[1200px]',
] as const;

function isAllowedWorkbenchUrl(value: string): boolean {
  try {
    const url = new URL(value, window.location.origin);
    return url.origin === window.location.origin
      && (url.pathname.startsWith('/api/sandbox/apps/')
        || url.pathname === '/workspace' || url.pathname.startsWith('/workspace/'));
  } catch {
    return false;
  }
}

const SameOriginFrame = ({ view, reloadToken, readOnly, artifactBlob }: {
  view: { title: string; url: string };
  reloadToken: number;
  readOnly?: boolean;
  artifactBlob?: string;
}): JSX.Element => {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const loadTimeoutRef = useRef<number | null>(null);
  const clearLoadTimeout = useCallback(() => {
    if (loadTimeoutRef.current === null) { return; }
    window.clearTimeout(loadTimeoutRef.current);
    loadTimeoutRef.current = null;
  }, []);
  useEffect(() => {
    setLoaded(false);
    setFailed(false);
    clearLoadTimeout();
    loadTimeoutRef.current = window.setTimeout(() => {
      loadTimeoutRef.current = null;
      setFailed(true);
    }, 10_000);
    return clearLoadTimeout;
  }, [clearLoadTimeout, reloadToken, view.url]);
  if (failed) {
    return <div role="alert" className="p-4 text-sm text-foreground">视图暂时不可用，请使用刷新重试。</div>;
  }
  return (
    <div className="relative h-full w-full">
      {!loaded && <div role="status" className="absolute inset-0 z-10 flex items-center justify-center bg-card text-sm text-card-foreground"><Loader2 className="mr-2 h-4 w-4 animate-spin" />加载视图…</div>}
      <iframe
        key={reloadToken}
        title={view.title}
        data-worker-artifact={artifactBlob}
        src={view.url}
        sandbox="allow-scripts allow-same-origin"
        className="h-full w-full border-0"
        onLoad={({ currentTarget }) => {
          clearLoadTimeout();
          if (readOnly && !loadedAgentViewer(currentTarget, view.url)) {
            setFailed(true);
            return;
          }
          setLoaded(true);
          setFailed(false);
        }}
        onErrorCapture={() => {
          clearLoadTimeout();
          setFailed(true);
        }}
      />
    </div>
  );
};

function ArtifactView({ view, reloadToken }: { view: SessionPresentationArtifactView; reloadToken: number }) {
  const outcome = useMemo<{ resource?: WorkbenchRendererResource; failed: boolean }>(() => {
    const factory = getWorkbenchArtifactRenderer(view.artifact.mediaType);
    try {
      if (factory) {
        const resource = factory(view);
        return isAllowedWorkbenchUrl(resource.url)
          ? { resource, failed: false }
          : { failed: true };
      }
      if (view.url) {
        return isAllowedWorkbenchUrl(view.url)
          ? { resource: { url: view.url, title: view.title }, failed: false }
          : { failed: true };
      }
      return { failed: false };
    } catch {
      return { failed: true };
    }
  }, [view]);

  useEffect(() => () => outcome.resource?.dispose?.(), [outcome]);
  if (outcome.failed) return <div role="alert" className="p-4 text-sm text-red-600">视图暂时不可用，请稍后重试。</div>;
  if (!outcome.resource) return <div className="p-4 text-sm text-gray-500">不支持的工件类型</div>;
  return <SameOriginFrame reloadToken={reloadToken} view={{ title: outcome.resource.title ?? view.title, url: outcome.resource.url }} />;
}

function desktopWidthClass(width: number): string {
  const snapped = Math.max(MIN_WORKBENCH_WIDTH, Math.min(MAX_WORKBENCH_WIDTH, Math.round(width / 20) * 20));
  return WORKBENCH_WIDTH_CLASSES[(snapped - MIN_WORKBENCH_WIDTH) / 20] ?? 'w-[420px]';
}

export function calculateWorkbenchWidth(hostRight: number, hostWidth: number, pointerX: number): number {
  const maxWidth = calculateWorkbenchMaxWidth(hostWidth);
  const requestedWidth = Math.round((hostRight - pointerX) / 20) * 20;
  return Math.max(MIN_WORKBENCH_WIDTH, Math.min(maxWidth, requestedWidth));
}

function calculateWorkbenchMaxWidth(hostWidth: number): number {
  return Math.max(
    MIN_WORKBENCH_WIDTH,
    Math.floor(Math.min(MAX_WORKBENCH_WIDTH, hostWidth - MIN_CHAT_WIDTH) / 20) * 20,
  );
}

const WorkbenchView = ({ view, reloadToken, readOnly, artifactBlob }: {
  view: SessionPresentationView; reloadToken: number; readOnly?: boolean; artifactBlob?: string;
}): JSX.Element | null => {
  if (readOnly) {
    if (view.kind === 'workspace' || !view.url) { return null; }
    return <SameOriginFrame readOnly artifactBlob={artifactBlob} reloadToken={reloadToken} view={{ title: view.title, url: view.url }} />;
  }
  if (view.kind === 'page') { return <SameOriginFrame reloadToken={reloadToken} view={view} />; }
  if (view.kind === 'artifact') { return <ArtifactView reloadToken={reloadToken} view={view} />; }
  return (
    <WorkspaceWindow
      projectId={`${view.workspace.entryType}-${view.workspace.entryId}`}
      projectName={view.title}
      entryType={view.workspace.entryType}
      entryId={view.workspace.entryId}
      initialFilePath={view.workspace.relativePath}
    />
  );
};

interface WorkerWorkbenchProps {
  sessionId: string;
  agentId: string;
  runId: string;
  readOnlyPreview: WorkerSessionPreview;
  submittedItem?: WorkerSessionScope;
}

const SubmittedArtifact = ({ scope, preview }: { scope: WorkerSessionScope; preview: WorkerSessionPreview }): JSX.Element => {
  const [source, setSource] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    let timer: number | undefined;
    function clear(): void {
      controller.abort();
      window.clearTimeout(timer);
      if (url) { URL.revokeObjectURL(url); }
      url = undefined;
    }
    function fail(): void {
      if (!signal.aborted) { clear(); setSource(''); }
    }
    void readWorkerArtifact(scope, preview, signal).then(result => {
      if (signal.aborted) { return; }
      if (!result) { fail(); return; }
      url = URL.createObjectURL(result.blob);
      setSource(url);
      // Recheck the grant without disrupting the active viewer.
      const recheck = async (): Promise<void> => {
        if (!await result.current().catch(() => false)) { fail(); return; }
        if (!signal.aborted) { timer = window.setTimeout(recheck, 3000); }
      };
      timer = window.setTimeout(recheck, 3000);
    }).catch(fail);
    return clear;
  }, [scope, preview]);
  if (source === undefined) { return <p role="status" className="p-4 text-sm">正在核对工件…</p>; }
  if (!source) { return <p role="alert" className="p-4 text-sm">无法核对工件的版本或读取权限，请刷新重试。</p>; }
  return <WorkbenchView readOnly artifactBlob={source} reloadToken={0} view={preview.view} />;
};

export const WorkbenchSidebar = (props: WorkbenchSidebarProps | WorkerWorkbenchProps | BatchWorkbenchProps): JSX.Element => {
  if ('batch' in props) { return <BatchWorkbench key={JSON.stringify(props.batch)} {...props} />; }
  return 'readOnlyPreview' in props ? <WorkerWorkbench {...props} /> : <ConversationWorkbench {...props} />;
};

/** No shared session store, workspace actions or renderer-supplied URL overrides. */
const WorkerWorkbench = ({ sessionId, agentId, runId, readOnlyPreview, submittedItem }: WorkerWorkbenchProps): JSX.Element => {
  const [reloadToken, setReloadToken] = useState(0);
  const { source, view } = readOnlyPreview;
  const canPreview = !!parseWorkerPresentation(readOnlyPreview, {
    sessionId, agentId, runId, toolName: source.toolName, toolCallId: source.toolCallId,
  }, window.location.origin);
  const content = !canPreview
    ? <p role="status" className="p-4 text-sm text-foreground">无法打开视图。预览地址或授权不可用。</p>
    : submittedItem?.itemId && view.kind === 'artifact' && view.artifact.buildId
      ? <SubmittedArtifact key={JSON.stringify([submittedItem, view, reloadToken])} scope={submittedItem} preview={readOnlyPreview} />
      : <WorkbenchView key={view.url} readOnly reloadToken={reloadToken} view={view} />;
  return (
    <aside aria-label="会话工作台" className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-border bg-card text-card-foreground">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm">
        <h3 className="min-w-0 flex-1 truncate font-bold">工作台 · {view.title}</h3>
        {canPreview && (
          <button type="button" aria-label="刷新当前视图" className="rounded p-1 hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setReloadToken(token => token + 1)}>
            <RefreshCw aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{content}</div>
    </aside>
  );
};

function ConversationWorkbench({ sessionId, keepOpenWhenEmpty, onOpenLegacyWorkspace, onOpenWorkspaceView, triggerRef }: WorkbenchSidebarProps) {
  const state = useConversationWorkbenchStore((store) => store.sessions[sessionId]);
  const close = useConversationWorkbenchStore((store) => store.close);
  const setActiveView = useConversationWorkbenchStore((store) => store.setActiveView);
  const closeView = useConversationWorkbenchStore((store) => store.closeView);
  const setWidth = useConversationWorkbenchStore((store) => store.setWidth);
  const [isDrawer, setIsDrawer] = useState(() => typeof window !== 'undefined' && window.innerWidth < 900);
  const [isResizing, setIsResizing] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const asideRef = useRef<HTMLElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const resizeBoundsRef = useRef<{ right: number; width: number } | null>(null);

  const resizeToPointer = useCallback((pointerX: number) => {
    const bounds = resizeBoundsRef.current;
    if (!bounds) return;
    setWidth(sessionId, calculateWorkbenchWidth(bounds.right, bounds.width, pointerX));
  }, [sessionId, setWidth]);

  useEffect(() => {
    const host = asideRef.current?.parentElement;
    if (!host) return;
    if (typeof ResizeObserver === 'undefined') {
      const update = () => setIsDrawer(window.innerWidth < 900);
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setIsDrawer(entry.contentRect.width < 900);
      if (entry.contentRect.width >= 900 && state?.width) {
        setWidth(sessionId, Math.min(state.width, calculateWorkbenchMaxWidth(entry.contentRect.width)));
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [sessionId, setWidth, state?.width]);

  const handleCollapse = useCallback(() => {
    close(sessionId);
    triggerRef?.current?.focus();
  }, [close, sessionId, triggerRef]);

  useEffect(() => {
    if (!state?.isOpen || !isDrawer) return;
    asideRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        handleCollapse();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [handleCollapse, isDrawer, state?.isOpen]);

  useEffect(() => {
    if (!isResizing) return;
    const handlePointerMove = (event: PointerEvent) => resizeToPointer(event.clientX);
    const handlePointerUp = () => setIsResizing(false);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp, { once: true });
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };
  }, [isResizing, resizeToPointer]);

  const handleResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    const host = asideRef.current?.parentElement;
    if (!host) return;
    const bounds = host.getBoundingClientRect();
    resizeBoundsRef.current = { right: bounds.right, width: bounds.width };
    setIsResizing(true);
    event.preventDefault();
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!state) return;
    const delta = event.key === 'ArrowLeft' ? 20 : event.key === 'ArrowRight' ? -20 : 0;
    if (delta !== 0) {
      const hostWidth = asideRef.current?.parentElement?.getBoundingClientRect().width ?? 1120;
      setWidth(sessionId, Math.min(calculateWorkbenchMaxWidth(hostWidth), state.width + delta));
      event.preventDefault();
    } else if (event.key === 'Home' || event.key === 'End') {
      const hostWidth = asideRef.current?.parentElement?.getBoundingClientRect().width ?? 1120;
      setWidth(sessionId, event.key === 'Home' ? 320 : calculateWorkbenchMaxWidth(hostWidth));
      event.preventDefault();
    }
  };

  if (!state?.isOpen) return null;
  const active = state.views.find((view) => view.viewId === state.activeViewId) ?? state.views.at(-1);
  const handleClosePreview = (): void => {
    if (!active) {
      return;
    }
    closeView(sessionId, active.viewId, keepOpenWhenEmpty);
    if (state.views.length === 1) {
      const target = keepOpenWhenEmpty ? collapseRef : triggerRef;
      target?.current?.focus();
    }
  };

  return (
    <aside
      data-testid="workbench-sidebar"
      ref={asideRef}
      tabIndex={-1}
      data-layout={isDrawer ? 'drawer' : 'split'}
      aria-label="会话工作台"
      className={isDrawer
        ? 'absolute inset-y-0 right-0 z-40 flex w-11/12 max-w-2xl flex-col border-l border-t border-slate-200 bg-white shadow-xl dark:border-slate-700 dark:bg-gray-900'
        : `relative flex shrink-0 flex-col border-l border-t border-slate-200 bg-white/95 dark:border-slate-700 dark:bg-gray-900/95 ${desktopWidthClass(state.width)}`}
    >
      {!isDrawer && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整工作台宽度"
          aria-valuemin={MIN_WORKBENCH_WIDTH}
          aria-valuemax={MAX_WORKBENCH_WIDTH}
          aria-valuenow={state.width}
          tabIndex={0}
          onPointerDown={handleResizeStart}
          onKeyDown={handleResizeKeyDown}
          className={`native-no-drag absolute inset-y-0 -left-2 z-20 w-4 cursor-col-resize touch-none outline-none before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-gray-200 before:transition-colors hover:before:w-0.5 hover:before:bg-sky-400 focus:before:w-0.5 focus:before:bg-sky-500 dark:before:bg-gray-700 ${isResizing ? 'bg-sky-500/10 before:w-0.5 before:bg-sky-500' : ''}`}
        />
      )}
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{active?.title ?? '工作台'}</div>
        </div>
        {active?.kind === 'workspace' && onOpenLegacyWorkspace && (
          <button type="button" aria-label="在独立窗口打开" title="在独立窗口打开" onClick={onOpenLegacyWorkspace} className={toolbarButton}>
            <ExternalLink className="h-4 w-4" />
          </button>
        )}
        {active && (
          <button type="button" aria-label="刷新当前视图" title="刷新当前视图" onClick={() => setReloadToken((value) => value + 1)} className={toolbarButton}>
            <RefreshCw className="h-4 w-4" />
          </button>
        )}
        {active && (
          <button type="button" aria-label="关闭当前预览" title="关闭当前预览" onClick={handleClosePreview} className={toolbarButton}>
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
        <button ref={collapseRef} type="button" aria-label="收起右侧工作台" title="收起右侧工作台" onClick={handleCollapse} className={toolbarButton}>
          <PanelRightClose aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      {state.views.length > 1 && (
        <div role="tablist" aria-label="工作台视图" className="flex gap-1 overflow-x-auto border-b px-2 py-1">
          {state.views.map((view) => (
            <button
              key={view.viewId}
              type="button"
              role="tab"
              aria-selected={view.viewId === active?.viewId}
              onClick={() => setActiveView(sessionId, view.viewId)}
              className={view.viewId === active?.viewId ? 'rounded bg-primary/10 px-2 py-1 text-xs text-primary' : 'rounded px-2 py-1 text-xs text-gray-500 hover:bg-gray-100'}
            >
              {view.title}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        {active ? <WorkbenchView reloadToken={reloadToken} view={active} /> : (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-gray-500 dark:text-gray-400">
            <div className="rounded-2xl bg-sky-50 p-3 text-sky-600 dark:bg-sky-950/40 dark:text-sky-300">
              <PanelRight aria-hidden="true" className="h-6 w-6" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-700 dark:text-gray-200">结果将在这里显示</p>
              <p className="mt-1 max-w-72 text-xs leading-5">你可以继续对话，预览就绪后会自动打开。</p>
            </div>
            {onOpenWorkspaceView && (
              <button
                type="button"
                onClick={onOpenWorkspaceView}
                className="rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                加载工作区
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
