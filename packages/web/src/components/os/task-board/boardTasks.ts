import { expiredTask, type BoardProjection, type BoardRun, type BoardTask } from '@/services/agent-collaboration/board';

import { runKey } from './useBoardRuns';

import type { StandaloneBatchProgressCounts } from '@originos/core/modules/collaboration-runtime/facade';

export interface Card {
  task: BoardTask;
  source: string;
  run?: Omit<BoardRun, 'tasks'>;
  key: string;
}

export interface MainTask {
  key: string;
  title: string;
  source: string;
  createdAt: string;
  run?: Card['run'];
  status?: NonNullable<BoardTask['parentTask']>['status'];
  children: Card[];
}

export type Lane = 'todo' | 'active' | 'review' | 'done' | 'attention';

// A projected row without an attempt has no status in older snapshots.
export function batchCounts(task: BoardTask): StandaloneBatchProgressCounts | undefined {
  const rows = task.standalone?.items;
  if (!rows?.length) { return; }
  const counts = { total: rows.length, submitted: 0, pending: 0, running: 0, needs_input: 0, failed: 0, unknown: 0, canceled: 0 };
  for (const row of rows) { counts[row.status ?? 'pending']++; }
  return counts;
}

// Presentation only. Never turn a stopped batch into a failed delivery or an executable retry.
export function batchStatus(task: BoardTask, unconfirmed?: number): { label: string; attention: boolean } | undefined {
  const counts = batchCounts(task);
  if (!counts || task.status !== 'running') { return; }
  const { failed, needs_input: missing, pending, running, unknown, canceled } = counts;
  const issues = failed + missing;
  if (unconfirmed !== undefined) {
    return { label: unconfirmed ? '取消中 · 待核对' : '已取消', attention: true };
  }
  if (unknown) { return { label: canceled ? '取消中 · 待核对' : '待核对', attention: true }; }
  if (canceled) { return { label: running ? '取消中' : '已取消', attention: true }; }
  if (running + pending > 0) {
    const label = running ? '执行中' : '排队中';
    return { label: issues ? `${label} · ${issues} 项待处理` : label, attention: false };
  }
  if (issues) {
    const summary = [failed && `${failed} 项失败`, missing && `${missing} 项待补料`].filter(Boolean).join('，');
    return { label: `等待处理 · ${summary}`, attention: true };
  }
  return { label: '已交付，等待验收', attention: false };
}

export function canRetryTask(task: BoardTask): boolean {
  if (task.standalone?.items) { return false; }
  if (task.standalone?.canRetry !== undefined) { return task.standalone.canRetry; }
  return task.status === 'needs_review' || (task.source === 'standalone'
    && (task.status === 'revision' || task.status === 'failed' || expiredTask(task)));
}

export function lane(task: BoardTask, unconfirmed?: number): Lane {
  switch (task.status) {
    case 'pending': case 'assigned': case 'planned': return 'todo';
    case 'verifying': return 'active';
    case 'running': return batchStatus(task, unconfirmed)?.attention || expiredTask(task) ? 'attention' : 'active';
    case 'waiting_hitl': case 'reported': return 'review';
    case 'completed': return 'done';
    default: return 'attention';
  }
}

export function mainLane(parent: MainTask): Lane {
  if (parent.status === 'failed' || parent.status === 'paused' || parent.status === 'canceled') {return 'attention';}
  const states = new Set(parent.children.map(child => lane(child.task)));
  if (states.has('attention')) {return 'attention';}
  if (states.has('review')) {return 'review';}
  if (states.has('active')) {return 'active';}
  if (!states.has('done')) {return 'todo';}
  // A project scheduler can still be planning the next step after all known children finish.
  return states.has('todo') || parent.status === 'running' ? 'active' : 'done';
}

export function deliveryCards(tasks: BoardTask[], source: string, run?: Card['run']): Card[] {
  return tasks.map(task => ({
    task, source, run,
    key: JSON.stringify([run ? runKey(run) : task.projectId, task.runId, task.sessionId, task.id]),
  }));
}

export function boardTasks(projects: BoardProjection['projects'], runs: BoardRun[]): (MainTask | Card)[] {
  const result: (MainTask | Card)[] = runs.map(run => ({
    key: runKey(run), title: run.taskTitle || run.message || run.goal || run.name,
    createdAt: run.createdAt, source: run.name, run,
    children: deliveryCards(run.tasks, run.name, run),
  }));
  for (const project of projects) {
    const parents = new Map<string, MainTask>();
    for (const card of deliveryCards(project.tasks, project.projectName, project.standaloneRun)) {
      const { parentTask, source, sessionId } = card.task;
      if (!parentTask?.id) {result.push(card); continue;}
      const key = JSON.stringify([project.projectId, source, source === 'supervisor' ? sessionId : null, parentTask.id]);
      let parent = parents.get(key);
      if (!parent) {
        parent = { ...parentTask, key, source: project.projectName, children: [] };
        parents.set(key, parent);
        result.push(parent);
      }
      parent.children.push(card);
    }
  }
  return result;
}
