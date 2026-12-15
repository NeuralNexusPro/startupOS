'use client';

import { useEffect, useRef, useState } from 'react';

import { ArrowUp, X } from 'lucide-react';

import { boardApi, BoardRequestError, type LaunchRequest, type LaunchTarget, type RunRef } from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';

interface Props {
  open: boolean;
  scope?: string;
  preferred?: string;
  onClose: () => void;
  onBuild?: () => void;
  onAccepted: (ref: RunRef, message: string, generation: number) => void;
  generation: number;
}

type Intent = { request: LaunchRequest; owner: number; phase: 'sending' | 'unknown' | 'checking' | 'retry' };
type Pending = { request: LaunchRequest; target: LaunchTarget };

// Only unresolved submissions belong in this window's storage. A draft never does.
function readPending(key: string): Pending | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) {return;}
    const pending = JSON.parse(raw) as Pending;
    const { target, request } = pending;
    if (typeof target?.name === 'string' && typeof target.id === 'string' && Number.isSafeInteger(target.version)
        && target.id === request?.definitionId && target.version === request.version && typeof request.requestId === 'string'
        && typeof request.message === 'string' && request.message.trim() && Array.from(request.message).length <= 4000) {
      return pending;
    }
  } catch { /* Session storage may be unavailable; preserve the in-memory intent. */ }
  return undefined;
}

function forgetPending(key: string, requestId: string): void {
  if (readPending(key)?.request.requestId !== requestId) {return;}
  try {sessionStorage.removeItem(key);} catch { /* Storage is optional. */ }
}

const keyOf = (target: LaunchTarget): string => `${target.id}:${target.version}`;

