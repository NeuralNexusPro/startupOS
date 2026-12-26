import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import {
  boardApi, type BatchParent, type BoardItem, type ItemCommand, type ItemHistory,
} from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';

import { BatchItemHistory, itemLabels } from './BatchItemHistory';
import { BatchItemQuestion } from './BatchItemQuestion';

import type { BatchDetail, SessionView } from './useTaskDrawer';

interface Props {
  batch: BatchDetail;
  parentState?: ParentState;
  initialItemId?: string;
  viewing: boolean;
  onView: (session: SessionView) => void;
  onRefresh: () => void;
}

const rejection = {
  400: '请检查单项操作和补充资料，请勿填写文件路径。',
  403: '当前执行环境无权操作这个批次，请核对所选批次及运行权限。',
  409: '任务状态已变化，请核对最新记录。',
  503: '批量协作宿主暂不可用，请稍后刷新。',
};
interface Feedback {
  pending?: boolean;
  error?: string;
  message?: string;
  queuedRevision?: number;
  reconciled?: string;
  check: number;
}

function commandFeedback(
  reply: Awaited<ReturnType<typeof boardApi.submitItem>>, command: ItemCommand,
): Omit<Feedback, 'check'> {
  switch (reply.status) {
    case 'queued': return { message: '已加入队列', queuedRevision: reply.itemRevision };
    case 'accepted': return command.action === 'reconcile' ? { reconciled: command.attemptId } : { message: '已提交整批取消请求' };
    case 'rejected':
      if (reply.code === 403 && command.action === 'supplementItem') {
        return { error: '无权操作该项，请核对批次权限及补充资料的授权。' };
      }
      return { error: rejection[reply.code] };
    case 'uncertain': return { error: '操作结果未确认，请先刷新核对。系统不会自动重发。' };
  }
}

function useBatchCommands(onRefresh: () => void, version: number): {
  feedback: Record<string, Feedback>; submit: (command: ItemCommand) => Promise<void>;
} {
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({});
  const sending = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => { mounted.current = false; };
  }, []);
  async function submit(command: ItemCommand): Promise<void> {
    const key = command.action === 'cancel' ? 'batch' : command.itemId;
    if (sending.current.has(key) || sending.current.has('batch')) { return; }
    sending.current.add(key);
    setFeedback(previous => ({ ...previous, [key]: { pending: true, check: previous[key]?.check ?? 0 } }));
    const reply = await boardApi.submitItem(command, version);
    sending.current.delete(key);
    if (!mounted.current) { return; }
    const result = commandFeedback(reply, command);
    // Keep the draft for a correctable rejection. Otherwise fence the form until a new read completes.
    const recheck = reply.status !== 'rejected' || reply.code === 409;
    setFeedback(previous => ({ ...previous, [key]: { ...result, check: (previous[key]?.check ?? 0) + Number(recheck) } }));
    if (recheck) { onRefresh(); }
  }
  return { feedback, submit };
}

type ParentState = { parent?: BatchParent; check: number; key: string };

// Read the stop count once for the scoped board and its open row. A stop request alone does not prove exit.
export function useBatchParent(batch?: BatchDetail): { state?: ParentState; reload: () => void } {
  const { definitionId, runId, workItemId, definitionVersion, agentId, revision } = batch ?? {};
  const key = JSON.stringify([definitionId, runId, workItemId, definitionVersion, agentId]);
  const [check, setCheck] = useState(0);
  const [state, setState] = useState<ParentState>();
  useEffect(() => {
    if (!definitionId || !runId || !workItemId || !definitionVersion || !agentId || revision === undefined) { return; }
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); setState({ check, key }); }, 15000);
    void boardApi.batchParent({ definitionId, runId, workItemId }, definitionVersion, agentId, controller.signal)
      .catch(() => undefined).then(parent => {
        clearTimeout(timer);
        if (!controller.signal.aborted) { setState({ parent: parent && parent.revision >= revision ? parent : undefined, check, key }); }
      });
    return (): void => { clearTimeout(timer); controller.abort(); };
  }, [definitionId, runId, workItemId, definitionVersion, agentId, revision, check, key]);
  return { state: state?.key === key && state.check === check ? state : undefined, reload: () => setCheck(n => n + 1) };
}

