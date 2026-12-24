'use client';

import { useLayoutEffect, useRef, useState } from 'react';

import { ArrowLeft, RefreshCw } from 'lucide-react';

import { observeBatch, type BatchSelection, type BatchState } from '@/services/batch-progress';
import { connectBatchViewer, type BatchSavePrompt, type BatchViewer } from '@/services/batch-viewer';
import { batchViewerRoute, loadedAgentViewer } from '@/services/conversation-workbench';

import { Button } from '@/components/ui/button';

export interface BatchWorkbenchProps {
  batch: BatchSelection;
  title: string;
  onBack: () => void;
}

const BatchPage = ({ batch, onBack }: Pick<BatchWorkbenchProps, 'batch' | 'onBack'>): JSX.Element => {
  const [state, setState] = useState<BatchState>({ status: 'loading' });
  const [ready, setReady] = useState(false);
  const [prompt, setPrompt] = useState<BatchSavePrompt>();
  const [notice, setNotice] = useState('');
  const viewer = useRef<BatchViewer>();
  const stop = useRef<() => void>();
  const route = batchViewerRoute(batch.agentId);
  const snapshot = state.snapshot;

  function unavailable(): void {
    stop.current?.();
    viewer.current?.close();
    viewer.current = undefined;
    setPrompt(undefined);
    setNotice('');
    setState({ status: 'unavailable' });
  }

  useLayoutEffect(() => {
    if (!route) { return; }
    stop.current = observeBatch(batch, next => {
      if (next.status === 'unavailable') { unavailable(); return; }
      viewer.current?.update(next);
      setState(next);
    });
    return (): void => stop.current?.();
  }, [batch, route]);

  useLayoutEffect(() => {
    setReady(false);
    setPrompt(undefined);
    setNotice('');
    return (): void => {
      viewer.current?.close();
      viewer.current = undefined;
    };
  }, [snapshot?.batchKey, snapshot?.pageId]);

  const waiting = !ready && state.status === 'available';
  useLayoutEffect(() => {
    if (!waiting) { return; }
    const timeout = window.setTimeout(unavailable, 10_000);
    return (): void => window.clearTimeout(timeout);
  }, [waiting, snapshot?.batchKey]);

  if (!route || state.status === 'unavailable') {
    return <p role="alert" className="p-4 text-sm text-muted-foreground">批次工作台不可用。请确认已安装受信页面且仍有查看权限，或返回任务详情。</p>;
  }
  return <>
    {state.status === 'disconnected' && <p role="status" className="px-3 py-2 text-xs text-yellow-600">
      正在重新连接…{state.updatedAt && ` 上次更新 ${new Date(state.updatedAt).toLocaleTimeString()}`}
    </p>}
    {prompt && <section aria-label="确认下载" className="flex flex-wrap items-center gap-2 border-b p-3 text-sm">
      <p className="max-h-16 min-w-0 flex-1 overflow-auto break-all">下载 {prompt.names.length} 个文件 · {prompt.names.join('、')}</p>
      <Button autoFocus size="sm" variant="outline" onClick={() => prompt.decide(false)}>取消</Button>
      <Button size="sm" disabled={state.status !== 'available'} onClick={event => {
        if (event.nativeEvent.isTrusted) { prompt.decide(true); }
      }}>确认下载</Button>
    </section>}
    {notice && <p role="status" className="max-h-16 overflow-auto px-3 py-2 text-xs">{notice}</p>}
    {!ready && state.status !== 'disconnected' && <p role="status" className="p-3 text-sm text-muted-foreground">正在加载批次工作台…</p>}
    {snapshot && <iframe key={snapshot.batchKey} title="批次进度" sandbox="allow-scripts allow-same-origin"
      className="min-h-0 w-full flex-1 border-0" src={route} onErrorCapture={unavailable}
      onLoad={({ currentTarget }) => {
        if (!loadedAgentViewer(currentTarget, route)) { unavailable(); return; }
        viewer.current?.close();
        setReady(false);
        setPrompt(undefined);
        viewer.current = connectBatchViewer(currentTarget, route, snapshot, () => setReady(true), setPrompt, setNotice, onBack);
        if (state.status !== 'available') { viewer.current.update(state); }
      }} />}
  </>;
};

export const BatchWorkbench = ({ batch, title, onBack }: BatchWorkbenchProps): JSX.Element => {
  const [reload, setReload] = useState(0);
  return <aside aria-label={`批次工作台 · ${title}`} role="dialog" className="flex h-full min-h-0 w-full min-w-0 flex-col"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) { return; }
      event.preventDefault();
      event.stopPropagation();
      onBack();
    }}>
    <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <Button autoFocus size="sm" variant="ghost" onClick={onBack}><ArrowLeft aria-hidden="true" className="mr-1 size-4" />返回任务详情</Button>
      <h2 className="min-w-0 flex-1 truncate text-sm font-bold">{title} · 只读</h2>
      <Button size="icon" variant="ghost" aria-label="刷新批次工作台" onClick={() => setReload(value => value + 1)}>
        <RefreshCw aria-hidden="true" className="size-4" />
      </Button>
    </header>
    <BatchPage key={reload} batch={batch} onBack={onBack} />
  </aside>;
};
