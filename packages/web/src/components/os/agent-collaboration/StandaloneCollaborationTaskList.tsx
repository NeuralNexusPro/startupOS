'use client';

import { useEffect, useState } from 'react';

import type { StandaloneRunLedger } from '@originos/core/modules/collaboration-runtime/facade';

interface RunEntry { definitionId: string; name: string; run: StandaloneRunLedger }
interface CollaborationProject {
  id: string; name: string;
  metadata?: { collaborationDefinitionId?: string; collaborationRunId?: string };
}

export function StandaloneCollaborationTaskList({ onOpen }: {
  onOpen: (definitionId: string, runId: string) => void;
}): React.JSX.Element {
  const [entries, setEntries] = useState<RunEntry[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const response = await fetch('/api/agent-collaborations/projects');
        if (!response.ok) throw new Error('无法读取 Agent 协作项目');
        const { data: projects } = await response.json() as { data: CollaborationProject[] };
        const results = await Promise.all(projects.map(async (project) => {
          const definitionId = project.metadata?.collaborationDefinitionId;
          const runId = project.metadata?.collaborationRunId;
          if (!definitionId || !runId) return [];
          const runsResponse = await fetch(`/api/agent-collaborations/runs?${new URLSearchParams({ definitionId, runId })}`);
          if (!runsResponse.ok) throw new Error('无法读取 Agent 协作运行');
          const { data: run } = await runsResponse.json() as { data: StandaloneRunLedger };
          return [{ definitionId, name: project.name, run }];
        }));
        if (active) { setEntries(results.flat().sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt))); setError(''); }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '无法读取 Agent 协作运行');
      }
    };
    void load();
    return () => { active = false; };
  }, []);

  return <section aria-label="Agent 协作运行" className="space-y-3">
    <h2 className="text-base font-semibold text-foreground">Agent 协作运行</h2>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!error && entries.length === 0 && <p className="text-sm text-muted-foreground">暂无 Agent 协作项目。发布并启动协作后可将运行转为项目。</p>}
    {entries.map(({ definitionId, name, run }) => {
      const pending = run.workItems.filter((item) => item.status === 'waiting_hitl').length;
      return <button key={run.runId} type="button" onClick={() => onOpen(definitionId, run.runId)}
        className="flex w-full items-center justify-between rounded-lg border border-border bg-card px-4 py-3 text-left hover:bg-secondary">
        <span><span className="block font-medium text-foreground">{name}</span>
          <span className="text-xs text-muted-foreground">{new Date(run.createdAt).toLocaleString('zh-CN')} · v{run.definitionVersion}</span></span>
        <span className="text-sm text-foreground">{pending > 0 ? `${pending} 项待验收` : run.status === 'completed' ? '已完成' : '进行中'}</span>
      </button>;
    })}
  </section>;
}
