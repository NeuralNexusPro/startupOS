'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';

import { validateAgentCollaboration } from '@originos/core/lib/features/agent-collaboration/editor';
import { AlertCircle, Check, ChevronDown, ChevronUp, ListChecks, PanelLeft, Pencil, Play, Plus, Redo2, Undo2, X } from 'lucide-react';
import { useStore } from 'zustand';

import { definitions } from '@/services/agent-collaboration/definitions';
import { createBuilderStore } from '@/store/agentCollaborationBuilderStore';

import { Button } from '@/components/ui/button';

import { AgentCollaborationRunPanel } from './AgentCollaborationRunPanel';
import { CollaborationFlow } from './flow';
import { FlowFileActions } from './FlowFileActions';

import type { AgentCollaborationExecutionPlan } from '@originos/core/lib/features/agent-collaboration';
import type { AgentCollaborationDefinition as Definition, CollaborationFlowData, CollaborationValidationIssue as Issue } from '@originos/core/lib/features/agent-collaboration/types';

interface Props {
  agents: Array<{ id: string; name: string; agentType: 'assistant' | 'role-agent' | 'unknown' }>;
  leaveGuard?: MutableRefObject<((proceed: () => void) => void) | null>;
  onOpenTaskBoard: (selection?: { definition: Definition; runId: string }) => void;
  onManageAgents?: () => void;
  agentsLoading?: boolean;
  agentLoadError?: boolean;
  reloadAgents?: () => void;
}

type Panel = 'list' | 'goals' | 'issues' | 'runs' | null;
const fields = { name: '协作名称', goal: '协作目标', finalDeliverable: '最终交付物' } as const;
const inputClass = 'w-full rounded-lg border border-input bg-background px-3 py-2 focus-visible:outline-ring';
const hasInlineIssue = ({ path }: Issue): boolean => /^deliveries\[\d+\]\.(execution\.(mode|maxConcurrency)|dependsOn|artifactPath|artifactDisplay)$/.test(path);

const Runs = ({ definition, onOpenTaskBoard, supportsForEach }: Pick<Props, 'onOpenTaskBoard'> & {
  definition: Definition; supportsForEach: boolean;
}): React.JSX.Element => {
  const [plan, setPlan] = useState<AgentCollaborationExecutionPlan>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void definitions.plan(definition, controller.signal).then(setPlan).catch((reason: unknown) => {
      if (!controller.signal.aborted) {setError(reason instanceof Error ? reason.message : '无法预览执行顺序');}
    });
    return () => controller.abort();
  }, [definition]);
  const board = (runId: string): void => onOpenTaskBoard({ definition, runId });
  return <>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {plan && <details className="mb-4 text-sm"><summary className="cursor-pointer font-medium">执行顺序 · {plan.levels.length} 个阶段</summary>
      <ol className="mt-2 list-inside list-decimal space-y-1 text-muted-foreground">{plan.levels.map((level, i) => <li key={i}>{level.map(step => step.title).join('、')}</li>)}</ol>
    </details>}
    <AgentCollaborationRunPanel definition={definition} onOpenTaskBoard={board}
      onLaunchBatch={supportsForEach ? (): void => onOpenTaskBoard() : undefined} />
  </>;
}

