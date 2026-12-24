import { useLayoutEffect, useRef, useState } from 'react';

import { workerSessionSelection, type BoardTask } from '@/services/agent-collaboration/board';

import { WorkerSessionView } from '@/components/os/agent-dialog/WorkerSessionView';
import { Button } from '@/components/ui/button';

import type { SessionView } from './useTaskDrawer';

function unavailableReason(task?: BoardTask): string {
  if (task?.executionSession?.status === 'starting') {return '正在建立会话';}
  if (task && !task.executionSession && ['planned', 'pending', 'assigned'].includes(task.status)) {return '尚未开始';}
  return '本次执行记录不可用';
}

interface EntryProps {
  task?: BoardTask;
  viewing: boolean;
  onView: (view: SessionView) => void;
}

export const WorkerSessionEntry = ({ task, viewing, onView }: EntryProps): React.ReactElement => {
  const [chosen, setChosen] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const wasViewing = useRef(false);
  const session = task?.executionSession;
  const current = session?.attemptId;
  const previous = [...new Set(session?.previousAttemptIds)].filter(id =>
    task && id !== current && workerSessionSelection(task, id));
  const attempts = current ? [...previous, current] : [];
  const attemptId = chosen && attempts.includes(chosen) ? chosen : current;
  const selection = task && workerSessionSelection(task, attemptId);
  const attemptLabel = (id: string): string => `第 ${attempts.indexOf(id) + 1} 次执行`;

  useLayoutEffect(() => {
    if (wasViewing.current && !viewing) {
      (trigger.current?.disabled ? section.current : trigger.current)?.focus({ preventScroll: true });
    }
    wasViewing.current = viewing;
  }, [viewing]);

  return <section ref={section} tabIndex={-1} aria-label="执行会话" className="space-y-2 rounded-lg focus-visible:ring-2 focus-visible:ring-ring">
    <div className="flex flex-wrap items-center gap-2">
      <Button ref={trigger} type="button" variant="outline" size="sm" disabled={!selection}
        onClick={() => {
          if (!task || !selection) {return;}
          setChosen(selection.attemptId);
          onView({ selection, title: `${task.title} · ${attemptLabel(selection.attemptId)}` });
        }}>
        查看执行会话
      </Button>
      {attempts.length > 1 && <label className="flex min-w-0 items-center gap-1.5 text-xs">
        历史尝试
        <select aria-label="历史尝试" className="h-9 min-w-0 rounded-md border border-input bg-background px-2 focus-visible:ring-2 focus-visible:ring-ring"
          value={attemptId} onChange={event => setChosen(event.target.value)}>
          {attempts.map(id => <option key={id} value={id}>{attemptLabel(id)}{id === current ? '（当前）' : ''}</option>)}
        </select>
      </label>}
    </div>
    <p role="status" className="text-xs text-muted-foreground">{selection ? '只读' : unavailableReason(task)}</p>
  </section>;
};

export const WorkerSessionPanel = ({ view, onBack }: { view: SessionView; onBack: () => void }): React.ReactElement => {
  const dialog = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {dialog.current?.focus();}, []);
  return <div ref={dialog} role="dialog" tabIndex={-1} aria-label={`执行会话 · ${view.title}`}
    className="h-full min-h-0 w-full min-w-0 overflow-hidden focus:outline-none"
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) {return;}
      event.preventDefault();
      event.stopPropagation();
      onBack();
    }}>
    <WorkerSessionView key={JSON.stringify(view.selection)} selection={view.selection} title={view.title} onBack={onBack} />
  </div>;
};