const issue = (row: BoardItem): boolean => row.status === 'failed' || row.status === 'needs_input' || row.status === 'unknown';
const pageSize = 6;

export const BatchItems = (props: Props): React.ReactElement => {
  const { definitionId, definitionVersion, runId, workItemId, agentId } = props.batch;
  return <BatchRows key={JSON.stringify([definitionId, definitionVersion, runId, workItemId, agentId])} {...props} />;
};

const BatchRows = ({ batch, parentState, initialItemId, viewing, onView, onRefresh }: Props): React.ReactElement => {
  const { items, revision, definitionId, runId, definitionVersion } = batch;
  const [chosen, setChosen] = useState(() => initialItemId ?? (items.find(issue) ?? items[0])?.itemId);
  const [filter, setFilter] = useState('all');
  const [refresh, setRefresh] = useState(0);
  const { feedback, submit } = useBatchCommands(onRefresh, definitionVersion);
  const pendingAnswers = useRef(new Set<string>());
  const cancel = feedback['batch'];
  const parent = parentState?.parent;
  const unconfirmed = parent?.unconfirmedItems;
  const result = feedback[chosen ?? ''];
  const detailId = useId();
  const selected = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const focusAfter = useRef<string>();
  const wasViewing = useRef(false);
  useEffect(() => {
    if (initialItemId) {
      selected.current?.focus({ preventScroll: true });
      selected.current?.scrollIntoView?.({ block: 'center' });
    }
  }, [initialItemId]);
  useLayoutEffect(() => {
    if (wasViewing.current && !viewing) { selected.current?.focus({ preventScroll: true }); }
    wasViewing.current = viewing;
    if (focusAfter.current && focusAfter.current === chosen && !result?.pending && !viewing) {
      selected.current?.focus();
      focusAfter.current = undefined;
    }
    if (focusAfter.current !== chosen || viewing) { focusAfter.current = undefined; }
  }, [chosen, result, viewing]);

  const filtered = filter === 'all' ? items : items.filter(row => row.itemId === chosen || issue(row));
  const page = Math.max(0, Math.floor(filtered.findIndex(row => row.itemId === chosen) / pageSize));
  const start = page * pageSize;
  const ready = !!parent && parent.revision >= revision && !cancel?.pending;
  const blocked = viewing || !!cancel?.pending;
  const reload = (): void => { setRefresh(n => n + 1); onRefresh(); };
  return <section ref={section} tabIndex={-1} aria-label="批次子项" className="space-y-3 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">批次共 {items.length} 项 · {items.filter(issue).length} 项待处理</h3>
      <div className="flex items-center gap-2">
        <select aria-label="筛选批次子项" value={filter} className="h-8 rounded-md border border-input bg-background px-2"
          onChange={event => {
            const value = event.target.value;
            setFilter(value);
            setChosen(value === 'all' ? items[0]?.itemId : items.find(issue)?.itemId);
          }}>
          <option value="all">全部</option>
          <option value="issues">待处理</option>
        </select>
        <Button size="sm" variant="outline" onClick={reload}>刷新状态</Button>
      </div>
    </div>
    <BatchStatus state={parentState} />
    <ul className="divide-y rounded-lg border">
      {filtered.slice(start, start + pageSize).map(row => {
        const active = row.itemId === chosen;
        const progress = feedback[row.itemId];
        const label = `第 ${row.ordinal} 项 · ${row.displayName}`;
        const queued = (progress?.queuedRevision ?? 0) > row.revision;
        return <li key={row.itemId}>
          <button type="button" aria-expanded={active} aria-controls={active ? detailId : undefined} ref={active ? selected : undefined}
            className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2.5 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-blue-50 aria-expanded:text-blue-900"
            onClick={() => setChosen(row.itemId)}>
            <span className="min-w-0 truncate" title={label}>{label}</span>
            <span className={`shrink-0 ${issue(row) && !queued ? 'font-medium text-amber-800' : 'text-muted-foreground'}`}>
              {progress?.pending ? '提交中…' : rowLabel(queued ? 'pending' : row.status, unconfirmed)}
            </span>
          </button>
          {active && <div id={detailId} className="space-y-2 px-3 py-3">
            {result?.error && <p role="alert" className="text-destructive">{result.error}</p>}
            {result?.message && <p role="status" className="text-green-700">{result.message}</p>}
            <ItemDetail batch={batch} row={row} parent={parent} check={refresh + (result?.check ?? 0) + (cancel?.check ?? 0)}
              reconciled={result?.reconciled}
              disabled={blocked || !!result?.pending || queued} pendingAnswers={pendingAnswers.current}
              onView={onView} onSubmit={command => { focusAfter.current = row.itemId; void submit(command); }} />
          </div>}
        </li>;
      })}
    </ul>
    {!filtered.length && <p role="status">暂无待处理项</p>}
    {filtered.length > pageSize && <div className="flex items-center justify-between gap-2">
      <Button variant="ghost" size="sm" disabled={!page} onClick={() => setChosen(filtered[start - pageSize]?.itemId)}>上一页</Button>
      <span>{page + 1} / {Math.ceil(filtered.length / pageSize)}</span>
      <Button variant="ghost" size="sm" disabled={start + pageSize >= filtered.length}
        onClick={() => setChosen(filtered[start + pageSize]?.itemId)}>下一页</Button>
    </div>}
    {cancel?.error && <p role="alert" className="text-destructive">{cancel.error}</p>}
    {cancel?.message && unconfirmed === undefined && <p role="status">{cancel.message}</p>}
    {batch.running && unconfirmed === undefined && <BatchCancel batch={batch} disabled={!ready} pending={!!cancel?.pending}
      onConfirm={expectedRunRevision => {
        section.current?.focus({ preventScroll: true });
        void submit({ action: 'cancel', definitionId, runId, expectedRunRevision, operationId: crypto.randomUUID() });
      }} />}
  </section>;
};

