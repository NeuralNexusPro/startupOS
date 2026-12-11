'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Check, Plus, Trash2 } from 'lucide-react';

import type { AgentCollaborationDefinition, AgentCollaborationExecutionPlan, CollaborationDelivery, CollaborationValidationIssue, DeliveryCriterion } from '@originos/core/lib/features/agent-collaboration';
import { AgentCollaborationRunPanel } from './AgentCollaborationRunPanel';

interface AvailableAgent { id: string; name: string; agentType: 'assistant' | 'role-agent' | 'unknown' }
interface Props {
  agents: AvailableAgent[];
  onOpenTaskBoard: (selection?: { definition: AgentCollaborationDefinition; runId: string }) => void;
}

function emptyDelivery(agentId = ''): CollaborationDelivery {
  return {
    id: `delivery-${crypto.randomUUID()}`, agentId, title: '', artifactName: '',
    artifactPath: '', externalInputs: [],
    criteria: [{ id: `criterion-${crypto.randomUUID()}`, description: '', check: 'human' }],
    dependsOn: [], requiresHitl: true, approverName: '', notificationConnectorIds: [],
  };
}

function issueLabel(issue: CollaborationValidationIssue): string {
  const match = /^deliveries\[(\d+)\](?:\.(.*))?$/.exec(issue.path);
  if (!match) return ({ name: '协作名称', goal: '协作目标', finalDeliverable: '最终交付物', deliveries: '交付任务' } as Record<string, string>)[issue.path] ?? issue.path;
  const field = match[2] ?? '';
  const label = ({ agentId: '负责助手', title: '任务名称', artifactName: '交付物名称', artifactPath: '产物相对路径', externalInputs: '外部输入', criteria: '完成标准', requiresHitl: '人工确认', approverName: '审批人', dependsOn: '上游交付' } as Record<string, string>)[field.split('[')[0] ?? ''] ?? field;
  return `交付任务 ${Number(match[1]) + 1}${label ? ` · ${label}` : ''}`;
}

