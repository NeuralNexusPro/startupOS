import { expiredTask, type BoardRun } from '@/services/agent-collaboration/board';

import { Button } from '@/components/ui/button';

interface Props {
  run: BoardRun;
  advancing: boolean;
  error?: string;
  onAdvance: () => void;
}

export const RunReceipt = ({ run, advancing, error, onAdvance }: Props): React.ReactElement => {
  const active = run.tasks.some(task => task.status === 'running' && !expiredTask(task));
  const ready = !active && run.tasks.some(task => task.status === 'pending');
  const done = run.tasks.filter(task => task.status === 'completed').length;
  const reviewing = run.tasks.some(task => task.status === 'waiting_hitl');
  const attention = run.tasks.some(task => ['failed', 'revision', 'blocked'].includes(task.status) || expiredTask(task));
  let status = advancing || active ? '执行中' : '已受理';
  if (reviewing) {status = '待验收';}
  if (attention) {status = '需处理';}
  if (run.status === 'completed') {status = '已完成';}
  return <section aria-label="运行记录" className="max-h-[32%] shrink-0 overflow-auto border-b border-border bg-card px-4 py-2 text-sm [@media(max-height:440px)]:max-h-12">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <h2 className="min-w-0 truncate font-medium">{run.name}</h2>
      <span role="status" className="text-xs text-muted-foreground">{status} · 子任务 {done}/{run.tasks.length}</span>
      {run.requestId && ready && !advancing && <Button size="sm" variant="outline" onClick={onAdvance}>继续执行</Button>}
    </div>
    {(run.message || run.goal) && <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">{run.message || run.goal}</p>}
    {error && <p role="alert" className="break-words text-destructive">{error}</p>}
  </section>;
};
