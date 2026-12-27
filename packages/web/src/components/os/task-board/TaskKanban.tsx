import { AlertCircle, Bot, CheckCircle2, Circle, Clock3, Database, FileText, FolderKanban, GitBranch, ClipboardCheck, ChevronRight } from 'lucide-react';

import { expiredTask, type BoardRun, type BoardTask } from '@/services/agent-collaboration/board';

import { batchCounts, batchStatus, canRetryTask, lane, mainLane, type Card, type Lane, type MainTask } from './boardTasks';

const columns = [
  { id: 'todo', title: '待执行', icon: Circle, color: 'text-muted-foreground' },
  { id: 'active', title: '进行中', icon: Clock3, color: 'text-sky-700 dark:text-sky-400' },
  { id: 'review', title: '待验收', icon: ClipboardCheck, color: 'text-primary' },
  { id: 'done', title: '已完成', icon: CheckCircle2, color: 'text-emerald-700 dark:text-emerald-400' },
  { id: 'attention', title: '需处理', icon: AlertCircle, color: 'text-destructive' },
] as const;

export function taskStatus(task: BoardTask, unconfirmed?: number): string {
  switch (task.status) {
    case 'planned': return '等待上游';
    case 'assigned': return '已分配';
    case 'pending': return '等待执行';
    case 'running':
      if (expiredTask(task) && !canRetryTask(task)) { return '执行状态待确认'; }
      return batchStatus(task, unconfirmed)?.label ?? (expiredTask(task) ? '执行超时' : '执行中');
    case 'verifying': return '待自动验证';
    case 'reported': return '待 Supervisor 验收';
    case 'waiting_hitl':
      if (task.standalone?.items) { return '已生成，待验收'; }
      return task.acceptance ? `等待${task.acceptance.approverName}确认` : '待人工确认';
    case 'revision':
      if (task.standalone?.failureReason) {return '执行失败';}
      return task.standalone?.approval?.decision === 'reject' ? '已驳回' : '退回修改';
    case 'blocked': return '受阻';
    case 'needs_review': return '需要复查';
    case 'failed': return '执行失败';
    case 'completed': return '已完成';
    default: return task.status;
  }
}

const formatter = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export function formatTime(value?: string): string {
  return value && Number.isFinite(Date.parse(value)) ? formatter.format(new Date(value)) : '时间未知';
}

export function runLabel(run: BoardRun): string {
  let status = '进行中';
  if (run.tasks.some(task => lane(task) === 'review')) {status = '待验收';}
  if (run.tasks.some(task => lane(task) === 'attention')) {status = '需处理';}
  if (run.status === 'completed') {status = '已完成';}
  return [formatTime(run.createdAt), run.taskTitle, status].filter(Boolean).join(' · ');
}

interface Props {
  unconfirmed?: number;
  items: (MainTask | Card)[];
  onOpen: (parent: MainTask) => void;
  query: string;
  selected?: string;
  selectedRef: React.RefObject<HTMLButtonElement>;
  onSelect: (card: Card) => void;
}

function cardAction(task: BoardTask): string | undefined {
  if (expiredTask(task)) {return canRetryTask(task) ? '查看并重试' : '查看详情';}
  if (task.status === 'waiting_hitl') {return task.standalone ? '查看证据' : '去确认';}
  if (task.status === 'needs_review' || task.status === 'revision' || task.status === 'failed') {return '查看详情';}
  if (task.standalone?.evidenceHash) {return '查看交付';}
  return undefined;
}

const countLabels = {
  total: '总数', submitted: '已交付', pending: '排队', running: '执行中',
  needs_input: '待补料', failed: '失败', unknown: '待核对', canceled: '取消',
} as const;

export const BatchCounts = ({ task, withStatus }: { task: BoardTask; withStatus?: boolean }): React.ReactElement | null => {
  const counts = batchCounts(task);
  if (!counts) { return null; }
  return <>
    {withStatus && <span>{taskStatus(task)}</span>}
    <span className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs tabular-nums text-muted-foreground" aria-label="逐项进度">
      {(Object.keys(countLabels) as (keyof typeof countLabels)[]).map(key =>
        <span key={key} className={counts[key] && ['failed', 'unknown', 'needs_input'].includes(key) ? 'font-medium text-yellow-600' : undefined}>
          {countLabels[key]} {counts[key]}
        </span>)}
    </span>
  </>;
};

const DeliveryCard = ({ card, selected, selectedRef, onSelect, unconfirmed }: Pick<Props, 'unconfirmed' | 'onSelect' | 'selected' | 'selectedRef'> & { card: Card }): React.ReactElement => {
  const { task, source, run, key } = card;
  const Source = run && !task.projectId ? GitBranch : FolderKanban;
  const issue = task.standalone?.failureReason ?? task.failure?.reason;
  const action = cardAction(task);
  const agent = task.agentName ?? task.assignedTo ?? '待分配 Agent';
  return <button type="button" ref={selected === key ? selectedRef : undefined} aria-expanded={selected === key} onClick={() => onSelect(card)}
    className="group block w-full space-y-2.5 rounded-xl border border-border bg-card p-3 text-left text-card-foreground shadow-sm transition-colors hover:border-primary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-primary">
    <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground" title={source}>
      <Source className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{source}</span>
    </span>
    <span className="line-clamp-3 break-words text-sm font-semibold leading-5">{task.title}</span>
    {issue && <span className="line-clamp-2 break-words text-xs text-destructive">{issue}</span>}
    <span className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="rounded-md bg-secondary px-1.5 py-0.5 text-secondary-foreground">{taskStatus(task, unconfirmed)}</span>
      {action && <span className="ml-auto font-medium text-primary group-hover:underline">{action}</span>}
      {Boolean(task.artifacts?.length) && <span className="inline-flex items-center gap-1"><FileText className="size-3" />{task.artifacts.length} 个产物</span>}
      {Boolean(task.dataChanges?.length) && <span className="inline-flex items-center gap-1"><Database className="size-3" />{task.dataChanges.length} 条数据</span>}
    </span>
    <BatchCounts task={task} />
    <span className="flex items-center gap-1.5 border-t border-border/70 pt-2 text-[11px] text-muted-foreground">
      <Bot aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={agent}>{agent}</span>
      <span className="shrink-0 tabular-nums">{formatTime(task.completedAt ?? task.createdAt)}</span>
    </span>
  </button>;
};

