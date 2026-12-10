'use client';

import * as React from 'react';
import { BrainCircuit, ChevronDown, AlertCircle, Clock3, FileText, ListTree, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { structureMemoryMarkdown, type MemorySection } from './structure-memory-markdown';

type CognitionKind = 'world_fact' | 'experience' | 'observation' | 'mental_model';
type CognitionStatus = 'candidate' | 'active' | 'conflicted' | 'retracted';

interface EvidenceRef {
  id: string;
  source: string;
  excerpt: string;
  observedAt: string;
}

interface CognitionRecord {
  id: string;
  kind: CognitionKind;
  content: string;
  confidence: number;
  status: CognitionStatus;
  proofCount: number;
  tags: string[];
  evidence: EvidenceRef[];
  updatedAt: string;
}

interface MemoryResponse {
  success?: boolean;
  data?: { profile?: string | null; records?: CognitionRecord[] };
  error?: string;
}

const KIND_LABEL: Record<CognitionKind, string> = {
  observation: '偏好与观察',
  mental_model: '长期判断',
  experience: '协作经验',
  world_fact: '背景事实',
};

function formatUpdatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date);
}

function RecordItem({ record }: { record: CognitionRecord }) {
  const sections = structureMemoryMarkdown(record.content, KIND_LABEL[record.kind]);
  const title = sections[0]?.title ?? KIND_LABEL[record.kind];
  const entries = sections.flatMap((section) => section.entries);
  return (
    <article className="rounded-lg border border-border bg-card px-4 py-4">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground"><FileText className="h-3.5 w-3.5" /></span>
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-medium leading-6 text-foreground">{title}</h4>
          {entries.length > 0 && (
            <ul className="mt-2 space-y-1.5 text-sm leading-6 text-muted-foreground">
              {entries.map((entry, index) => <li key={`${record.id}:${index}`} className="flex gap-2"><span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-primary/70" />{entry}</li>)}
            </ul>
          )}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded-md bg-secondary px-2 py-1">{KIND_LABEL[record.kind]}</span>
        <span className="inline-flex items-center gap-1"><Clock3 className="h-3.5 w-3.5" />更新于 {formatUpdatedAt(record.updatedAt)}</span>
        {record.tags.slice(0, 3).map((tag) => <span key={tag} className="rounded-md bg-secondary px-2 py-1">{tag}</span>)}
      </div>
      {record.evidence.length > 0 && (
        <details className="group mt-3 text-xs text-muted-foreground">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 hover:text-foreground">
            <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
            查看 {record.proofCount} 条来源依据
          </summary>
          <ul className="mt-2 space-y-2 border-l border-border pl-3">
            {record.evidence.slice(0, 3).map((evidence) => <li key={evidence.id} className="leading-5">{evidence.excerpt || `${evidence.source} · ${formatUpdatedAt(evidence.observedAt)}`}</li>)}
          </ul>
        </details>
      )}
    </article>
  );
}

function MemorySectionList({ sections }: { sections: MemorySection[] }) {
  return (
    <div className="grid gap-3 md:grid-cols-2">
      {sections.map((section, sectionIndex) => (
        <section key={`${section.title}:${sectionIndex}`} className="rounded-lg border border-border bg-card p-4">
          <h3 className="text-sm font-semibold text-foreground">{section.title}</h3>
          <ul className="mt-3 space-y-2 text-sm leading-6 text-muted-foreground">
            {section.entries.map((entry, entryIndex) => (
              <li key={`${section.title}:${entryIndex}`} className="flex gap-2.5">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary/70" />
                <span>{entry}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

export function MemoryCenter() {
  const [records, setRecords] = React.useState<CognitionRecord[]>([]);
  const [profile, setProfile] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/memory/cognition', { cache: 'no-store' });
      const body = await response.json() as MemoryResponse;
      if (!response.ok || !body.success) throw new Error(body.error ?? '无法读取记忆');
      setProfile(body.data?.profile?.trim() || null);
      setRecords(body.data?.records ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取记忆');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => { void load(); }, [load]);

  const accepted = records.filter((record) => record.status === 'active');
  const pending = records.filter((record) => record.status === 'candidate');
  const conflicted = records.filter((record) => record.status === 'conflicted');
  const profileSections = React.useMemo(() => profile ? structureMemoryMarkdown(profile, '个人档案') : [], [profile]);
  const acceptedByKind = React.useMemo(() => Object.entries(KIND_LABEL).map(([kind, label]) => ({
    kind: kind as CognitionKind,
    label,
    records: accepted.filter((record) => record.kind === kind),
  })).filter((group) => group.records.length > 0), [accepted]);

  return (
    <section className="workspace-panel workspace-section min-h-[38rem]">
      <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="mb-2 flex items-center gap-2 text-sm font-medium text-primary"><BrainCircuit className="h-4 w-4" />我的记忆</div>
          <h2 className="text-2xl font-semibold tracking-tight text-foreground">我偏好的工作方式</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">系统从不同会话中提炼出的长期偏好与边界。它们会在后续对话中作为参考，不会替代你的当次指令。</p>
        </div>
        <Button variant="outline" size="sm" className="gap-2 rounded-lg" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />刷新
        </Button>
      </div>

      {loading && <div className="py-16 text-center text-sm text-muted-foreground">正在读取已提炼的记忆…</div>}
      {error && <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">{error}</div>}

      {!loading && !error && (
        <div className="space-y-8">
          <section className="rounded-xl border border-border bg-secondary/30 p-5">
            <div className="mb-4 flex items-center gap-2 text-sm font-medium text-foreground"><ShieldCheck className="h-4 w-4 text-primary" />当前个人档案</div>
            {profileSections.length > 0 ? <MemorySectionList sections={profileSections} /> : (
              <p className="text-sm leading-6 text-muted-foreground">尚未形成稳定的个人档案。继续使用助手，经过验证的偏好会逐步沉淀在这里。</p>
            )}
          </section>

          {acceptedByKind.length > 0 && (
            <section>
              <div className="mb-5 flex items-start gap-3"><Sparkles className="mt-0.5 h-4 w-4 text-primary" /><div><h3 className="text-base font-semibold text-foreground">已确认的长期记忆</h3><p className="mt-1 text-sm text-muted-foreground">已有足够依据、可供助手稳定参考的内容，按记忆类型归类。</p></div></div>
              <div className="space-y-6">{acceptedByKind.map((group) => (
                <section key={group.kind}>
                  <div className="mb-3 flex items-center gap-2"><ListTree className="h-3.5 w-3.5 text-muted-foreground" /><h4 className="text-sm font-medium text-foreground">{group.label}</h4><span className="text-xs text-muted-foreground">{group.records.length} 条</span></div>
                  <div className="grid gap-3 xl:grid-cols-2">{group.records.map((record) => <RecordItem key={record.id} record={record} />)}</div>
                </section>
              ))}</div>
            </section>
          )}

          {pending.length > 0 && (
            <section>
              <div className="mb-3"><h3 className="text-base font-semibold text-foreground">待确认</h3><p className="mt-1 text-sm text-muted-foreground">系统捕捉到的信号，尚未作为稳定偏好使用。</p></div>
              <div className="space-y-3">{pending.map((record) => <RecordItem key={record.id} record={record} />)}</div>
            </section>
          )}

          {conflicted.length > 0 && (
            <section>
              <div className="mb-3 flex items-center gap-2"><AlertCircle className="h-4 w-4 text-amber-600 dark:text-amber-300" /><h3 className="text-base font-semibold text-foreground">需要核对</h3></div>
              <p className="mb-3 text-sm text-muted-foreground">这些内容存在相互矛盾的来源，系统不会把它们当成确定结论。</p>
              <div className="space-y-3">{conflicted.map((record) => <RecordItem key={record.id} record={record} />)}</div>
            </section>
          )}

          {!profile && records.length === 0 && (
            <div className="workspace-empty-state"><BrainCircuit className="mx-auto h-6 w-6 text-primary" /><h3 className="mt-4 text-base font-semibold text-foreground">还没有可展示的记忆</h3><p className="mx-auto mt-2 max-w-md text-sm leading-6 text-muted-foreground">完成几轮有价值的协作后，系统会将经过验证的工作偏好沉淀到这里。</p></div>
          )}
        </div>
      )}
    </section>
  );
}