const BatchStatus = ({ state }: { state?: ParentState }): React.ReactElement | null => {
  if (!state) { return null; }
  if (!state.parent) { return <p role="alert" className="text-destructive">无法核对批次，请刷新状态。</p>; }
  const { unconfirmedItems } = state.parent;
  if (unconfirmedItems === undefined) { return null; }
  return <p role="status" className="text-muted-foreground">
    {unconfirmedItems > 0 ? `取消中，仍有 ${unconfirmedItems} 项尚未确认退出` : '整批已取消，已完成的产物会保留。'}
  </p>;
};

function rowLabel(status: BoardItem['status'], unconfirmed?: number): string {
  if (unconfirmed !== undefined && (!status || status === 'pending')) { return '已停止派发'; }
  return itemLabels[status ?? 'pending'];
}

const BatchCancel = ({ batch, disabled, pending, onConfirm }: {
  batch: BatchDetail; disabled: boolean; pending: boolean; onConfirm: (revision: number) => void;
}): React.ReactElement => {
  const [confirm, setConfirm] = useState<number>();
  if (confirm === undefined) {
    return <Button variant="outline" size="sm" disabled={disabled} onClick={() => setConfirm(batch.revision)}>
      {pending ? '正在取消…' : '取消整批'}
    </Button>;
  }
  return <div role="group" aria-label="确认取消整批" className="space-y-2 rounded-lg bg-muted p-3">
    <p>将停止本次运行中所有批次的派发，并请求停止执行中的任务。当前节点共 {batch.items.length} 项，已完成的产物会保留。</p>
    <div className="flex flex-wrap gap-2">
      <Button autoFocus size="sm" variant="outline" onClick={() => setConfirm(undefined)}>继续执行</Button>
      <Button size="sm" variant="destructive" disabled={disabled}
        onClick={() => { setConfirm(undefined); onConfirm(confirm); }}>确认取消整批</Button>
    </div>
  </div>;
};

