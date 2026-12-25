import { expiredTask, type BoardRun } from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';

import { batchStatus } from './boardTasks';

interface Props {
  run: BoardRun;
  advancing: boolean;
  unconfirmed?: number;
  error?: string;
  onAdvance: () => void;
}

function runStatus(run: BoardRun, active: boolean, unconfirmed?: number): string {
  if (run.status === 'completed') { return '已完成'; }
  if (unconfirmed !== undefined) { return unconfirmed ? '取消中' : '已取消'; }
  if (run.tasks.some(task => batchStatus(task)?.attention
    || ['failed', 'revision', 'blocked'].includes(task.status) || expiredTask(task))) { return '需处理'; }
  if (run.tasks.some(task => task.status === 'waiting_hitl')) { return '待验收'; }
  return active ? '执行中' : '已受理';
}

export const RunReceipt = ({ run, advancing, error, onAdvance, unconfirmed }: Props): React.ReactElement => {
  const active = run.tasks.some(task => task.status === 'running' && !expiredTask(task));
  const ready = !active && run.tasks.some(task => task.status === 'pending');
  const done = run.tasks.filter(task => task.status === 'completed').length;
  const status = runStatus(run, advancing || active, unconfirmed);
  return <section aria-label="运行记录" className="max-h-[32%] shrink-0 overflow-auto border-b border-border bg-card px-4 py-2 text-sm [@media(max-height:440px)]:max-h-12">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h2 className="min-w-0 truncate font-medium">{run.name}</h2>
      <span role="status" className="text-xs text-muted-foreground">{status} · 子任务 {done}/{run.tasks.length}</span>
      {run.requestId && unconfirmed === undefined && ready && !advancing && <Button size="sm" variant="outline" onClick={onAdvance}>继续执行</Button>}
    </div>
    {(run.message || run.goal) && <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{run.message || run.goal}</p>}
    {error && <p role="alert" className="break-words text-destructive">{error}</p>}
  </section>;
};
