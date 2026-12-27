import { useId } from 'react';

import { isPathCollection, suggestArtifactDisplay } from '@originos/core/lib/features/agent-collaboration/editor';
import { Plus, Trash2, Unlink, X } from 'lucide-react';

import { Button } from '@/components/ui/button';

import { assistantType, taskName, outputName, type Assistant } from './graph';

import type {
  ArtifactDisplay, CollaborationDelivery as Delivery, CollaborationExecutionCapabilities, CollaborationValidationIssue, DeliveryCriterion, DeliveryExecution,
} from '@originos/core/lib/features/agent-collaboration/types';

export const inputClass = 'w-full rounded-lg border border-input bg-background px-2.5 py-2 text-sm font-normal text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

export interface ExecutionEditor {
  executionCapabilities: CollaborationExecutionCapabilities;
  concurrencyInputs: ReadonlyMap<string, string>;
  setExecutionMode: (id: string, mode: DeliveryExecution['mode']) => void;
  setConcurrencyInput: (id: string, text: string) => void;
  blurConcurrencyInput: (id: string) => void;
}

interface InspectorProps {
  task: Delivery;
  tasks: Delivery[];
  agents: Assistant[];
  locked: boolean;
  executionEditor?: ExecutionEditor;
  issues?: readonly CollaborationValidationIssue[];
  update: (patch: Partial<Delivery>, group?: string) => void;
  remove: () => void;
  close: () => void;
  connect: () => void;
  disconnect: (source: string, target: string) => void;
}

const displayLabels: Record<ArtifactDisplay, string> = { default: '默认文件', markdown: 'Markdown', html: 'HTML' };

type ArtifactProps = Pick<InspectorProps, 'task' | 'locked' | 'update'> & { displayIssue?: string };

const DisplayField = ({ task, locked, update, displayIssue }: ArtifactProps): React.JSX.Element => {
  const id = useId();
  const { artifactPath = '', artifactDisplay = 'default' } = task;
  const collection = isPathCollection(artifactPath);
  const suggestion = !locked && task.artifactDisplay === undefined ? suggestArtifactDisplay(artifactPath) : 'default';
  return <>
    <label className="block space-y-1.5"><span>展示方式</span>
      <select name="artifactDisplay" className={`${inputClass} scroll-mb-20`} value={artifactDisplay}
        disabled={collection && artifactDisplay === 'default'}
        aria-invalid={Boolean(displayIssue)} aria-describedby={id}
        onChange={event => update({ artifactDisplay: event.target.value as ArtifactDisplay })}>
        {Object.entries(displayLabels).map(([value, label]) =>
          <option key={value} value={value} disabled={collection && value !== 'default'}>{label}</option>)}
      </select>
    </label>
    <div id={id} className="text-xs leading-4 text-muted-foreground">
      {displayIssue && <p role="alert" className="text-destructive">{displayIssue}</p>}
      {suggestion !== 'default' && <p>建议选择 {displayLabels[suggestion]} 预览。</p>}
      {!displayIssue && collection && <p>编号路径和目录仅支持默认文件展示。</p>}
      {!collection && <p>此设置仅决定预览方式。内容由 Agent 生成，系统不会自动转换文件。</p>}
    </div>
  </>;
};

const ArtifactFields = ({ task, locked, update, source, pathIssue, displayIssue }: ArtifactProps & {
  source: boolean; pathIssue?: string;
}): React.JSX.Element | null => {
  const id = useId();
  const { artifactPath = '', artifactDisplay = 'default' } = task;
  const path = artifactPath.trim();
  const required = artifactDisplay !== 'default' || task.criteria.some(item => item.check === 'artifact_exists');
  const hasFile = required || Boolean(path || displayIssue);
  if (locked && !hasFile) {return null;}
  const description = [pathIssue && `${id}-path`, source && `${id}-hint`].filter(Boolean).join(' ');

  return <div role="group" aria-labelledby={`${id}-heading`}>
    <h4 id={`${id}-heading`} className="font-medium">交付文件</h4>
    <label className="block space-y-1.5"><span>产物相对路径</span>
      <input name="artifactPath" className={`${inputClass} scroll-mb-12`} value={artifactPath} required={required}
        placeholder={required ? '例如：reports/summary.md' : '可选，非文件交付可留空'}
        aria-invalid={Boolean(pathIssue)} aria-describedby={description || undefined}
        onChange={event => update({ artifactPath: event.target.value }, 'artifactPath')} />
    </label>
    {pathIssue && <p id={`${id}-path`} role="alert" className="text-xs text-destructive">{pathIssue}</p>}
    {source && <p id={`${id}-hint`} className="text-xs leading-5 text-muted-foreground">
      用 <code className="font-mono">{'文稿/第${index}章.md'}</code> 匹配编号文件，每个文件算一项，按编号排序。
      目录以 <code className="font-mono">/</code> 结尾，同一目录内的文件一起处理。固定目录只算一项。
    </p>}
    {hasFile && <DisplayField task={task} locked={locked} update={update} displayIssue={displayIssue} />}
  </div>;
};