interface DetailProps {
  batch: BatchDetail;
  row: BoardItem;
  parent?: BatchParent;
  disabled: boolean;
  pendingAnswers: Set<string>;
  check: number;
  reconciled?: string;
  onView: Props['onView'];
  onSubmit: (command: ItemCommand) => void;
}

function sameVersion(history: ItemHistory, row: BoardItem): boolean {
  return history.itemRevision === row.revision && history.attemptId === row.attemptId
    && history.itemStatus === (row.status ?? 'pending') && history.resumeAction === row.resumeAction;
}

function liveAttempt({ batch, row, parent, disabled }: DetailProps, history: ItemHistory, selected?: string): string | undefined {
  if (disabled || !batch.running || !parent || parent.revision > batch.revision || parent.unconfirmedItems !== undefined
    || history.executorMismatch || history.stopped || row.status !== 'running' || (selected && selected !== row.attemptId)) { return; }
  const current = history.attempts.at(-1);
  return current?.confirmed && current.attemptId === row.attemptId ? row.attemptId : undefined;
}

const ItemDetail = (props: DetailProps): React.ReactElement => {
  const { batch, row, parent, disabled, pendingAnswers, check, onView, onSubmit } = props;
  const { definitionId, runId, workItemId } = batch;
  const { itemId, revision, ordinal } = row;
  const [selected, setSelected] = useState<string>();
  const [read, setRead] = useState<{ history?: ItemHistory; check: number; revision: number }>();
  // Confirming the current attempt advances the run but keeps the claimed item revision.
  const confirmationRevision = row.status === 'running' ? batch.revision : undefined;
  useEffect(() => {
    let active = true;
    void boardApi.itemHistory({ definitionId, runId, workItemId, itemId }).then(reply => {
      if (!active) { return; }
      const history = reply.status === 'available' && reply.ordinal === ordinal && reply.itemRevision >= revision ? reply : undefined;
      setRead({ history, revision, check });
    });
    return (): void => { active = false; };
  }, [definitionId, runId, workItemId, itemId, ordinal, revision, check, row.resumeAction, row.status, row.attemptId, confirmationRevision]);
  if (!read || read.check !== check || read.revision !== revision) { return <p role="status">正在读取本项记录…</p>; }
  if (!read.history) { return <p role="alert" className="text-destructive">本项记录暂不可用，请刷新状态后核对。</p>; }
  const history = read.history;
  const matches = sameVersion(history, row);
  const attemptId = matches && liveAttempt(props, history, selected);
  const checking = !parent || parent.revision < batch.revision;
  return <>
    {!matches && <p role="status">任务状态已变化，请刷新状态。</p>}
    {matches && history.itemStatus === 'unknown' && props.reconciled === history.attemptId
      && <p role="status" className="text-amber-800">已核对，仍缺少执行结束或交付记录。为避免重复执行，本项暂不能重试。</p>}
    {attemptId && <BatchItemQuestion key={JSON.stringify([attemptId, revision])}
      locator={{ definitionId, runId, workItemId, itemId, attemptId }}
      ordinal={ordinal} name={row.displayName} pending={pendingAnswers} checking={checking} />}
    <BatchItemHistory key={history.itemRevision} row={row} history={history} batch={batch} parent={parent}
      selected={selected} onSelect={setSelected} disabled={disabled || checking || !matches} onView={onView}
      onSubmit={command => { setSelected(undefined); onSubmit(command); }} />
  </>;
};
