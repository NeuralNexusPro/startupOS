import { z } from 'zod';

import { batchFile, currentArtifact, readBatchFile, type BatchSnapshot, type BatchState } from './batch-progress';
import { loadedAgentViewer } from './conversation-workbench';

export interface BatchSavePrompt {
  names: string[];
  decide: (accept: boolean) => void;
}

export interface BatchViewer {
  update: (state: BatchState) => void;
  close: () => void;
}

const requestId = z.string().min(1).max(128);
const message = z.discriminatedUnion('type', [
  z.object({ type: z.literal('batch:subscribe'), scope: z.unknown() }).strict(),
  z.object({ type: z.literal('batch:read'), scope: z.unknown(), requestId, file: batchFile }).strict(),
  z.object({ type: z.literal('batch:save'), scope: z.unknown(), requestId, files: z.array(z.unknown()).nonempty() }).strict(),
]);

// Use the same inert MIME and download attribute as binary attachments. Only the host creates the URL.
function download(name: string, bytes: Uint8Array): void {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.rel = 'noopener noreferrer';
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** One channel per verified document. The page echoes the ready scope on every request. */
export function connectBatchViewer(
  frame: HTMLIFrameElement, route: string, first: BatchSnapshot, onSubscribe: () => void,
  prompt: (value?: BatchSavePrompt) => void, notify: (text: string) => void, onBack: () => void,
): BatchViewer {
  const doc = frame.contentDocument;
  const viewer = frame.contentWindow;
  const { definitionId, runId, workItemId, observerWorkItemId, batchKey, pageId } = first;
  const scope = { definitionId, runId, workItemId, observerWorkItemId, batchKey, pageId, channelId: crypto.randomUUID() };
  let snapshot: BatchSnapshot = first;
  let subscribed = false;
  let disconnected = false;
  let saving = false;
  const owner = new AbortController();
  function active(): boolean {
    return !owner.signal.aborted && frame.isConnected && frame.contentWindow === viewer
      && frame.contentDocument === doc && loadedAgentViewer(frame, route);
  }
  const current = (): BatchSnapshot | undefined => !disconnected && active() ? snapshot : undefined;
  function post(type: string, fields: object = {}): void {
    if (active()) { viewer?.postMessage({ type, scope, ...fields }, window.location.origin); }
  }

  async function save(id: string, files: unknown[]): Promise<void> {
    if (saving) { post('batch:result', { requestId: id, status: 'busy' }); return; }
    saving = true;
    const selected = files.map(raw => {
      const parsed = batchFile.safeParse(raw);
      if (!parsed.success) { return; }
      const file = currentArtifact(current(), parsed.data);
      return file && { file: parsed.data, name: file.displayName };
    });
    const names = selected.flatMap(choice => choice ? [choice.name] : []);
    const confirmed = names.length > 0 && await new Promise<boolean>(resolve => {
      const cancel = (): void => resolve(false);
      owner.signal.addEventListener('abort', cancel, { once: true });
      prompt({ names, decide: accept => {
        owner.signal.removeEventListener('abort', cancel);
        prompt();
        resolve(accept);
      } });
    });
    const results: string[] = [];
    for (const choice of selected) {
      if (!active()) { return; }
      if (!choice) { results.push('unavailable'); continue; }
      if (!confirmed) { results.push('cancelled'); continue; }
      const bytes = await readBatchFile(current, choice.file, owner.signal);
      if (!bytes || !currentArtifact(current(), choice.file)) { results.push('unavailable'); continue; }
      try {
        download(choice.name, bytes);
        results.push('requested');
      } catch { results.push('failed'); }
    }
    saving = false;
    if (!active()) { return; }
    const failed = results.flatMap((result, index) =>
      result === 'failed' || result === 'unavailable' ? [`第 ${index + 1} 项${result === 'failed' ? '下载失败' : '文件已失效'}`] : []);
    notify(failed.join('，') || (confirmed ? '已请求下载，请在下载列表中查看。' : '已取消下载。'));
    post('batch:result', { requestId: id, results });
  }

  function receive(event: MessageEvent<unknown>): void {
    if (event.origin !== window.location.origin || event.source !== viewer || !active()) { return; }
    const parsed = message.safeParse(event.data);
    if (!parsed.success) { return; }
    const input = parsed.data;
    const actual = input.scope as Record<string, unknown> | null;
    if (!actual || Object.entries(scope).some(([key, value]) => actual[key] !== value)) { return; }
    if (input.type === 'batch:subscribe') {
      subscribed = true;
      onSubscribe();
      post('batch:progress', { progress: snapshot });
      return;
    }
    if (!subscribed) { return; }
    if (input.type === 'batch:save') { void save(input.requestId, input.files); return; }
    void readBatchFile(current, input.file, owner.signal).then(bytes => {
      if (!active()) { return; }
      const valid = bytes && currentArtifact(current(), input.file);
      if (!valid) { notify('文件已失效，请重新选择。'); }
      post('batch:file', { requestId: input.requestId, ...(valid ? { status: 'available', bytes } : { status: 'unavailable' }) });
    });
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !active()) { return; }
    event.preventDefault();
    onBack();
  }
  function close(): void {
    owner.abort();
    window.removeEventListener('message', receive);
    doc?.removeEventListener('keydown', onKeyDown);
  }
  window.addEventListener('message', receive);
  doc?.addEventListener('keydown', onKeyDown);
  post('batch:ready');
  return {
    close,
    update(state): void {
      if (state.snapshot?.batchKey !== batchKey || state.snapshot.pageId !== pageId) { close(); return; }
      disconnected = state.status === 'disconnected';
      if (state.status !== 'available') { return; }
      const previous = snapshot;
      snapshot = state.snapshot;
      if (subscribed) {
        const change = state.change;
        post('batch:progress', { progress: change.mode === 'delta' && change.baseRevision === previous.revision ? change : snapshot });
      }
    },
  };
}
