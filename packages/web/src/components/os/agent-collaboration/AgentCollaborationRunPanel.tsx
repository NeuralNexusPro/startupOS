'use client';

import { useCallback, useEffect, useState } from 'react';

import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import type { StandaloneRunLedger, StandaloneWorkItemState } from '@originos/core/modules/collaboration-runtime/facade';

type Decision = 'approve' | 'reject' | 'revise';

const statusNames: Record<StandaloneWorkItemState['status'], string> = {
  pending: '待执行', running: '执行中', revision: '待返工',
  waiting_hitl: '待人工验收', completed: '已完成', failed: '失败',
};

interface Props {
  definition: AgentCollaborationDefinition;
  reviewMode?: boolean;
  preferredRunId?: string;
  onOpenTaskBoard?: (runId: string) => void;
  onProjectCreated?: (runId: string) => void;
}

export const AgentCollaborationRunPanel = ({ definition, reviewMode = false, preferredRunId, onOpenTaskBoard, onProjectCreated }: Props): React.JSX.Element => {
  const [run, setRun] = useState<StandaloneRunLedger | null>(null);
  const [runs, setRuns] = useState<StandaloneRunLedger[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [evidence, setEvidence] = useState<{ workItemId: string; content: string } | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [projectId, setProjectId] = useState<string | null>(null);

  const createProject = async (): Promise<void> => {
    if (!run) return;
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/agent-collaborations/projects', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ definitionId: definition.id, runId: run.runId }),
      });
      const result = await response.json() as { data?: { id: string }; error?: string };
      if (!response.ok || !result.data) throw new Error(result.error || '无法创建协作项目');
      setProjectId(result.data.id);
      onProjectCreated?.(run.runId);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法创建协作项目'); }
    finally { setBusy(false); }
  };

  const refresh = useCallback(async (runId: string): Promise<StandaloneRunLedger> => {
    const query = new URLSearchParams({ definitionId: definition.id, runId });
    const response = await fetch(`/api/agent-collaborations/runs?${query}`);
    const result = await response.json() as { data?: StandaloneRunLedger; error?: string };
    if (!response.ok || !result.data) {throw new Error(result.error || '无法读取协作运行');}
    setRun(result.data);
    setRuns((current) => [result.data!, ...current.filter((entry) => entry.runId !== runId)]);
    return result.data;
  }, [definition.id]);

  useEffect(() => {
    void (async () => {
      const query = new URLSearchParams({ definitionId: definition.id });
      const response = await fetch(`/api/agent-collaborations/runs?${query}`);
      const result = await response.json() as { data?: StandaloneRunLedger[]; error?: string };
      if (!response.ok || !result.data) {throw new Error(result.error || '无法恢复协作运行');}
      const matching = result.data.filter((entry) => entry.definitionVersion === definition.version);
      setRuns((current) => [...current, ...matching.filter((entry) => !current.some((saved) => saved.runId === entry.runId))]);
      const preferred = matching.find((entry) => entry.runId === preferredRunId) ?? matching[0];
      if (preferred) {setRun((current) => current ?? preferred);}
    })().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '无法恢复协作运行'));
  }, [definition.id, definition.version, preferredRunId]);

  const start = async (): Promise<void> => {
    setBusy(true); setError(''); setEvidence(null);
    try {
      const response = await fetch('/api/agent-collaborations/runs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ definitionId: definition.id, version: definition.version }),
      });
      const result = await response.json() as { data?: StandaloneRunLedger; error?: string };
      if (!response.ok || !result.data) {throw new Error(result.error || '无法启动协作运行');}
      setRun(result.data);
      setRuns((current) => [result.data!, ...current]);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法启动协作运行'); }
    finally { setBusy(false); }
  };

  const execute = async (item: StandaloneWorkItemState, operationId = `execute-${crypto.randomUUID()}`): Promise<void> => {
    if (!run) {return;}
    setBusy(true); setError(''); setEvidence(null);
    try {
      const response = await fetch('/api/agent-collaborations/runs', {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'execute', definitionId: definition.id, runId: run.runId,
          workItemId: item.id, operationId }),
      });
      const result = await response.json() as { data?: StandaloneRunLedger; error?: string };
      if (!response.ok || !result.data) {throw new Error(result.error || '交付执行失败');}
      setRun(result.data);
      setRuns((current) => [result.data!, ...current.filter((entry) => entry.runId !== result.data!.runId)]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '交付执行失败');
      await refresh(run.runId).catch(() => undefined);
    } finally { setBusy(false); }
  };

  const showEvidence = async (item: StandaloneWorkItemState): Promise<void> => {
    if (!run) {return;}
    setError('');
    try {
      const query = new URLSearchParams({ definitionId: definition.id, runId: run.runId, evidenceFor: item.id });
      const response = await fetch(`/api/agent-collaborations/runs?${query}`);
      const result = await response.json() as { data?: string; error?: string };
      if (!response.ok || typeof result.data !== 'string') {throw new Error(result.error || '无法读取交付证据');}
      setEvidence({ workItemId: item.id, content: result.data });
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法读取交付证据'); }
  };

  const decide = async (item: StandaloneWorkItemState, decision: Decision): Promise<void> => {
    if (!run || !item.approverName) {return;}
    setBusy(true); setError('');
    try {
      const note = reviewNote.trim();
      if (decision !== 'approve' && !note) {throw new Error('退回或要求修改时请填写原因');}
      const response = await fetch('/api/agent-collaborations/runs', {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'decide', definitionId: definition.id, runId: run.runId,
          workItemId: item.id, operationId: `review-${crypto.randomUUID()}`,
          decision, note,
          expectedRunRevision: run.revision, expectedWorkItemRevision: item.revision }),
      });
      const result = await response.json() as { data?: StandaloneRunLedger; error?: string };
      if (!response.ok || !result.data) {throw new Error(result.error || '验收操作失败');}
      setRun(result.data); setReviewNote(''); setEvidence(null);
      setRuns((current) => [result.data!, ...current.filter((entry) => entry.runId !== result.data!.runId)]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '验收操作失败');
      await refresh(run.runId).catch(() => undefined);
    } finally { setBusy(false); }
  };

  return <section aria-label="协作运行看板" className="space-y-3 rounded-xl border border-border bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div><h3 className="font-semibold">协作运行看板</h3><p className="text-xs text-muted-foreground">按已发布的 v{definition.version} 契约执行，交付验收后才开放下游任务。</p></div>
      {!reviewMode && <button type="button" onClick={() => void start()} disabled={busy} className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50">{run ? '开始新运行' : '启动协作'}</button>}
    </div>
    {runs.length > 1 && <label className="block space-y-1 text-xs text-muted-foreground">历史运行<select value={run?.runId ?? ''} disabled={busy} onChange={(event) => { const selected = runs.find((entry) => entry.runId === event.target.value); if (selected) { setRun(selected); setEvidence(null); } }} className="block w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground disabled:opacity-50">{runs.map((entry) => <option key={entry.runId} value={entry.runId}>{new Date(entry.createdAt).toLocaleString()} · {entry.status === 'completed' ? '已完成' : '进行中'}</option>)}</select></label>}
    {run && <>
      <p className="text-xs text-muted-foreground">运行 {run.runId} · {run.status === 'completed' ? '全部完成' : run.status === 'prepared' ? '待执行' : '进行中'} · 修订 {run.revision}</p>
      {!reviewMode && <button type="button" onClick={() => void createProject()} disabled={busy} className="rounded-lg border border-border px-3 py-2 text-sm text-foreground disabled:opacity-50">{projectId ? '打开协作项目' : '转为项目并进入任务看板'}</button>}
      {run.workItems.map((item) => {
        const ready = item.dependsOn.every((parent) => run.workItems.find((entry) => entry.id === parent)?.status === 'completed');
        return <div key={item.id} className="space-y-2 rounded-lg border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{definition.deliveries.find((delivery) => delivery.id === item.deliveryId)?.title ?? item.deliveryId}</span><span className="text-muted-foreground">{statusNames[item.status]}</span></div>
          <p className="text-xs text-muted-foreground">负责助手：{item.assignedAgentId} · 交付：{item.outputArtifactRef}</p>
          <div className="space-y-1 text-xs text-muted-foreground"><p>完成标准：</p><ul className="list-disc space-y-1 pl-5">{item.criteria.map((criterion) => <li key={criterion.id}>{criterion.description}{criterion.check === 'human' ? ' · 人工判断' : ' · 检查产物存在'}</li>)}</ul>{item.artifactPath && <p>产物路径：{item.artifactPath}</p>}</div>
          {item.machineReceipt?.reason && <p className="text-xs text-destructive">校验：{item.machineReceipt.reason}</p>}
          {item.failureReason && <p className="text-xs text-destructive">执行：{item.failureReason}</p>}
          {item.approvalReceipt && <p className="text-xs text-muted-foreground">{item.approvalReceipt.approverName} · {{ approve: '已通过', reject: '已驳回', revise: '要求修改' }[item.approvalReceipt.decision]} · {new Date(item.approvalReceipt.decidedAt).toLocaleString()}{item.approvalReceipt.note ? ` · ${item.approvalReceipt.note}` : ''}</p>}
          {item.workerReceipt && <button type="button" onClick={() => void showEvidence(item)} className="text-sm font-medium text-primary">查看交付证据</button>}
          {evidence?.workItemId === item.id && <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg bg-secondary p-3 text-xs">{evidence.content}</pre>}
          {(item.status === 'pending' || item.status === 'revision') && <button type="button" onClick={() => void execute(item)} disabled={busy || !ready} className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50">{ready ? '执行交付' : '等待上游验收'}</button>}
          {item.status === 'running' && <div className="flex gap-3"><button type="button" onClick={() => void refresh(run.runId).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '刷新失败'))} className="text-sm text-primary">刷新状态</button>{item.claimOperationId && item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) <= Date.now() && <button type="button" onClick={() => void execute(item, item.claimOperationId)} disabled={busy} className="text-sm text-primary disabled:opacity-50">恢复执行</button>}</div>}
          {item.status === 'waiting_hitl' && (reviewMode
            ? <div className="space-y-2"><p className="text-xs text-muted-foreground">指定审批人：{item.approverName}</p><input value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} className="w-full rounded-lg border border-input bg-background px-3 py-2" placeholder="验收意见；退回时必填" /><div className="flex flex-wrap gap-2">{(['approve', 'revise', 'reject'] as const).map((decision) => <button key={decision} type="button" onClick={() => void decide(item, decision)} disabled={busy || evidence?.workItemId !== item.id} className="rounded-lg border border-border px-3 py-1.5 disabled:opacity-50">{{ approve: '通过', revise: '要求修改', reject: '退回' }[decision]}</button>)}</div><p className="text-xs text-muted-foreground">先查看交付证据，再作验收决定。</p></div>
            : <div className="space-y-2"><p className="text-xs text-muted-foreground">指定审批人：{item.approverName}。请在任务看板查看证据并处理验收。</p>{onOpenTaskBoard && <button type="button" onClick={() => onOpenTaskBoard(run.runId)} className="rounded-lg border border-border px-3 py-1.5 text-primary">去任务看板验收</button>}</div>)}
        </div>;
      })}
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
