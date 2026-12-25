import { useCallback, useEffect, useRef, useState } from 'react';

import {
  BoardRequestError, workerSessionSelection,
  type BoardItem, type BoardProjection, type BoardRun, type BoardTask, type ItemHistory, type WorkerSessionSelection,
} from '@/services/agent-collaboration/board';

import { lostRunAccess, problem, readRun } from './useBoardRuns';

import type { Card } from './boardTasks';
import type { BatchSelection } from '@/services/batch-progress';

export interface SessionView {
  selection: WorkerSessionSelection;
  title: string;
  item?: { name: string; status: ItemHistory['attempts'][number]['status']; reason?: string };
  taskTitle?: string;
  failure?: string;
}

interface BatchView {
  batch: BatchSelection;
  title: string;
}

export interface BatchDetail {
  definitionId: string;
  runId: string;
  definitionVersion: number;
  workItemId: string;
  agentId: string;
  revision: number;
  items: readonly BoardItem[];
  running: boolean;
}

function upstreamBatches(run?: BoardRun, task?: BoardTask, live?: BoardTask): BatchView[] {
  if (!run || !task?.assignedTo || task.source !== 'standalone' || live?.source !== 'standalone'
    || live.assignedTo !== task.assignedTo || task.runId !== run.runId || task.standalone?.definitionId !== run.definitionId) {return [];}
  const { definitionId, runId } = run;
  const agentId = task.assignedTo;
  return run.tasks.filter(parent => parent.source === 'standalone' && parent.runId === runId
    && parent.standalone?.definitionId === definitionId && parent.standalone.items?.length
    && task.dependsOn?.includes(parent.id) && live.dependsOn?.includes(parent.id))
    .map(parent => ({
      title: parent.title,
      batch: { agentId, query: { definitionId, runId, workItemId: parent.id, observerWorkItemId: task.id } },
    }));
}

// A retry can move the open attempt into history. Keep its original session pin,
// but never follow a replacement binding or fall back to the new current attempt.
function stillBound(task: BoardTask | undefined, opened: WorkerSessionSelection, batch?: BatchDetail): boolean {
  if (opened.itemId && batch) { return batchSessionBound(batch, opened); }
  const next = task && workerSessionSelection(task, opened.attemptId);
  return Boolean(next && next.definitionId === opened.definitionId && next.runId === opened.runId
    && next.workItemId === opened.workItemId && next.itemId === opened.itemId
    && next.agentId === opened.agentId && next.agentType === opened.agentType
    && (!next.expectedSessionId || next.expectedSessionId === opened.expectedSessionId));
}

function batchSessionBound(batch: BatchDetail, opened: WorkerSessionSelection): boolean {
  const row = batch.items.find(item => item.itemId === opened.itemId);
  return batch.definitionId === opened.definitionId && batch.runId === opened.runId
    && batch.workItemId === opened.workItemId && batch.agentId === opened.agentId && !!row
    && (row.attemptId === opened.attemptId || !!row.previousAttemptIds?.includes(opened.attemptId));
}

function batchFor(run?: BoardRun, task?: BoardTask): BatchDetail | undefined {
  const parent = task?.standalone;
  if (!run || task?.source !== 'standalone' || !task.assignedTo || !parent?.items?.length
    || !parent.requestId || parent.requestId !== run.requestId || parent.runRevision !== run.revision) { return; }
  return {
    definitionId: run.definitionId, runId: run.runId, definitionVersion: run.definitionVersion, revision: run.revision,
    workItemId: task.id, agentId: task.assignedTo, items: parent.items,
    running: run.status === 'running' && task.status === 'running',
  };
}

interface TaskDrawer {
  selection?: Card;
  task?: BoardTask;
  error: string;
  origin: React.RefObject<HTMLButtonElement>;
  initialItemId?: string;
  open: (card: Card, itemId?: string) => void;
  close: () => void;
  closeIfCurrent: () => void;
  sessionTask?: BoardTask;
  batchDetail?: BatchDetail;
  reviewChanged: boolean;
  viewer?: SessionView;
  showSession: (view: SessionView) => void;
  batches: BatchView[];
  batchView?: BatchView;
  showBatch: (view: BatchView) => void;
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

// Preserve the review snapshot across polls. Read-only viewers follow the live binding.
export function useTaskDrawer(detail: BoardRun | undefined, projection: BoardProjection | undefined, accessLost: boolean): TaskDrawer {
  const [selection, setSelection] = useState<Card>();
  const [initialItemId, setInitialItemId] = useState<string>();
  const [task, setTask] = useState<BoardTask>();
  const [latest, setLatest] = useState<BoardRun>();
  const [opened, setOpened] = useState<SessionView | BatchView>();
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
  function open(card: Card, itemId?: string): void {
    setInitialItemId(itemId);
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
      setLatest(run); setError('');
    }).catch((reason: unknown) => {
      if (disposed || owner.current !== request) {return;}
      if (lostRunAccess(reason)) {setLatest(undefined);}
      setError(problem(reason));
    });
    return (): void => {disposed = true;};
  }, [selection, detail, projection, accessLost]);

  const run = detail ?? latest;
  const live = selection && run ? delivery(run, selection) : undefined;
  const sessionTask = accessLost ? undefined : sessionFor(task, live);
  const batchDetail = batchFor(run, sessionTask);
  const reviewChanged = Boolean(task?.status === 'waiting_hitl' && task.standalone && live?.standalone
    && (task.standalone.evidenceHash !== live.standalone.evidenceHash
      || task.standalone.workItemRevision !== live.standalone.workItemRevision));
  const bound = opened && 'selection' in opened && stillBound(sessionTask, opened.selection, batchDetail) ? opened : undefined;
  const current = bound?.item && batchDetail?.items.find(row =>
    row.itemId === bound.selection.itemId && row.attemptId === bound.selection.attemptId);
  const viewer = bound && {
    ...bound, taskTitle: sessionTask?.title,
    item: bound.item && current?.status && current.status !== 'pending' && current.status !== bound.item.status
      ? { name: bound.item.name, status: current.status } : bound.item,
    failure: !bound.item && sessionTask?.executionSession?.attemptId === bound.selection.attemptId
      ? sessionTask.failure?.reason : undefined,
  };
  const batches = accessLost ? [] : upstreamBatches(run, task, live);
  const batchView = opened && 'batch' in opened && batches.some(({ batch }) =>
    batch.agentId === opened.batch.agentId && batch.query.workItemId === opened.batch.query.workItemId
    && batch.query.observerWorkItemId === opened.batch.query.observerWorkItemId
    && batch.query.runId === opened.batch.query.runId && batch.query.definitionId === opened.batch.query.definitionId)
    ? opened : undefined;
  useEffect(() => {
    if (opened && !bound && !batchView) {setOpened(undefined);}
  }, [opened, bound, batchView]);
  const snapshot = owner.current;
  function closeIfCurrent(): void {
    if (snapshot === owner.current) {close();}
  }
  return { selection, initialItemId, task, error, origin, open, close, closeIfCurrent, sessionTask, viewer, showSession: setOpened,
    batches, batchDetail, batchView, showBatch: setOpened, reviewChanged, back };
}