export function Inspector({ task, tasks, agents, locked, executionEditor, issues, update, close, remove, connect, disconnect }: InspectorProps): React.JSX.Element {
  const id = useId();
  const prefix = `deliveries[${tasks.findIndex(item => item.id === task.id)}].`;
  const issue = (field: string): string | undefined => issues?.find(item => item.path === prefix + field)?.message;
  const supported = executionEditor?.executionCapabilities.supportsForEach === true;
  const modeIssue = issue('execution.mode');
  const modeHint = modeIssue ?? (!supported ? '当前运行端暂不支持按需并发' : undefined);
  const limitIssue = issue('execution.maxConcurrency');
  const sourceIssue = issue('dependsOn');
  const execution = task.execution;
  const limit = execution?.mode === 'forEach' ? executionEditor?.concurrencyInputs.get(task.id) ?? String(execution.maxConcurrency) : undefined;
  const human = task.criteria.some(item => item.check === 'human');
  const downstream = tasks.filter(item => item.dependsOn.includes(task.id));
  const source = execution?.mode !== 'forEach' && downstream.some(item => item.execution?.mode === 'forEach' && item.dependsOn.length === 1);
  function setCriteria(criteria: DeliveryCriterion[], group?: string) {
    update({ criteria, requiresHitl: task.requiresHitl || criteria.some(item => item.check === 'human') }, group);
  }
  function field(name: 'title' | 'artifactName' | 'approverName', label: string, placeholder: string) {
    return <label className="block space-y-1.5"><span>{label}</span>
      <input className={inputClass} name={name} placeholder={placeholder} value={task[name] || ''}
        onChange={event => update({ [name]: event.target.value }, name)} />
    </label>;
  }
  function relation(source: string, target: string) {
    const other = tasks.find(item => item.id === (source === task.id ? target : source));
    const label = other ? `${taskName(other)}${source === task.id ? '' : ` · ${outputName(other)}`}` : '上游任务已失效';
    return <div key={`${source}:${target}`} className="flex min-w-0 items-center gap-1 rounded-md bg-muted px-2 py-1">
      <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
      {!locked && <Button size="icon" className="size-7 shrink-0" variant="ghost" title="移除交接" aria-label={`移除交接 ${label}`}
        onClick={() => disconnect(source, target)}><Unlink size={14} /></Button>}
    </div>;
  }
  return <aside aria-label="任务详情" className="absolute inset-y-0 right-0 z-20 flex w-full max-w-[320px] flex-col border-l border-border bg-card text-sm text-card-foreground shadow-lg">
    <div className="flex items-center justify-between border-b border-border px-4 py-2">
      <h3 className="font-semibold">任务详情</h3>
      <Button size="icon" className="size-8" variant="ghost" aria-label="关闭任务详情" onClick={close}><X size={16} /></Button>
    </div>
    <div tabIndex={locked ? 0 : undefined} className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-ring">
      <fieldset disabled={locked} className="min-w-0 divide-y divide-border [&>div]:space-y-3 [&>div]:p-4">
        <div>
          <label className="block space-y-1.5"><span>负责助手</span>
            <select name="agentId" className={inputClass} value={task.agentId} onChange={event => update({ agentId: event.target.value })}>
              {!agents.some(agent => agent.id === task.agentId) && <option value={task.agentId} disabled>{task.agentId || '未指定'} · 不可用</option>}
              {agents.map(agent => <option key={agent.id} value={agent.id} disabled={agent.agentType === 'unknown'}>{agent.name} · {assistantType(agent)}</option>)}
            </select>
          </label>
          {field('title', '任务名称', '需要这位助手做什么？')}
          {field('artifactName', '交付物名称', '例如：文章提纲')}
        </div>
        <div>
          <label className="block space-y-1.5"><span>执行方式</span>
            <select name="execution.mode" className={`${inputClass} scroll-mb-10 disabled:cursor-not-allowed`} value={execution?.mode ?? 'once'} disabled={!supported}
              aria-invalid={Boolean(modeIssue)} aria-describedby={modeHint ? `${id}-mode` : undefined}
              onChange={event => executionEditor?.setExecutionMode(task.id, event.target.value === 'forEach' ? 'forEach' : 'once')}>
              <option value="once">执行一次</option>
              <option value="forEach">按需并发</option>
            </select>
          </label>
          {modeHint && <p id={`${id}-mode`} tabIndex={-1} data-field="execution.mode" role={modeIssue ? 'alert' : undefined}
            className={`rounded text-xs focus:ring-2 focus:ring-ring ${modeIssue ? 'text-destructive' : 'text-muted-foreground'}`}>{modeHint}</p>}
          {limit !== undefined && <>
            <label className="block space-y-1.5"><span>最大并发数</span>
              <input name="execution.maxConcurrency" className={`${inputClass} scroll-mb-12`} inputMode="numeric" required readOnly={!supported}
                value={limit} aria-invalid={Boolean(limitIssue)} aria-describedby={`${id}-limit`}
                onChange={event => executionEditor?.setConcurrencyInput(task.id, event.target.value)}
                onBlur={() => executionEditor?.blurConcurrencyInput(task.id)} />
            </label>
            {limitIssue
              ? <p id={`${id}-limit`} role="alert" className="text-xs text-destructive">{limitIssue}</p>
              : <p id={`${id}-limit`} className="text-xs leading-5 text-muted-foreground">
                每个输入单独执行{limit === String(execution?.maxConcurrency) && `，最多同时处理 ${limit} 项`}。资源不足时可能排队，有空位时自动开始下一项。
              </p>}
            <p className="text-xs leading-5 text-muted-foreground">可在上游任务的「产物相对路径」中设置编号文件或目录。</p>
          </>}
        </div>
        <ArtifactFields task={task} locked={locked} update={update} source={source}
          pathIssue={issue('artifactPath')} displayIssue={issue('artifactDisplay')} />
        <div>
          <div tabIndex={-1} data-field="dependsOn" role="group" aria-label="输入来源" aria-describedby={sourceIssue ? `${id}-source` : undefined}
            className="space-y-1.5 rounded focus:ring-2 focus:ring-ring">
            <h4 className="font-medium">输入来源</h4>
            {sourceIssue && <p id={`${id}-source`} role="alert" className="text-xs text-destructive">{sourceIssue}</p>}
            {task.dependsOn.map(id => relation(id, task.id))}
          </div>
          <label className="block space-y-1.5"><span>外部输入{!task.dependsOn.length && execution?.mode !== 'forEach' && '（必填）'}</span>
            <textarea className={inputClass} name="externalInputs" rows={2} value={task.externalInputs?.join('\n') ?? ''}
              onChange={event => update({ externalInputs: event.target.value ? event.target.value.split('\n') : [] }, 'externalInputs')}
              placeholder="每行一项，例如：文章主题" />
          </label>
          <div className="flex items-center justify-between"><h4 className="font-medium">下游任务</h4>
            {!locked && <Button size="sm" className="h-8 px-2" variant="ghost" data-picker="connect" onClick={connect}>连接到…</Button>}
          </div>
          {downstream.map(item => relation(task.id, item.id))}
          {!downstream.length && <p className="text-xs text-muted-foreground">暂无下游交接</p>}
        </div>
        <div>
          <div className="flex items-center justify-between"><h4 className="font-medium">完成标准</h4>
            {!locked && <Button variant="ghost" size="sm" className="h-8 gap-1 px-2" data-field="criteria"
              onClick={() => setCriteria([...task.criteria, { id: `criterion-${crypto.randomUUID()}`, description: '', check: 'human' }])}>
              <Plus size={15} />添加标准</Button>}
          </div>
          {task.criteria.map((criterion, index) => {
            const replace = (patch: Partial<DeliveryCriterion>, group?: string) => setCriteria(task.criteria.map(item => item === criterion ? { ...item, ...patch } : item), group);
            return <div key={criterion.id} className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <select aria-label={`标准 ${index + 1} 类型`} className={inputClass} value={criterion.check}
                  onChange={event => replace({ check: event.target.value as DeliveryCriterion['check'] })}>
                  <option value="human">人工判断</option><option value="artifact_exists">检查产物存在</option>
                </select>
                {!locked && <Button variant="ghost" size="icon" className="size-8 shrink-0 text-muted-foreground" aria-label={`删除标准 ${index + 1}`}
                  onClick={() => setCriteria(task.criteria.filter(item => item !== criterion))}><Trash2 size={15} /></Button>}
              </div>
              <textarea className={inputClass} rows={2} aria-label={`标准 ${index + 1}`} name={`criteria[${index}]`}
                value={criterion.description} placeholder="描述如何判断这项任务已完成" onChange={event => replace({ description: event.target.value }, criterion.id)} />
            </div>;
          })}
          <label className="flex items-center gap-2"><input className="size-4 accent-primary" type="checkbox" name="requiresHitl" disabled={human}
            checked={task.requiresHitl} onChange={event => update({ requiresHitl: event.target.checked })} />交付后需要人工确认</label>
          {human && <p className="text-xs text-muted-foreground">包含人工判断标准，需指定审批人。</p>}
          {task.requiresHitl && field('approverName', '审批人', '填写审批人名称')}
        </div>
        {!locked && <div><Button className="gap-2 text-destructive hover:text-destructive" variant="ghost" size="sm" onClick={remove}><Trash2 size={15} />删除任务</Button></div>}
      </fieldset>
    </div>
  </aside>;
}