export const TaskConversation = ({ open, scope, preferred, onClose, onBuild, onAccepted, generation }: Props): React.ReactElement | null => {
  const [targets, setTargets] = useState<LaunchTarget[]>();
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [choice, setChoice] = useState<string>();
  const [intent, setIntent] = useState<Intent>();
  const [error, setError] = useState('');
  const storageKey = `originos:board:pending:${scope ? `project:${scope}` : 'global'}`;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {mounted.current = false;};
  }, []);
  const input = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const composing = useRef(false);
  const selected = choice ?? keyOfDefault(targets, preferred);
  const target = targets?.find(item => keyOf(item) === selected);
  const draft = drafts[selected] ?? '';
  const message = draft.trim();
  const length = Array.from(message).length;
  const busy = intent?.phase === 'sending' || intent?.phase === 'checking';
  const locked = busy || intent?.phase === 'unknown';

  useEffect(() => {
    if (!intent) {setChoice(undefined); setError('');}
  }, [preferred]);
  useEffect(() => {
    if (!open || intent) {return;}
    const pending = readPending(storageKey);
    if (pending) {
      const { request, target: previous } = pending;
      const key = keyOf(previous);
      setChoice(key); setTargets([previous]); setLoadError(false);
      setDrafts(current => ({ ...current, [key]: request.message }));
      setIntent({ request, owner: generation, phase: 'unknown' });
      setError('上一次发送结果尚未确认，请先核对。');
      return;
    }
    let disposed = false;
    setTargets(undefined); setLoadError(false);
    void boardApi.targets().then(list => {
      if (!disposed) {setTargets(list);}
    }).catch(() => { if (!disposed) {setLoadError(true);} });
    return () => { disposed = true; };
  }, [open, attempt, preferred, storageKey]);
  useEffect(() => {
    if (open && target && !locked) {input.current?.focus({ preventScroll: true });}
  }, [open, target, locked]);

  async function submit(check = false): Promise<void> {
    if (submitting.current || !target || length < 1 || length > 4000 || (!check && locked)) {return;}
    const request = intent?.request ?? { definitionId: target.id, version: target.version, message, requestId: crypto.randomUUID() };
    const owner = intent?.owner ?? generation;
    if (!check) {
      try {sessionStorage.setItem(storageKey, JSON.stringify({ request, target }));} catch { /* Keep in memory. */ }
    }
    submitting.current = true;
    setIntent({ request, owner, phase: check ? 'checking' : 'sending' }); setError('');
    try {
      const ledger = check ? await boardApi.lookup(request.requestId) : await boardApi.launch(request);
      if (!mounted.current) {return;}
      if (!ledger?.runId || ledger.scope.definitionId !== request.definitionId || ledger.definitionVersion !== request.version) {
        throw new Error('无法确认运行');
      }
      forgetPending(storageKey, request.requestId);
      setIntent(undefined); setChoice(undefined);
      setDrafts(current => ({ ...current, [selected]: '' }));
      onAccepted({ definitionId: request.definitionId, runId: ledger.runId }, request.message, owner);
    } catch (reason) {
      if (!mounted.current) {return;}
      if (check && reason instanceof BoardRequestError && reason.status === 404) {
        setIntent({ request, owner, phase: 'retry' }); setError('没有查到已受理的任务，可用原请求重新发送。');
      } else if (!check && reason instanceof BoardRequestError && [400, 403, 404, 409, 422].includes(reason.status)) {
        forgetPending(storageKey, request.requestId);
        setIntent(undefined); setError(reason.message);
      } else {
        setIntent({ request, owner, phase: 'unknown' }); setError('暂时无法确认是否已发送，请先核对结果。');
      }
    } finally { submitting.current = false; }
  }

  function edit(): void {
    if (intent?.phase === 'retry') {forgetPending(storageKey, intent.request.requestId);}
    setIntent(undefined); setError('');
  }

  useEffect(() => {
    if (!open) {composing.current = false;}
  }, [open]);
  if (!open) {return null;}
  return <aside aria-label="任务会话" onKeyDown={event => { if (event.key === 'Escape' && !composing.current) {onClose();} }}
    className="flex h-full min-h-0 w-full flex-col overflow-auto border-r border-border bg-card text-sm text-foreground">
    <header className="sticky top-0 z-10 flex shrink-0 items-center justify-between border-b border-border bg-card px-4 py-2 [@media(max-height:440px)]:px-2 [@media(max-height:440px)]:py-0">
      <h2 className="font-semibold">任务会话</h2>
      <Button size="icon" variant="ghost" className="size-8" aria-label="收起任务会话" onClick={onClose}><X size={16}/></Button>
    </header>
    <div className="flex flex-1 flex-col gap-3 p-4 [@media(max-height:440px)]:gap-1.5 [@media(max-height:440px)]:p-2">
      {loadError && <><p role="alert">无法读取已发布的协作。</p><Button variant="outline" onClick={() => setAttempt(n => n + 1)}>重新加载</Button></>}
      {!targets && !loadError && <p role="status">正在读取已发布的协作…</p>}
      {targets?.length === 0 && <>
        <p>还没有已发布的协作</p>
        {onBuild ? <Button variant="outline" onClick={onBuild}>去构建协作</Button> : <p>请从首页打开「构建 Agent 协作」，发布后再回来。</p>}
        <Button variant="ghost" onClick={() => setAttempt(n => n + 1)}>重新加载</Button>
      </>}
      {targets && targets.length > 0 && <>
        <label className="space-y-1"><span className="text-xs text-muted-foreground [@media(max-height:440px)]:sr-only">已发布协作</span>
          <select className="h-10 w-full rounded-lg [@media(max-height:440px)]:h-8 border border-border bg-background px-2 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={locked} value={selected} onChange={event => { setChoice(event.target.value); edit(); }}>
            {!target && <option value={selected} disabled>原版本不可用，请重新选择</option>}
            {targets.map(item => <option key={keyOf(item)} value={keyOf(item)}>{item.name} · v{item.version}</option>)}
          </select>
        </label>
        {target && <p className="text-xs text-muted-foreground [@media(max-height:440px)]:sr-only">{target.deliveryCount} 项交付 · 发送后按协作顺序执行</p>}
        {intent && <p className="ml-6 whitespace-pre-wrap break-words rounded-xl bg-secondary p-3">{intent.request.message}</p>}
        {busy && <p role="status">{intent?.phase === 'checking' ? '正在核对…' : '正在发送…'}</p>}
        {error && <p role="alert" className="break-words text-destructive">{error}</p>}
        {intent?.phase === 'unknown' && <Button variant="outline" onClick={() => void submit(true)}>核对发送结果</Button>}
        {!locked && <div className="mt-auto space-y-2 rounded-xl border border-border bg-background p-3 focus-within:ring-2 focus-within:ring-ring [@media(max-height:440px)]:space-y-1 [@media(max-height:440px)]:p-2">
          <textarea ref={input} aria-label="本次任务要求" rows={3} value={draft} placeholder="这次需要助手们完成什么？"
            className="block w-full resize-none bg-transparent leading-6 outline-none [@media(max-height:440px)]:h-11 [@media(max-height:440px)]:leading-5" onChange={event => {
              setChoice(selected); setDrafts({ ...drafts, [selected]: event.target.value }); edit();
            }} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
                event.preventDefault(); void submit();
              }
            }} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span aria-live="polite" className="text-xs text-muted-foreground">{draft && !message ? '请输入任务要求' : `${length} / 4000`}</span>
            <Button className="brand-gradient gap-1" size="sm" disabled={!target || !length || length > 4000} onClick={() => void submit()}>
              {intent ? '重新发送' : '发送'}<ArrowUp size={16}/>
            </Button>
          </div>
        </div>}
        {error && !intent && <Button variant="ghost" onClick={() => setAttempt(n => n + 1)}>重新加载</Button>}
      </>}
    </div>
  </aside>;
}

function keyOfDefault(list: LaunchTarget[] | undefined, preferred?: string): string {
  const first = preferred ? list?.find(item => item.id === preferred) : list?.[0];
  return first ? keyOf(first) : '';
}