export function AgentCollaborationBuilder({ agents, onOpenTaskBoard }: Props): React.JSX.Element {
  const [saved, setSaved] = useState<AgentCollaborationDefinition[]>([]);
  const [id, setId] = useState<string>();
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [finalDeliverable, setFinalDeliverable] = useState('');
  const [deliveries, setDeliveries] = useState<CollaborationDelivery[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issues, setIssues] = useState<CollaborationValidationIssue[]>([]);
  const [notice, setNotice] = useState('');
  const [plan, setPlan] = useState<AgentCollaborationExecutionPlan | null>(null);
  const selected = saved.find((item) => item.id === id);

  const load = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch('/api/agent-collaborations');
      const result = await response.json() as { data?: AgentCollaborationDefinition[]; error?: string };
      if (!response.ok) throw new Error(result.error || '无法读取协作');
      setSaved(result.data ?? []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法读取协作'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const update = (deliveryId: string, patch: Partial<CollaborationDelivery>): void => {
    setDeliveries((current) => current.map((item) => item.id === deliveryId ? { ...item, ...patch } : item));
  };
  const updateCriterion = (delivery: CollaborationDelivery, criterionId: string, patch: Partial<DeliveryCriterion>): void => {
    const criteria = delivery.criteria.map((criterion) => criterion.id === criterionId ? { ...criterion, ...patch } : criterion);
    update(delivery.id, { criteria, requiresHitl: criteria.some((criterion) => criterion.check === 'human') || delivery.requiresHitl });
  };
  const select = (item: AgentCollaborationDefinition): void => {
    setId(item.id); setName(item.name); setGoal(item.goal);
    setFinalDeliverable(item.finalDeliverable); setDeliveries(item.deliveries);
    setNotice(''); setError(''); setIssues([]); setPlan(null);
  };
  const startNew = (): void => {
    setId(undefined); setName(''); setGoal(''); setFinalDeliverable('');
    setDeliveries([]); setNotice(''); setError(''); setIssues([]); setPlan(null);
  };
  const save = async (): Promise<void> => {
    setBusy(true); setError(''); setIssues([]); setNotice('');
    try {
      const response = await fetch('/api/agent-collaborations', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, name, goal, finalDeliverable, deliveries }),
      });
      const result = await response.json() as { data?: AgentCollaborationDefinition; error?: string };
      if (!response.ok || !result.data) throw new Error(result.error || '保存失败');
      setId(result.data.id); setNotice('协作草稿已保存');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存失败'); }
    finally { setBusy(false); }
  };
  const changeVersion = async (action: 'publish' | 'revise'): Promise<void> => {
    if (!id) return;
    setBusy(true); setError(''); setIssues([]); setNotice('');
    try {
      if (action === 'publish') {
        const saveResponse = await fetch('/api/agent-collaborations', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, name, goal, finalDeliverable, deliveries }),
        });
        const saveResult = await saveResponse.json() as { error?: string };
        if (!saveResponse.ok) throw new Error(saveResult.error || '保存草稿失败');
      }
      const response = await fetch('/api/agent-collaborations', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, action }),
      });
      const result = await response.json() as { data?: AgentCollaborationDefinition; error?: string; issues?: CollaborationValidationIssue[] };
      if (!response.ok || !result.data) {
        setIssues(result.issues ?? []);
        throw new Error(result.error || '操作失败');
      }
      select(result.data);
      setNotice(action === 'publish' ? `协作契约 v${result.data.version} 已发布` : `已创建 v${result.data.version} 草稿`);
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败'); }
    finally { setBusy(false); }
  };
  const previewPlan = async (): Promise<void> => {
    if (!selected || selected.status !== 'published') return;
    setBusy(true); setError(''); setPlan(null);
    try {
      const query = new URLSearchParams({ view: 'plan', id: selected.id, version: String(selected.version) });
      const response = await fetch(`/api/agent-collaborations?${query}`);
      const result = await response.json() as { data?: AgentCollaborationExecutionPlan; error?: string };
      if (!response.ok || !result.data) throw new Error(result.error || '无法生成执行计划');
      setPlan(result.data);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法生成执行计划'); }
    finally { setBusy(false); }
  };

  return <section aria-label="构建 Agent 协作" className="grid min-h-[34rem] gap-6 xl:grid-cols-[15rem_minmax(0,1fr)]">
    <aside className="space-y-3 border-b border-border pb-5 xl:border-b-0 xl:border-r xl:pr-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">我的协作</h2>
        <button type="button" onClick={startNew} className="rounded-lg p-2 text-primary hover:bg-primary/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary" aria-label="新建协作"><Plus className="h-4 w-4" /></button>
      </div>
      {saved.length === 0 && <p className="text-sm leading-6 text-muted-foreground">先定义交付物，再安排助手协作。</p>}
      {saved.map((item) => <button key={item.id} type="button" onClick={() => select(item)} aria-current={id === item.id ? 'true' : undefined} className={`w-full rounded-xl px-3 py-3 text-left text-sm ${id === item.id ? 'bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-secondary'}`}>
        <span className="block font-medium">{item.name}</span><span className="mt-1 block text-xs">v{item.version} · {item.status === 'published' ? '已发布' : '草稿'} · {item.deliveries.length} 项交付任务</span>
      </button>)}
    </aside>
    <div className="min-w-0 space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div><h2 className="text-xl font-semibold text-foreground">定义协作交付</h2><p className="mt-1 text-sm text-muted-foreground">逐项写清谁交付什么、怎样算完成，以及是否需要你确认。</p></div>
        <button type="button" onClick={() => onOpenTaskBoard()} className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-foreground hover:bg-secondary">任务看板 <ArrowRight className="h-4 w-4" /></button>
      </header>
      {selected?.status === 'published' && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-primary/10 px-4 py-3 text-sm text-foreground"><span>v{selected.version} 已锁定。修改交付契约需创建新版本。</span><div className="flex gap-4"><button type="button" onClick={() => void previewPlan()} disabled={busy} className="font-medium text-primary disabled:opacity-50">预览执行顺序</button><button type="button" onClick={() => void changeVersion('revise')} disabled={busy} className="font-medium text-primary disabled:opacity-50">创建新版本</button></div></div>}
      {issues.length > 0 && <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"><p className="font-medium">请修正以下交付契约内容：</p><ul className="mt-2 list-disc space-y-1 pl-5">{issues.map((issue, index) => <li key={`${issue.path}-${index}`}>{issueLabel(issue)}：{issue.message}</li>)}</ul></div>}
      {plan && <section aria-label="执行计划预览" className="space-y-3 rounded-xl border border-border bg-card p-4"><h3 className="font-semibold">v{plan.definitionVersion} 执行顺序</h3><p className="text-sm text-muted-foreground">仅预览已发布契约；尚未启动协作。</p>{plan.levels.map((level, index) => <div key={index} className="space-y-1 border-t border-border pt-3"><h4 className="text-sm font-medium">第 {index + 1} 阶段</h4>{level.map((step) => <p key={step.deliveryId} className="text-sm text-muted-foreground">{step.title} → {step.artifactName}{step.requiresHitl ? ' · 需人工验收' : ''}</p>)}</div>)}</section>}
      {selected?.status === 'published' && <AgentCollaborationRunPanel key={`${selected.id}:${selected.version}`} definition={selected} onOpenTaskBoard={(runId) => onOpenTaskBoard({ definition: selected, runId })} onProjectCreated={(runId) => onOpenTaskBoard({ definition: selected, runId })} />}
      <fieldset disabled={selected?.status === 'published'} className="space-y-6 disabled:opacity-70">
      <div className="grid gap-4 md:grid-cols-2">
        <label className="space-y-1 text-sm font-medium">协作名称<input value={name} onChange={(event) => setName(event.target.value)} className="w-full rounded-lg border border-input bg-background px-3 py-2 font-normal" placeholder="例如：产品发布准备" /></label>
        <label className="space-y-1 text-sm font-medium">最终交付物<input value={finalDeliverable} onChange={(event) => setFinalDeliverable(event.target.value)} className="w-full rounded-lg border border-input bg-background px-3 py-2 font-normal" placeholder="例如：可审核的发布方案" /></label>
        <label className="space-y-1 text-sm font-medium md:col-span-2">协作目标<textarea value={goal} onChange={(event) => setGoal(event.target.value)} className="min-h-20 w-full rounded-lg border border-input bg-background px-3 py-2 font-normal" placeholder="描述希望完成的工作和结果" /></label>
      </div>
      <div className="space-y-3">
        <div className="flex items-center justify-between"><h3 className="text-base font-semibold">成员交付任务</h3><button type="button" onClick={() => setDeliveries((current) => [...current, emptyDelivery(agents[0]?.id)])} disabled={agents.length === 0} className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"><Plus className="h-4 w-4" />添加交付任务</button></div>
        {agents.length === 0 && <p className="rounded-xl bg-secondary px-4 py-4 text-sm text-muted-foreground">还没有可用助手。先在“我的助手”创建助手或专家。</p>}
        {deliveries.map((item, index) => <div key={item.id} className="space-y-4 rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between"><h4 className="font-medium">交付任务 {index + 1}</h4><button type="button" onClick={() => setDeliveries((current) => current.filter((entry) => entry.id !== item.id))} aria-label={`删除交付任务 ${index + 1}`} className="rounded-lg p-2 text-muted-foreground hover:bg-secondary hover:text-foreground"><Trash2 className="h-4 w-4" /></button></div>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-sm">负责助手<select value={item.agentId} onChange={(event) => update(item.id, { agentId: event.target.value })} className="w-full rounded-lg border border-input bg-background px-3 py-2"><option value="">请选择</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select></label>
            <label className="space-y-1 text-sm">任务名称<input value={item.title} onChange={(event) => update(item.id, { title: event.target.value })} className="w-full rounded-lg border border-input bg-background px-3 py-2" /></label>
            <label className="space-y-1 text-sm md:col-span-2">交付物名称<input value={item.artifactName} onChange={(event) => update(item.id, { artifactName: event.target.value })} className="w-full rounded-lg border border-input bg-background px-3 py-2" /></label>
            <label className="space-y-1 text-sm md:col-span-2">外部输入<textarea value={(item.externalInputs ?? []).join('\n')} onChange={(event) => update(item.id, { externalInputs: event.target.value ? event.target.value.split('\n') : [] })} className="min-h-16 w-full rounded-lg border border-input bg-background px-3 py-2" placeholder="每行一项；起始任务至少填写一项，下游可使用上游交付物" /></label>
            {item.criteria.some((criterion) => criterion.check === 'artifact_exists') && <label className="space-y-1 text-sm md:col-span-2">产物相对路径<input value={item.artifactPath ?? ''} onChange={(event) => update(item.id, { artifactPath: event.target.value })} className="w-full rounded-lg border border-input bg-background px-3 py-2" placeholder="例如：reports/summary.md" /></label>}
            <div className="space-y-3 md:col-span-2"><div className="flex items-center justify-between"><span className="text-sm">完成标准</span><button type="button" onClick={() => update(item.id, { criteria: [...item.criteria, { id: `criterion-${crypto.randomUUID()}`, description: '', check: 'artifact_exists' }] })} className="text-sm font-medium text-primary">添加标准</button></div>{item.criteria.map((criterion, criterionIndex) => <div key={criterion.id} className="grid gap-2 rounded-lg bg-secondary/60 p-3 md:grid-cols-[minmax(0,1fr)_12rem_auto]"><label className="space-y-1 text-sm">标准 {criterionIndex + 1}<textarea value={criterion.description} onChange={(event) => updateCriterion(item, criterion.id, { description: event.target.value })} className="min-h-16 w-full rounded-lg border border-input bg-background px-3 py-2" placeholder="明确可检查的结果和证据" /></label><label className="space-y-1 text-sm">类型<select value={criterion.check} onChange={(event) => updateCriterion(item, criterion.id, { check: event.target.value as DeliveryCriterion['check'] })} className="w-full rounded-lg border border-input bg-background px-3 py-2"><option value="human">需要人工判断</option><option value="artifact_exists">检查产物存在</option></select></label><button type="button" onClick={() => update(item.id, { criteria: item.criteria.filter((entry) => entry.id !== criterion.id) })} aria-label={`删除标准 ${criterionIndex + 1}`} className="self-end rounded-lg p-2 text-muted-foreground hover:bg-secondary hover:text-foreground"><Trash2 className="h-4 w-4" /></button></div>)}</div>
            <label className="flex items-center gap-2 self-end rounded-lg bg-secondary px-3 py-2 text-sm"><input type="checkbox" checked={item.requiresHitl} onChange={(event) => update(item.id, { requiresHitl: event.target.checked })} />交付后需要人工确认</label>
            {item.requiresHitl && <label className="space-y-1 text-sm">审批人<input value={item.approverName ?? ''} onChange={(event) => update(item.id, { approverName: event.target.value })} className="w-full rounded-lg border border-input bg-background px-3 py-2" placeholder="审批人名称" /></label>}
            <div className="space-y-1 text-sm"><span>依赖的上游交付</span><div className="flex flex-wrap gap-2">{deliveries.filter((entry) => entry.id !== item.id).map((entry) => <label key={entry.id} className="flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-xs"><input type="checkbox" checked={item.dependsOn.includes(entry.id)} onChange={(event) => update(item.id, { dependsOn: event.target.checked ? [...item.dependsOn, entry.id] : item.dependsOn.filter((value) => value !== entry.id) })} />{entry.artifactName || entry.title || '未命名交付'}</label>)}</div></div>
          </div>
        </div>)}
      </div>
      {error && <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
      {notice && <p role="status" className="flex items-center gap-2 text-sm text-primary"><Check className="h-4 w-4" />{notice}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4"><button type="button" onClick={() => void save()} disabled={busy} className="rounded-lg border border-border px-5 py-2 text-sm font-medium disabled:opacity-50">{busy ? '正在保存…' : '保存草稿'}</button>{id && <button type="button" onClick={() => void changeVersion('publish')} disabled={busy} className="rounded-lg bg-primary px-5 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">发布交付契约</button>}</div>
      </fieldset>
    </div>
  </section>;
}
