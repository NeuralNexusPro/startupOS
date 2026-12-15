import { useCallback, useEffect, useMemo, useState } from 'react';

import { boardApi, type BoardProjection, type BoardRun, type LaunchTarget } from '@/services/agent-collaboration/board';

import { problem, runKey } from './useBoardRuns';

export const collaborationKey = (id: string): string => `collaboration:${id}`;

// A published flow can be selected before its first run. Historical flows remain
// readable even when their agents are no longer available for a new launch.
export function useCollaborationCatalog(enabled: boolean, catalog: BoardRun[], selected?: BoardRun): {
  options: Pick<LaunchTarget, 'id' | 'name'>[];
  failed: boolean;
  refresh: () => void;
} {
  const [targets, setTargets] = useState<LaunchTarget[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!enabled) {return;}
    let disposed = false;
    void boardApi.targets().then(list => {
      if (!disposed) {setTargets(list); setFailed(false);}
    }).catch(() => {if (!disposed) {setFailed(true);}});
    return (): void => {disposed = true;};
  }, [enabled, attempt]);
  const options = useMemo(() => {
    const names = new Map<string, string>();
    for (const target of targets ?? []) {names.set(target.id, target.name);}
    for (const run of catalog) {
      if (!names.has(run.definitionId)) {names.set(run.definitionId, run.name);}
    }
    if (selected && !names.has(selected.definitionId)) {names.set(selected.definitionId, selected.name);}
    return Array.from(names, ([id, name]) => ({ id, name }));
  }, [targets, catalog, selected]);
  return { options, failed, refresh };
}

// If global history is paged, the first page may contain zero runs of the
// selected flow. Page that flow independently, without scanning unrelated pages.
export function useCollaborationHistory(id: string | undefined, catalog: BoardRun[], hasMore: boolean): {
  runs: BoardRun[];
  loading: boolean;
  error: string;
  more?: boolean;
  nextPage: () => void;
} {
  const [pages, setPages] = useState(1);
  const [result, setResult] = useState<{ id: string; runs: BoardRun[]; more: boolean }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {setPages(1);}, [id]);
  useEffect(() => {
    setError('');
    if (!id || !hasMore) {setLoading(false); setResult(undefined); return;}
    let disposed = false;
    setLoading(true);
    async function read(collaborationId: string): Promise<void> {
      const items = new Map<string, BoardRun>();
      let cursor: string | undefined;
      for (let index = 0; index < pages; index++) {
        const page: BoardProjection = await boardApi.projection({ collaborationId, ...(cursor ? { cursor } : {}) });
        if (disposed) {return;}
        for (const run of page.standaloneRuns ?? []) {
          if (run.definitionId === collaborationId) {items.set(runKey(run), run);}
        }
        cursor = page.nextCursor;
        if (!cursor) {break;}
      }
      setResult({ id: collaborationId, runs: [...items.values()], more: Boolean(cursor) });
    }
    void read(id).catch((reason: unknown) => {if (!disposed) {setError(problem(reason));}})
      .finally(() => {if (!disposed) {setLoading(false);}});
    return (): void => {disposed = true;};
  }, [id, hasMore, catalog, pages]);
  const current = hasMore && result?.id === id ? result : undefined;
  const runs = current?.runs ?? catalog.filter(run => run.definitionId === id);
  return { runs, loading, error, more: current?.more, nextPage: (): void => setPages(count => count + 1) };
}
