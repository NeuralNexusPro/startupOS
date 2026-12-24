import { useCallback, useEffect, useRef, useState } from 'react';

import { BoardRequestError, workerSessionSelection, type BoardProjection, type BoardRun, type BoardTask, type WorkerSessionSelection } from '@/services/agent-collaboration/board';

import { lostRunAccess, problem, readRun } from './useBoardRuns';

import type { Card } from './boardTasks';

export interface SessionView {
  selection: WorkerSessionSelection;
  title: string;
}

// A retry can move the open attempt into history. Keep its original session pin,
// but never follow a replacement binding or fall back to the new current attempt.
function stillBound(task: BoardTask | undefined, opened: WorkerSessionSelection): boolean {
  const next = task && workerSessionSelection(task, opened.attemptId);
  return Boolean(next && next.definitionId === opened.definitionId && next.runId === opened.runId
    && next.workItemId === opened.workItemId && next.itemId === opened.itemId
    && next.agentId === opened.agentId && next.agentType === opened.agentType
    && (!next.expectedSessionId || next.expectedSessionId === opened.expectedSessionId));
}

interface TaskDrawer {
  selection?: Card;
  task?: BoardTask;
  error: string;
  origin: React.RefObject<HTMLButtonElement>;
  open: (card: Card) => void;
  close: () => void;
  closeIfCurrent: () => void;
  sessionTask?: BoardTask;
  viewer?: SessionView;
  showSession: (view: SessionView) => void;
  back: () => void;
}

function delivery(run: BoardRun, card: Card): BoardTask | undefined {
  if (card.run?.definitionId !== run.definitionId || card.run.runId !== run.runId
    || card.task.runId !== run.runId || card.task.standalone?.definitionId !== run.definitionId) {return;}
  return run.tasks.find(item => item.id === card.task.id && item.runId === run.runId
    && item.standalone?.definitionId === run.definitionId);
}

function sessionFor(snapshot?: BoardTask, live?: BoardTask): BoardTask | undefined {
  if (!snapshot || !live || snapshot.assignedTo !== live.assignedTo) {return;}
  const before = snapshot.executionSession;
  const now = live.executionSession;
  if (before && now && (before.itemId !== now.itemId || before.agentId !== now.agentId || before.agentType !== now.agentType
    || (before.attemptId === now.attemptId && before.sessionId && now.sessionId && before.sessionId !== now.sessionId))) {return;}
  return live;
}

// Preserve the review snapshot across polls. Only the read-only session entry follows the live binding.
export function useTaskDrawer(detail: BoardRun | undefined, projection: BoardProjection | undefined, accessLost: boolean): TaskDrawer {
  const [selection, setSelection] = useState<Card>();
  const [task, setTask] = useState<BoardTask>();
  const [latest, setLatest] = useState<BoardTask>();
  const [opened, setOpened] = useState<SessionView>();
  const [error, setError] = useState('');
  const owner = useRef(0);
  const origin = useRef<HTMLButtonElement>(null);
  const back = useCallback(() => setOpened(undefined), []);
  useEffect(() => (): void => {++owner.current;}, []);
  function close(): void {
    ++owner.current;
    setSelection(undefined); setTask(undefined); setLatest(undefined); setOpened(undefined); setError('');
    origin.current?.focus();
  }
  function open(card: Card): void {
    ++owner.current;
    setSelection({ ...card }); setError(''); setOpened(undefined); setLatest(undefined);
    setTask(!card.run || detail ? card.task : undefined);
  }

  // The main card shortcut has only a list projection. Recheck this one delivery
  // on board refresh, without replacing its original evidence or approval revision.
  useEffect(() => {
    if (!selection?.run || detail) {return;}
    if (accessLost) {
      setLatest(undefined); setError('本次执行记录不可用，请刷新看板。');
      return;
    }
    const request = owner.current;
    let disposed = false;
    void readRun(selection.run).then(run => {
      if (disposed || owner.current !== request) {return;}
      const item = delivery(run, selection);
      if (!item) {throw new BoardRequestError('找不到对应的交付任务，请刷新看板。', 404);}
      setTask(snapshot => snapshot ?? item);
      setLatest(item); setError('');
    }).catch((reason: unknown) => {
      if (disposed || owner.current !== request) {return;}
      if (lostRunAccess(reason)) {setLatest(undefined);}
      setError(problem(reason));
    });
    return (): void => {disposed = true;};
  }, [selection, detail, projection, accessLost]);

  const live = selection && detail ? delivery(detail, selection) : latest;
  const sessionTask = accessLost ? undefined : sessionFor(task, live);
  const viewer = opened && stillBound(sessionTask, opened.selection) ? opened : undefined;
  useEffect(() => {
    if (opened && !viewer) {setOpened(undefined);}
  }, [opened, viewer]);
  const snapshot = owner.current;
  function closeIfCurrent(): void {
    if (snapshot === owner.current) {close();}
  }
  return { selection, task, error, origin, open, close, closeIfCurrent, sessionTask, viewer, showSession: setOpened, back };
}