export const AgentCollaborationBuilder = ({ agents, onOpenTaskBoard, onManageAgents, leaveGuard, agentsLoading, agentLoadError, reloadAgents }: Props): React.JSX.Element => {
  const [store] = useState(createBuilderStore);
  const {
    definition, baseline, items, initialized, past, future, pending, error, serverIssues, change, select, load, write, history,
    importFlow, exportFlow,
    executionCapabilities, setExecutionCapabilities, concurrencyInputs, setExecutionMode, setConcurrencyInput, blurConcurrencyInput,
  } = useStore(store);
  const [panel, setPanel] = useState<Panel>(null);
  const [imported, setImported] = useState<Definition>();
  const [fileError, setFileError] = useState('');
  useEffect(() => { setFileError(''); }, [definition]);
  const [focusIssue, setFocusIssue] = useState<Issue | null>(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const goalEditor = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (panel) {
      const focus = document.activeElement;
      if (focus instanceof HTMLButtonElement && !sheet.current?.contains(focus)) {trigger.current = focus;}
      sheet.current?.querySelector<HTMLElement>('input, button:not([disabled])')?.focus({ preventScroll: true });
    } else {
      trigger.current?.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [panel]);
  const dialog = useRef<HTMLDialogElement>(null);
  const next = useRef<(() => void) | null>(null);
  const dirty = definition !== baseline;
  const published = definition.status === 'published';
  const busy = pending !== null;
  const toggle = (value: Panel): void => setPanel(current => current === value ? null : value);
  const waitingForAgents = agentsLoading || agentLoadError;
  const agentIds = useMemo(() => new Set(agents.filter(a => a.agentType !== 'unknown').map(a => a.id)), [agents]);
  const issues = useMemo(() => {
    if (!initialized || published || waitingForAgents) {return [];}
    const local = validateAgentCollaboration(definition, agentIds, executionCapabilities);
    return [...local, ...serverIssues.filter(issue => !local.some(item => item.path === issue.path && item.message === issue.message))];
  }, [definition, agentIds, executionCapabilities, serverIssues, initialized, published, waitingForAgents]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setListError(false);
    const firstLoad = !store.getState().initialized;
    void definitions.capabilities(controller.signal).then(capabilities => {
      if (!controller.signal.aborted) {setExecutionCapabilities(capabilities);}
    }).catch(() => {
      if (!controller.signal.aborted) {setExecutionCapabilities({ supportsForEach: false });}
    });
    void load(controller.signal).then(() => {
      const { items: saved, definition: current } = store.getState();
      if (!controller.signal.aborted && firstLoad && saved[0] === current) {setPanel('list');}
    }).catch(() => {
      if (!controller.signal.aborted) {setListError(true);}
    }).finally(() => { if (!controller.signal.aborted) {setLoading(false);} });
    return () => controller.abort();
  }, [load, attempt, store, setExecutionCapabilities]);

  const guard = useCallback((proceed: () => void) => {
    const state = store.getState();
    if (state.pending) {return;}
    if (state.definition === state.baseline) { proceed(); return; }
    next.current = proceed;
    dialog.current?.showModal();
  }, [store]);
  useLayoutEffect(() => {
    if (!leaveGuard) {return;}
    leaveGuard.current = guard;
    return () => { leaveGuard.current = null; };
  }, [guard, leaveGuard]);
  useEffect(() => {
    if (!dirty && !busy) {return;}
    const protect = (event: BeforeUnloadEvent): void => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [busy, dirty]);
  const open = (item?: Definition): void => guard(() => {
    select(item); setPanel(null); setFocusIssue(null);
  });
  const openFile = (flow: CollaborationFlowData): void => {
    if (dialog.current?.open) {return;}
    setFileError('');
    guard(() => {
      void importFlow(flow).then(saved => {
        if (!saved) {return;}
        setImported(store.getState().definition);
        setPanel(null);
        setFocusIssue(null);
      });
    });
  };
  const locate = (issue: Issue): void => {
    if (Object.hasOwn(fields, issue.path)) {
      setPanel('goals');
      requestAnimationFrame(() => goalEditor.current?.querySelector<HTMLElement>(`[name="${issue.path}"]`)?.focus());
    } else {
      setPanel(null); setFocusIssue({ ...issue });
    }
  };
  const submit = async (operation: 'save' | 'publish'): Promise<boolean> => {
    // The store also validates unblurred input, which can differ from the last valid definition.
    const blocked = operation === 'publish' && issues.length > 0;
    if (!blocked && await write(operation)) {
      if (operation === 'publish') { setPanel(null); setFocusIssue(null); }
      return true;
    }
    const problems = blocked ? issues : store.getState().serverIssues;
    const field = problems.find(hasInlineIssue);
    if (field) {
      if (dialog.current?.open) { dialog.current.close(); next.current = null; }
      locate(field);
    } else if (operation === 'publish' && problems.length) {setPanel('issues');}
    return false;
  };
  const leave = async (save: boolean): Promise<void> => {
    if (save && !await submit('save')) {return;}
    dialog.current?.close(); next.current?.(); next.current = null;
  };
  const name = definition.name || '未命名协作';
  const showStatus = dirty || Boolean(definition.updatedAt);
  const status = pending ? '正在提交…' : dirty ? '未保存' : `已保存 ${new Date(definition.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  return <section aria-label="构建 Agent 协作" className="relative flex h-full min-h-0 min-w-0 flex-col bg-card text-sm"
    onKeyDown={event => {
      if (dialog.current?.open) {return;}
      if (event.key === 'Escape') {setPanel(null);}
      if (!initialized || published || !(event.ctrlKey || event.metaKey)) {return;}
      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        // Inline node text commits on blur; submit that value, not the previous draft.
        if (event.target instanceof HTMLInputElement && event.target.closest('.react-flow__node')) event.target.blur();
        void submit('save');
      }
      if (event.key.toLowerCase() === 'z' && !(event.target as HTMLElement).closest('input,textarea,[contenteditable]')) {
        event.preventDefault(); history(event.shiftKey ? 'redo' : 'undo');
      }
    }}>
    <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-3 [container-type:inline-size]">
      <div className="flex min-w-0 flex-[1_1_21rem] items-center gap-2">
        <div className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant={panel === 'list' ? 'secondary' : 'outline'} aria-label="我的协作" aria-expanded={panel === 'list'} className="gap-1.5 px-2" onClick={() => toggle('list')}>
            <PanelLeft size={16} className="hidden sm:block" />我的协作
            <span className="rounded bg-secondary px-1.5 text-xs tabular-nums text-secondary-foreground">{loading ? '…' : listError ? '—' : items.length}</span>
          </Button>
          <Button size="sm" variant="ghost" className="w-8 gap-1 px-0 [@container_(min-width:960px)]:w-auto [@container_(min-width:960px)]:px-2" aria-label="新建协作" title="新建协作" onClick={() => open()} disabled={busy}>
            <Plus size={16}/><span className="hidden [@container_(min-width:960px)]:inline">新建协作</span>
          </Button>
          <FlowFileActions key={`${definition.id}:${definition.version}:${definition.status}`} disabled={busy || loading}
            onImport={openFile} onExport={exportFlow} onError={setFileError} />
        </div>
        {initialized && <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <button type="button" className="flex min-w-0 items-center gap-1 rounded text-base font-semibold hover:text-primary" aria-label={`${published ? '查看' : '编辑'}协作信息：${name}`} title={name} onClick={() => toggle('goals')}>
              <span className="truncate">{name}</span>{!published && <Pencil size={13} className="shrink-0 text-muted-foreground" />}
            </button>
            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">{published ? '已发布' : '草稿'} v{definition.version}</span>
          </div>
          <button type="button" aria-expanded={panel === 'goals'} onClick={() => toggle('goals')} className="block w-full truncate rounded text-left text-xs leading-5 text-muted-foreground hover:text-foreground">
            {definition.goal || '设置协作目标'} · {definition.finalDeliverable || '最终交付物'}
          </button>
        </div>}
      </div>
      {initialized && <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
        {published ? <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => { setPanel(null); void write('revise'); }}>创建新版本</Button>
          <Button size="sm" className="brand-gradient gap-1.5" onClick={() => toggle('runs')}><Play size={14} />运行与记录</Button>
        </> : <>
          {showStatus && <span role="status" className="mr-1 text-xs text-muted-foreground">{status}</span>}
          <Button size="icon" variant="ghost" className="size-8" aria-label="撤销" title="撤销" disabled={busy || !past.length} onClick={() => history('undo')}><Undo2 size={16}/></Button>
          <Button size="icon" variant="ghost" className="size-8" aria-label="重做" title="重做" disabled={busy || !future.length} onClick={() => history('redo')}><Redo2 size={16}/></Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void submit('save')}>保存草稿</Button>
          <Button size="sm" className="brand-gradient" disabled={busy || waitingForAgents} onClick={() => void submit('publish')}>检查并发布</Button>
        </>}
      </div>}
    </header>
    {fileError && <p role="alert" className="px-4 py-2 text-destructive">{fileError}</p>}
    {definition === imported && !error && !fileError && <div role="status" className="flex items-center gap-2 border-b border-border bg-muted/50 px-4 py-1 text-xs">
      <Check size={14} className="shrink-0 text-primary" />
      <span>已导入为新草稿。{!waitingForAgents && definition.deliveries.some(item => !agentIds.has(item.agentId))
        && '部分助手不可用，请单独安装 Agent 包或在节点中重新选择助手。'}</span>
      <Button size="icon" variant="ghost" aria-label="关闭导入提示" className="ml-auto size-7 shrink-0" onClick={() => setImported(undefined)}><X size={14}/></Button>
    </div>}
    {error && !issues.some(issue => hasInlineIssue(issue) && issue.message === error) && <p role="alert" className="px-4 py-2 text-destructive">{error}</p>}
    {listError && <p role="alert" className="px-4 py-2">无法读取协作列表。<button className="underline" onClick={() => setAttempt(n => n + 1)}>重试</button></p>}
    <div className="relative isolate flex min-h-0 flex-1 overflow-hidden [container-type:inline-size]">
      <div className="relative min-w-0 flex-1">
        {!initialized && loading && !waitingForAgents && <p role="status" className="flex h-full items-center justify-center text-muted-foreground">正在读取协作…</p>}
        {waitingForAgents && <div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
          {agentsLoading ? <p role="status">正在读取助手…</p> : <>
            <p role="alert">无法读取助手。</p>
            <Button size="sm" variant="outline" onClick={reloadAgents}>重试</Button>
          </>}
        </div>}
        {initialized && !waitingForAgents && <CollaborationFlow key={`${definition.id}:${definition.version}:${definition.status}`} agents={agents} deliveries={definition.deliveries}
          editorLayout={definition.editorLayout} locked={published || busy} issues={issues} focusIssue={focusIssue} onManageAgents={onManageAgents}
          executionEditor={{ executionCapabilities, concurrencyInputs, setExecutionMode, setConcurrencyInput, blurConcurrencyInput }}
          onChange={(deliveries, editorLayout, group) => change({ deliveries, editorLayout }, group, group === 'viewport')} />}
      </div>
      {panel && <div className={`absolute inset-0 z-30 flex bg-foreground/5 ${panel === 'list' ? '[@container_(min-width:960px)]:static [@container_(min-width:960px)]:order-first' : ''}`} onClick={event => { if (event.target === event.currentTarget) {setPanel(null);} }}>
        <aside ref={sheet} aria-label={{ list: '我的协作', goals: '协作信息', issues: '发布检查', runs: '运行与记录' }[panel]}
          className={`flex max-w-full flex-col overflow-hidden bg-card shadow-xl ${panel === 'runs' ? 'ml-auto w-[32rem] border-l' : panel === 'goals' ? 'w-[28rem] self-start rounded-br-xl border-b border-r' : panel === 'issues' ? 'mt-auto max-h-full w-full border-t' : 'w-64 border-r [@container_(min-width:960px)]:w-56 [@container_(min-width:960px)]:shadow-none'} max-h-full border-border`}>
          <div className="flex items-center justify-between px-4 py-2">
            <h2 className="font-semibold">{{ list: '我的协作', goals: '协作信息', issues: '发布检查', runs: '运行与记录' }[panel]}</h2>
            <Button size="icon" variant="ghost" aria-label="关闭" className="size-8" onClick={() => setPanel(null)}><X size={16}/></Button>
          </div>
          <div className="min-h-0 overflow-y-auto px-4 pb-4">
            {panel === 'list' && <>
              {loading ? <p role="status">读取中…</p> : !items.length && !listError && <p className="text-muted-foreground">暂无已保存的协作</p>}
              {items.map(item => <button key={item.id} disabled={busy} type="button" aria-current={item.id === definition.id} className="mb-1 block w-full rounded-lg border border-transparent p-2 text-left hover:bg-secondary aria-[current=true]:border-primary/20 aria-[current=true]:bg-primary/5" onClick={() => item.id === definition.id ? setPanel(null) : open(item)}>
                <span title={item.name} className="block break-words font-medium">{item.name || '未命名协作'}</span>
                <span className="text-xs text-muted-foreground">v{item.version} · {item.status === 'published' ? '已发布' : '草稿'} · {item.deliveries.length} 项任务</span>
              </button>)}
            </>}
            {panel === 'goals' && <div className="space-y-3" ref={goalEditor}>
              {(Object.keys(fields) as Array<keyof typeof fields>).map(field => <label className="block space-y-1" key={field}>
                <span className="text-xs text-muted-foreground">{fields[field]}</span>
                <input name={field} className={inputClass} value={definition[field]} readOnly={published || busy} onChange={event => change({ [field]: event.target.value }, field)}/>
              </label>)}
              <Button size="sm" onClick={() => setPanel(null)}>返回画布</Button>
            </div>}
            {panel === 'issues' && waitingForAgents && <p className="text-muted-foreground">读取助手后可继续检查。</p>}
            {panel === 'issues' && issues.map(({ path, message }, index) => {
              const task = /^deliveries\[(\d+)\]/.exec(path)?.[1];
              return <button type="button" key={`${path}:${index}`} className="block w-full rounded-lg p-2 text-left hover:bg-secondary" onClick={() => locate({ path, message })}>
                {task && <span className="mr-2 font-medium">{definition.deliveries[Number(task)]?.title || `任务 ${Number(task) + 1}`} ·</span>}{message}
              </button>;
            })}
            {panel === 'runs' && published && <Runs definition={definition} onOpenTaskBoard={onOpenTaskBoard}
              supportsForEach={executionCapabilities.supportsForEach} />}
          </div>
        </aside>
      </div>}
    </div>
    {initialized && <footer className="flex min-h-9 items-center gap-3 border-t border-border px-4 text-xs text-muted-foreground">
      <ListChecks size={15}/>{definition.deliveries.length} 项任务 · {definition.deliveries.reduce((count, item) => count + item.dependsOn.length, 0)} 条交接
      {published && <span className="ml-auto">只读</span>}
      {!published && waitingForAgents && <span className="ml-auto">待检查</span>}
      {!published && !waitingForAgents && !issues.length && <span className="ml-auto flex items-center gap-1"><Check size={14}/>可发布</span>}
      {issues.length > 0 &&
        <button type="button" onClick={() => toggle('issues')} className="ml-auto flex items-center gap-1 hover:text-foreground" aria-expanded={panel === 'issues'}>
          <AlertCircle size={14}/>{issues.length} 项待完善{panel === 'issues' ? <ChevronDown size={14}/> : <ChevronUp size={14}/>}
        </button>}
    </footer>}
    <dialog ref={dialog} className="m-auto w-[24rem] max-w-[95vw] rounded-2xl border border-border bg-card p-5 text-foreground shadow-xl backdrop:bg-foreground/20" aria-labelledby="discard-title"
      onCancel={event => { if (busy) {event.preventDefault();} else {next.current = null;} }}>
      <h2 id="discard-title" className="text-base font-semibold">保存未提交的修改？</h2>
      <p className="mt-2 text-muted-foreground">直接离开将丢失本次修改。</p>
      {error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button size="sm" disabled={busy} variant="ghost" onClick={() => { next.current = null; dialog.current?.close(); }}>继续编辑</Button>
        <Button size="sm" disabled={busy} variant="outline" onClick={() => void leave(false)}>放弃修改</Button>
        <Button size="sm" disabled={busy} onClick={() => void leave(true)}>保存后离开</Button>
      </div>
    </dialog>
  </section>;
}