const MainTaskCard = ({ parent, onOpen, onSelect, selected, selectedRef }: Omit<Props, 'items' | 'query'> & { parent: MainTask }): React.ReactElement => {
  const { children, run } = parent;
  const completed = children.filter(({ task }) => task.status === 'completed').length;
  const state = mainLane(parent);
  const current = children.find(({ task }) => lane(task) === state) ?? children.find(({ task }) => task.status !== 'completed');
  const Source = run ? GitBranch : FolderKanban;
  const action = current && cardAction(current.task);
  // If the shortcut has moved to the next delivery, return to its original parent.
  const returnToParent = selected && (state === 'done' || current?.key !== selected) && children.some(child => child.key === selected);
  return <article className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-sm transition-colors hover:border-primary/60">
    <button type="button" ref={returnToParent ? selectedRef : undefined} onClick={() => onOpen(parent)}
      className="group block w-full space-y-2.5 rounded-xl p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Source className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate" title={parent.source}>{parent.source}</span>
        <span className="ml-auto shrink-0 tabular-nums">{formatTime(parent.createdAt)}</span>
      </span>
      <span className="line-clamp-3 break-words text-sm font-semibold leading-5">{parent.title}</span>
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="shrink-0 tabular-nums">子任务 {completed}/{children.length}</span>
        <progress className="h-1 min-w-0 flex-1 overflow-hidden rounded-full accent-primary" value={completed} max={children.length || 1} aria-hidden="true" />
        <ChevronRight className="size-3.5 shrink-0 group-hover:text-foreground" aria-hidden />
      </span>
    </button>
    {current && state !== 'done' && <button type="button" aria-expanded={selected === current.key}
      aria-label={`查看子任务：${current.task.title} · ${parent.title} · ${formatTime(parent.createdAt)}`}
      ref={selected === current.key ? selectedRef : undefined} onClick={() => onSelect(current)}
      className="flex w-full items-center gap-2 border-t border-border bg-muted/30 px-3 py-2 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <span className="min-w-0 flex-1">
        <span className="block truncate">{current.task.title}</span>
        <BatchCounts task={current.task} withStatus />
        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{current.task.agentName || current.task.assignedTo || '待分配'}</span>
      </span>
      {action && <span className="shrink-0 text-primary">{action}</span>}
    </button>}
  </article>;
};

function matches({ task, source, run }: Card, search: string): boolean {
  return [source, run?.runId, run?.message, task.title, task.description, task.agentName, task.assignedTo,
    task.sessionGoal, task.standalone?.artifactName, taskStatus(task), JSON.stringify(task.input), JSON.stringify(task.output)]
    .some(value => value?.toLowerCase().includes(search));
}

export const TaskKanban = ({ items, query, onOpen, onSelect, selected, selectedRef, unconfirmed }: Props): React.ReactElement => {
  const search = query.trim().toLowerCase();
  const groups: Record<Lane, (MainTask | Card)[]> = { todo: [], active: [], review: [], done: [], attention: [] };
  for (const item of items) {
    if ('children' in item) {
      if (!search || item.title.toLowerCase().includes(search) || item.children.some(child => matches(child, search))) {
        groups[mainLane(item)].push(item);
      }
    } else if (!search || matches(item, search)) {groups[lane(item.task, unconfirmed)].push(item);}
  }
  return <section aria-label="交付看板" tabIndex={0}
    className="flex min-h-0 flex-1 snap-x snap-proximity gap-3 overflow-x-auto overscroll-x-contain scroll-px-3 p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(max-height:440px)]:p-1.5">
    {columns.map(({ id, title, icon: Icon, color }) => {
      const tasks = groups[id];
      if (id === 'attention' && !tasks.length) {return null;}
      return <section key={id} aria-label={`${title}任务`}
        className="flex min-w-[min(82%,11.5rem)] flex-1 snap-start flex-col rounded-xl bg-muted/60 p-2">
        <header className="flex shrink-0 items-center gap-2 px-1 pb-2 pt-1">
          <Icon className={`size-4 ${color}`} aria-hidden />
          <h2 className="text-sm font-semibold">{title}</h2>
          <span className="rounded-md bg-card px-1.5 text-xs font-medium tabular-nums text-muted-foreground">{tasks.length}</span>
        </header>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-0.5">
          {tasks.map(card => 'children' in card ? <MainTaskCard key={card.key} parent={card} onOpen={onOpen} onSelect={onSelect} selected={selected} selectedRef={selectedRef} />
            : <DeliveryCard unconfirmed={unconfirmed} key={card.key} card={card} selected={selected} selectedRef={selectedRef} onSelect={onSelect} />)}
          {!tasks.length && <p className="rounded-lg border border-dashed border-border px-2 py-5 text-center text-xs text-muted-foreground">{query.trim() ? '无匹配任务' : '暂无任务'}</p>}
        </div>
      </section>;
    })}
  </section>;
};
