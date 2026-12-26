import { useCallback, useEffect, useRef, useState } from 'react';

import { boardApi, BoardRequestError, takeBatchReceipt, type BoardRun, type BoardTask, type RunRef } from '@/services/agent-collaboration/board';

export const runKey = ({ definitionId, runId }: RunRef): string => JSON.stringify([definitionId, runId]);
export const problem = (reason: unknown): string => reason instanceof Error ? reason.message : '读取失败，请重试';

export function lostRunAccess(reason: unknown): boolean {
  return reason instanceof BoardRequestError && [401, 403, 404, 410].includes(reason.status);
}

export async function readRun(ref: RunRef): Promise<BoardRun> {
  const page = await boardApi.projection({ definitionId: ref.definitionId, runId: ref.runId });
  const converted = page.projects.find(project => project.standaloneRun && runKey(project.standaloneRun) === runKey(ref));
  const run = converted?.standaloneRun ? { ...converted.standaloneRun, tasks: converted.tasks }
    : page.standaloneRuns?.find(item => runKey(item) === runKey(ref));
  if (!run) {throw new BoardRequestError('暂时无法找到这次运行，请重新加载。', 404);}
  return run;
}

export function useBoardRuns(initialRun: RunRef | undefined, reload: () => Promise<void>) {
  const [selected, setSelected] = useState(initialRun);
  const [detail, setDetail] = useState<BoardRun>();
  const [error, setError] = useState('');
  const [accessLost, setAccessLost] = useState(false);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [active, setActive] = useState<string[]>([]);
  const [acceptedBatch, setAcceptedBatch] = useState<string>();
  const executing = useRef(new Set<string>());
  const current = useRef(initialRun);
  const request = useRef(0);
  const lastRead = useRef<{ revision: number; at: number }>();
  const refresh = useCallback(async () => {
    const ref = current.current;
    if (!ref) {return;}
    const id = ++request.current;
    try {
      const run = await readRun(ref);
      if (id !== request.current) {return;}
      if (lastRead.current && run.revision < lastRead.current.revision) { return; }
      lastRead.current = { revision: run.revision, at: Date.now() };
      setDetail(run); setError(''); setAccessLost(false);
    } catch (reason) {
      if (id === request.current) {
        setError(problem(reason));
        if (lostRunAccess(reason)) {setAccessLost(true);}
      }
    }
  }, []);
  function select(ref?: RunRef): void {
    ++request.current;
    current.current = ref;
    lastRead.current = undefined;
    setAcceptedBatch(undefined); setSelected(ref); setDetail(undefined); setError(''); setAccessLost(false);
    if (ref) {void refresh();}
  }
  useEffect(() => {
    void refresh();
    return () => { ++request.current; };
  }, [refresh]);
  // The first read may precede the dispatcher's claim. Poll projections only.
  const polling = detail?.tasks.some(task => task.status === 'running') || Boolean(selected && active.includes(runKey(selected)))
    || (detail?.status === 'prepared' && acceptedBatch === runKey(detail));
  useEffect(() => {
    if (!polling) {return;}
    const interval = window.setInterval(() => { if (!document.hidden) {void refresh();} }, 3000);
    return () => window.clearInterval(interval);
  }, [polling, refresh]);
  async function advance(ref: RunRef, afterDelivery = false): Promise<void> {
    // The launch/lookup callback supplies a bare ref. Manual continue supplies
    // the full run. A batch is already registered and lookup must stay read-only.
    const key = runKey(ref);
    if (!afterDelivery && !('tasks' in ref) && takeBatchReceipt(ref)) {
      if (current.current && runKey(current.current) === key) {setAcceptedBatch(key);}
      return;
    }
    if (executing.current.has(key)) {return;}
    executing.current.add(key);
    setActive([...executing.current]);
    setActionErrors(errors => ({ ...errors, [key]: '' }));
    try { await boardApi.advance(ref); }
    catch (reason) { setActionErrors(errors => ({ ...errors, [key]: `${problem(reason)}。请核对运行进度。` })); }
    finally {
      executing.current.delete(key);
      setActive([...executing.current]);
      if (current.current && runKey(current.current) === key) {void refresh();}
      void reload();
    }
  }
  async function deliver(task: BoardTask, decision?: 'approve' | 'reject' | 'revise', note?: string): Promise<void> {
    if (!task.standalone || !task.runId) {return;}
    const ref = { definitionId: task.standalone.definitionId, runId: task.runId };
    try {
      const ledger = await boardApi.deliver(task, decision, note);
      // Only an accepted delivery with successors needs another scheduling pass.
      // The host checks all dependencies and never replays completed work.
      if (!decision && (!ledger.workItems.some(item => item.id === task.id && item.status === 'completed')
        || !ledger.workItems.some(item => item.dependsOn.includes(task.id)))) {return;}
      const boardLaunch = task.standalone.requestId || (detail && runKey(detail) === runKey(ref) && detail.requestId);
      if (boardLaunch && (!decision || decision === 'approve')) {void advance(ref, true);}
    } finally {
      if (current.current && runKey(current.current) === runKey(ref)) {void refresh();}
      void reload();
    }
  }
  const last = lastRead.current;
  const message = error && !accessLost && polling && last && detail?.tasks.some(task => task.standalone?.items)
    ? `正在重新连接… 上次更新 ${new Date(last.at).toLocaleTimeString()}` : error;
  return { selected, select, detail, error: message, accessLost, refresh, advance, deliver,
    advancing: Boolean(selected && active.includes(runKey(selected))),
    actionError: selected ? actionErrors[runKey(selected)] : undefined };
}
