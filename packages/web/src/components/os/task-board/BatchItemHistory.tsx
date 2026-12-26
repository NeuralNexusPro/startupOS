import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { DeliverableFiles } from '@/components/workbench/DeliverableFiles';

import type { BatchDetail, SessionView } from './useTaskDrawer';
import type { BatchParent, BoardItem, ItemCommand, ItemHistory } from '@/services/agent-collaboration/board';

export const itemLabels = {
  pending: '排队中', running: '执行中', failed: '已失败', needs_input: '待补料',
  unknown: '待核对', submitted: '已提交', canceled: '已取消', not_dispatched: '未派发',
};

interface Props {
  batch: BatchDetail;
  row: BoardItem;
  history: ItemHistory;
  parent?: BatchParent;
  disabled: boolean;
  selected?: string;
  onSelect: (id: string) => void;
  onView: (session: SessionView) => void;
  onSubmit: (command: ItemCommand) => void;
}

const resumedLabels = { retryItem: ' · 已重试', supplementItem: ' · 已补料' };

export const BatchItemHistory = (props: Props): React.ReactElement => {
  const { batch, row, history, parent, onView, selected, onSelect } = props;
  const { definitionId, runId, workItemId, itemId, ordinal, attempts, attemptId } = history;
  const entry = selected ? attempts.find(item => item.attemptId === selected) : attempts.at(-1);
  if (selected && !entry) { return <p role="alert">选中的历史记录已不可用。</p>; }
  if (!entry) { return <p className="text-muted-foreground">尚无执行记录</p>; }
  const current = entry.attemptId === attemptId;
  const label = `第 ${ordinal} 项`;
  const scope = { definitionId, runId, workItemId, itemId };
  const canView = entry.confirmed && parent && (entry.attemptId === row.attemptId || row.previousAttemptIds?.includes(entry.attemptId));
  return <div className="space-y-3 leading-5">
    <label className="flex flex-wrap items-center gap-2 text-muted-foreground">
      历史尝试
      <select aria-label={`${label}历史尝试`} className="h-8 max-w-full rounded-md border border-input bg-background px-2 text-foreground"
        value={entry.attemptId} onChange={event => onSelect(event.target.value)}>
        {attempts.map((item, index) => <option key={item.attemptId} value={item.attemptId}>
          第 {index + 1} 次执行 · {itemLabels[item.status]}{item.attemptId === attemptId ? '（当前）' : ''}
        </option>)}
      </select>
    </label>
    {entry.reason && <p className="break-words font-medium">{entry.reason}</p>}
    {!current && <p className="text-muted-foreground">历史尝试只读{entry.resumedBy && resumedLabels[entry.resumedBy]}</p>}
    {entry.evidenceHash && <details>
      <summary className="cursor-pointer text-muted-foreground">证据摘要</summary>
      <code className="break-all">{entry.evidenceHash}</code>
    </details>}
    <Button variant="outline" size="sm" aria-label={`查看${label}第 ${attempts.indexOf(entry) + 1} 次执行会话（只读）`}
      disabled={!canView}
      onClick={() => {
        if (!canView || !parent) { return; }
        onView({
          title: `${label} · ${row.displayName} · 第 ${attempts.indexOf(entry) + 1} 次执行`,
          item: { name: row.displayName, status: entry.status, reason: entry.reason },
          selection: { ...scope, attemptId: entry.attemptId, agentId: batch.agentId, agentType: parent.agentType },
        });
      }}>查看执行会话（只读）</Button>
    {current && <CurrentFiles {...props} />}
    {current && <ItemActions {...props} />}
  </div>;
};

const CurrentFiles = ({ history, row, batch, parent }: Props): React.ReactElement | null => {
  const { definitionId, runId, workItemId, itemId, attemptId } = history;
  if (!history.attempts.at(-1)?.confirmed || history.itemStatus !== 'submitted' || row.status !== 'submitted'
    || row.attemptId !== attemptId || row.revision !== history.itemRevision || !row.artifactRefs.length
    || history.stopped || parent?.unconfirmedItems !== undefined) { return null; }
  return <DeliverableFiles query={{ definitionId, runId, workItemId, itemId }} revision={row.revision}
    display={batch.display ?? 'default'} state={batch.reviewing ? 'pending_hitl' : 'candidate'} />;
};

const ItemActions = ({ history, parent, batch, disabled, onSubmit }: Props): React.ReactElement | null => {
  const [note, setNote] = useState('');
  const [reference, setReference] = useState('');
  const { definitionId, runId, workItemId, itemId, ordinal, attemptId, resumeAction, itemStatus } = history;
  if (history.executorMismatch) {
    return <p role="status" className="text-amber-800">
      本批次使用了不同的执行工具，当前只能查看记录。请在原执行环境中核对、重试或补料。
    </p>;
  }
  if (!attemptId) { return null; }
  const stopped = history.stopped || parent?.unconfirmedItems !== undefined;
  const label = `第 ${ordinal} 项`;
  const target = (): Omit<Extract<ItemCommand, { action: 'retryItem' }>, 'action'> => ({
    definitionId, runId, workItemId, itemId, attemptId, expectedItemRevision: history.itemRevision, operationId: crypto.randomUUID(),
  });
  if (itemStatus === 'unknown' || (stopped && itemStatus === 'running')) {
    return <div className="space-y-2">
      {!history.attempts.at(-1)?.reason && <p>尚未确认上一次执行是否结束</p>}
      <Button size="sm" variant="outline" disabled={disabled} aria-label={`核对${label}执行状态`}
        onClick={() => onSubmit({ ...target(), action: 'reconcile' })}>核对执行状态</Button>
    </div>;
  }
  if (stopped || !batch.running || !resumeAction) { return null; }
  if (resumeAction === 'retryItem') {
    return <div className="space-y-2">
      <p>仅重新执行当前项，保留其他项的结果。</p>
      <Button size="sm" disabled={disabled} aria-label={`重试${label}`}
        onClick={() => onSubmit({ ...target(), action: resumeAction })}>重试本项</Button>
    </div>;
  }
  return <div className="space-y-2">
    <label className="block">补充说明
      <textarea className="mt-1 block min-h-16 w-full resize-y rounded-md border border-input bg-background p-2"
        aria-label={`${label}补充说明`} value={note} disabled={disabled} maxLength={4000}
        onChange={event => setNote(event.target.value)} />
    </label>
    <label className="block">授权文件引用
      <input className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2"
        aria-label={`${label}授权文件引用`} value={reference} disabled={disabled} maxLength={256}
        onChange={event => setReference(event.target.value)} />
    </label>
    <p className="text-muted-foreground">至少填写一项。请使用已授权的引用编号，不要填写本地路径。原图会保留。</p>
    <Button size="sm" aria-label={`提交${label}补料`} disabled={disabled || (!note.trim() && !reference.trim())}
      onClick={() => onSubmit({
        ...target(), action: resumeAction,
        ...(note.trim() ? { note: note.trim() } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}),
      })}>提交补料</Button>
  </div>;
};
