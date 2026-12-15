import { useEffect, useRef, useState } from 'react';

import type { BoardTask } from '@/services/agent-collaboration/board';

import type { Card } from './boardTasks';
import { problem, readRun } from './useBoardRuns';

// Treat the detail as a snapshot. A poll must not silently upgrade a revision being reviewed.
export function useTaskDrawer(detailLoaded: boolean) {
  const [selection, setSelection] = useState<Card>();
  const [task, setTask] = useState<BoardTask>();
  const [error, setError] = useState('');
  const owner = useRef(0);
  const origin = useRef<HTMLButtonElement>();
  useEffect(() => () => {++owner.current;}, []);
  function close(): void {
    ++owner.current;
    setSelection(undefined); setTask(undefined); setError('');
    origin.current?.focus({ preventScroll: true });
  }
  function open(card: Card, trigger = origin.current): void {
    const request = ++owner.current;
    origin.current = trigger;
    setSelection(card); setError('');
    if (!card.run || detailLoaded) {setTask(card.task); return;}
    setTask(undefined);
    const { definitionId, runId } = card.run;
    void readRun(card.run).then(run => {
      if (owner.current !== request) {return;}
      const item = run.tasks.find(candidate => candidate.id === card.task.id && candidate.runId === runId
        && candidate.standalone?.definitionId === definitionId);
      if (!item) {throw new Error('找不到对应的交付任务，请刷新看板。');}
      setTask(item);
    }).catch((reason: unknown) => { if (owner.current === request) {setError(problem(reason));} });
  }
  const snapshot = owner.current;
  function closeIfCurrent(): void {
    if (snapshot === owner.current) {close();}
  }
  return { selection, task, error, open, close, closeIfCurrent };
}
