'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  listDeliverables, readDeliverable, sameDelivery, type DeliverySelection,
} from '@/services/agent-collaboration/deliverables';
import { downloadAttachment } from '@/services/download-attachment';

import { Button } from '@/components/ui/button';

import { DeliverableWorkbench, previewContent, type Preview } from './DeliverableWorkbench';

import type { StandaloneDeliverable } from '@originos/core/modules/collaboration-runtime/facade';

const unavailable = '文件已失效或无权查看，请重新核对。';
const unsupported = '此文件无法安全预览，可尝试下载原文件。';

interface FileProps {
  selection: DeliverySelection;
  file: StandaloneDeliverable;
  refresh: () => void;
}

const FileActions = ({ selection, file, refresh }: FileProps): React.ReactElement => {
  const [preview, setPreview] = useState<Preview>();
  const [invalid, setInvalid] = useState(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const reload = useRef<HTMLButtonElement>(null);
  const owner = useRef<AbortController>();
  const busy = useRef(false);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !preview) { (invalid ? reload : trigger).current?.focus({ preventScroll: true }); }
    wasOpen.current = !!preview;
  }, [preview, invalid]);

  function invalidate(): void {
    owner.current?.abort();
    setInvalid(true);
    setPreview(undefined);
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    owner.current = controller;
    const timer = window.setTimeout(invalidate, Math.max(0, file.expiresAt - Date.now()));
    return (): void => { controller.abort(); window.clearTimeout(timer); };
  }, [file]);

  // While the document is open, recheck the grant and version, never its body.
  useEffect(() => {
    if (!preview) { return; }
    const controller = new AbortController();
    let checking = false;
    async function check(): Promise<void> {
      if (checking) { return; }
      checking = true;
      const files = await listDeliverables(selection, controller.signal);
      checking = false;
      if (!controller.signal.aborted && !files?.some(current => sameDelivery(current, file))) { invalidate(); }
    }
    const timer = window.setInterval(() => void check(), 3000);
    window.addEventListener('focus', check);
    return (): void => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [selection, file, preview]);

  async function open(purpose: 'preview' | 'download'): Promise<void> {
    const signal = owner.current?.signal;
    if (busy.current || !signal || signal.aborted) { return; }
    busy.current = true;
    setPending(true);
    setNotice('');
    try {
      const result = await readDeliverable(selection.query, file, purpose, signal);
      if (signal.aborted) { return; }
      if (result === 'unavailable') { invalidate(); }
      else if (result === 'too_large') { setNotice(purpose === 'preview' ? '文件过大，无法预览。' : '文件超出下载大小限制。'); }
      else if (result === 'unsupported') { setNotice(unsupported); }
      else if (purpose === 'download') {
        downloadAttachment(file.displayName, result);
        setNotice('已请求下载，请在下载列表中查看。');
      } else {
        const content = previewContent(file, result);
        if (content) { setPreview(content); }
        else { setNotice(unsupported); }
      }
    } catch { setNotice(purpose === 'preview' ? unsupported : '下载失败，请重新核对。'); }
    finally {
      busy.current = false;
      if (!signal.aborted) { setPending(false); }
    }
  }

  const action = { html: '查看页面', markdown: '查看文档', default: selection.query.itemId ? '查看文件' : undefined }[file.artifactDisplay];
  const suffix = selection.query.itemId ? ` ${file.displayName}` : '';
  return <div className="space-y-2 border-t pt-2">
    <p className="break-all font-medium">{file.displayName}</p>
    {invalid ? <>
      <p role="status">{unavailable}</p>
      <Button type="button" ref={reload} variant="outline" size="sm" onClick={refresh}>重新核对文件</Button>
    </> : <>
      <div className="flex flex-wrap gap-2">
        {action && <Button type="button" ref={trigger} size="sm" disabled={pending}
          aria-label={action + suffix} onClick={() => void open('preview')}>{action}</Button>}
        <Button type="button" variant="outline" size="sm" aria-label={`下载${suffix}`} disabled={pending}
          onClick={() => void open('download')}>下载</Button>
      </div>
      {(pending || notice) && <p role="status">{pending ? '正在核对文件…' : notice}</p>}
      {preview && <DeliverableWorkbench file={file} preview={preview} onBack={() => setPreview(undefined)} />}
    </>}
  </div>;
};

const AuthorizedFiles = ({ selection: initial, refresh }: Pick<FileProps, 'selection' | 'refresh'>): React.ReactElement => {
  const [selection] = useState(initial);
  const [files, setFiles] = useState<readonly StandaloneDeliverable[]>();
  useEffect(() => {
    const controller = new AbortController();
    void listDeliverables(selection, controller.signal).then(result => {
      if (!controller.signal.aborted) { setFiles(result ?? []); }
    });
    return (): void => controller.abort();
  }, [selection]);
  if (!files) { return <p role="status">正在核对交付物…</p>; }
  if (!files.length) {
    return <div className="space-y-2">
      <p role="status">{unavailable}</p>
      <Button type="button" size="sm" variant="outline" onClick={refresh}>重新核对文件</Button>
    </div>;
  }
  return <div className="space-y-2">
    {selection.state === 'pending_hitl' && <p className="font-medium text-yellow-600">待验收 · 仅供核对</p>}
    {files.map(file => <FileActions key={file.ref} selection={selection} file={file} refresh={refresh} />)}
  </div>;
};

// A new target or submission tears down the entire viewer, including in-flight IPC and downloads.
export const DeliverableFiles = (props: DeliverySelection): React.ReactElement => {
  const [generation, setGeneration] = useState(0);
  const { query: { definitionId, runId, workItemId, itemId }, state, revision, display } = props;
  const key = JSON.stringify([definitionId, runId, workItemId, itemId, state, revision, display, generation]);
  return <AuthorizedFiles key={key} selection={props} refresh={() => setGeneration(value => value + 1)} />;
};
