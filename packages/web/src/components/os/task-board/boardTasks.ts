import { expiredTask, type BoardProjection, type BoardRun, type BoardTask } from '@/services/agent-collaboration/board';

import { runKey } from './useBoardRuns';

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

export function lane(task: BoardTask): Lane {
  switch (task.status) {
    case 'pending': case 'assigned': case 'planned': return 'todo';
    case 'verifying': return 'active';
    case 'running': return expiredTask(task) ? 'attention' : 'active';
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
