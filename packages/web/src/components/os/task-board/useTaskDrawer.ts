import { useCallback, useEffect, useRef, useState } from 'react';

import {
  BoardRequestError, workerSessionSelection,
  type BoardItem, type BoardProjection, type BoardRun, type BoardTask, type ItemHistory, type WorkerSessionSelection,
} from '@/services/agent-collaboration/board';

import { lostRunAccess, problem, readRun } from './useBoardRuns';

import type { Card } from './boardTasks';

export interface SessionView {
  selection: WorkerSessionSelection;
  title: string;
  item?: { name: string; status: ItemHistory['attempts'][number]['status']; reason?: string };
  taskTitle?: string;
  failure?: string;
}

export interface BatchDetail {
  definitionId: string;
  runId: string;
  definitionVersion: number;
  workItemId: string;
  agentId: string;
  agentType: WorkerSessionSelection['agentType'];
  unconfirmedItems?: number;
  revision: number;
  items: readonly BoardItem[];
  running: boolean;
  reviewing: boolean;
  display: NonNullable<BoardTask['standalone']>['artifactDisplay'];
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
    && batch.workItemId === opened.workItemId && batch.agentId === opened.agentId && batch.agentType === opened.agentType && !!row
    && (row.attemptId === opened.attemptId || !!row.previousAttemptIds?.includes(opened.attemptId));
}

const validCount = (value: number, minimum = 0): boolean => Number.isSafeInteger(value) && value >= minimum;

function batchFor(run?: BoardRun, task?: BoardTask): BatchDetail | undefined {
  const parent = task?.standalone;
  if (!run || task?.source !== 'standalone' || !task.assignedTo || !parent?.items?.length
    || (parent.agentType !== 'assistant' && parent.agentType !== 'role-agent')
    || !validCount(run.definitionVersion, 1) || !validCount(run.revision)
    || (run.unconfirmedItems !== undefined && !validCount(run.unconfirmedItems))
    || !parent.requestId || parent.requestId !== run.requestId || parent.runRevision !== run.revision) { return; }
  return {
    definitionId: run.definitionId, runId: run.runId, definitionVersion: run.definitionVersion, revision: run.revision,
    workItemId: task.id, agentId: task.assignedTo, agentType: parent.agentType, items: parent.items,
    unconfirmedItems: run.unconfirmedItems,
    reviewing: task.status === 'waiting_hitl', display: parent.artifactDisplay,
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
  back: () => void;
}

function delivery(run: BoardRun, card: Card): BoardTask | undefined {
  if (card.run?.definitionId !== run.definitionId || card.run.runId !== run.runId
    || card.run.definitionVersion !== run.definitionVersion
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

const requiresSnapshot = (task?: BoardTask): boolean =>
  !!task && ['waiting_hitl', 'failed', 'revision', 'needs_review'].includes(task.status);

// Preserve the review snapshot across polls. Read-only viewers follow the live binding.
export function useTaskDrawer(detail: BoardRun | undefined, projection: BoardProjection | undefined, accessLost: boolean): TaskDrawer {
  const [selection, setSelection] = useState<Card>();
  const [initialItemId, setInitialItemId] = useState<string>();
  const [task, setTask] = useState<BoardTask>();
  const [latest, setLatest] = useState<BoardRun>();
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
      setLatest(previous => previous && previous.revision > run.revision ? previous : run);
      setError('');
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
  // Both acceptance and retry commands must stay pinned to the version the user opened.
  const pinned = requiresSnapshot(task);
  const displayed = pinned ? task : sessionTask ?? task;
  useEffect(() => {
    if (!pinned && requiresSnapshot(sessionTask)) { setTask(sessionTask); }
  }, [sessionTask, pinned]);
  const reviewChanged = Boolean(displayed?.status === 'waiting_hitl' && displayed.standalone
    && (sessionTask?.status !== 'waiting_hitl' || displayed.standalone.evidenceHash !== sessionTask.standalone?.evidenceHash
      || displayed.standalone.workItemRevision !== sessionTask.standalone?.workItemRevision));
  const batchDetail = reviewChanged ? undefined : batchFor(run, sessionTask);
  const bound = opened && stillBound(sessionTask, opened.selection, batchDetail) ? opened : undefined;
  const current = bound?.item && batchDetail?.items.find(row =>
    row.itemId === bound.selection.itemId && row.attemptId === bound.selection.attemptId);
  const viewer = bound && {
    ...bound, taskTitle: sessionTask?.title,
    item: bound.item && current?.status && current.status !== 'pending' && current.status !== bound.item.status
      ? { name: bound.item.name, status: current.status } : bound.item,
    failure: !bound.item && sessionTask?.executionSession?.attemptId === bound.selection.attemptId
      ? sessionTask.failure?.reason : undefined,
  };
  useEffect(() => {
    if (opened && !bound) {setOpened(undefined);}
  }, [opened, bound]);
  const snapshot = owner.current;
  function closeIfCurrent(): void {
    if (snapshot === owner.current) {close();}
  }
  return { selection, initialItemId, task: displayed, error, origin, open, close, closeIfCurrent, sessionTask, viewer, showSession: setOpened,
    batchDetail, reviewChanged, back };
}
