import { memo, useRef, useState } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { AlertCircle, Bot, FileText, Plus, User } from 'lucide-react';
import type { CollaborationDelivery as Delivery } from '@originos/core/lib/features/agent-collaboration/types';
import { cn } from '@originos/core/lib/utils';
import { assistantType, type Assistant } from './graph';

export type DeliveryNode = Node<{
  task: Delivery;
  agent?: Assistant;
  issues: number;
  locked: boolean;
  cyclic: boolean;
  append: () => void;
  update: (changes: Partial<Delivery>) => void;
}, 'delivery'>;

function InlineText({ value, placeholder, locked, onCommit }: {
  value: string; placeholder: string; locked: boolean; onCommit: (text: string) => void;
}) {
  const canceled = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  if (draft !== null && !locked) {
    return <input autoFocus aria-label={placeholder} value={draft}
      className="nodrag w-full min-w-0 rounded bg-background px-1 outline-none ring-1 ring-ring"
      onChange={event => setDraft(event.target.value)}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (!event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') return;
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') canceled.current = true;
        if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur();
      }}
      onBlur={() => { if (!canceled.current && value !== draft) onCommit(draft); setDraft(null); }} />;
  }
  return <span className={cn('block min-w-0 truncate', !locked && 'cursor-text', !value && 'text-muted-foreground')}
    data-inline-edit={!locked || undefined} title={value || placeholder} onDoubleClick={event => {
      if (!locked) { event.stopPropagation(); canceled.current = false; setDraft(value); }
    }}>{value || placeholder}</span>;
}

export const DeliveryNodeCard = memo(function DeliveryNodeCard({ data, selected, isConnectable }: NodeProps<DeliveryNode>) {
  const { agent, task, locked, update, append, issues, cyclic } = data;
  const Icon = agent?.agentType === 'role-agent' ? User : Bot;
  const port = '!size-3.5 !border-2 !border-card !bg-primary hover:!ring-2 hover:!ring-ring';
  return <div className={cn('group relative flex h-[156px] w-[248px] flex-col justify-between rounded-xl border bg-card px-4 py-3 text-card-foreground',
      selected ? 'border-ring ring-1 ring-ring' : 'border-border hover:border-primary/60', cyclic && 'border-destructive ring-2 ring-destructive')}>
    <Handle type="target" position={Position.Left} className={port} isConnectable={isConnectable} title="接收上游产物" />
    <div className="flex items-center gap-2 text-sm">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-secondary text-secondary-foreground"><Icon size={17} /></span>
      <span className="min-w-0 flex-1 truncate font-medium">{agent?.name ?? (task.agentId || '未指定助手')}</span>
      <span className="text-xs text-muted-foreground">{agent ? assistantType(agent) : '不可用'}</span>
    </div>
    <div className="text-base font-semibold"><InlineText value={task.title} placeholder="任务名称" locked={locked} onCommit={title => update({ title })} /></div>
    <div className="flex items-center gap-1.5 text-sm"><FileText size={14} className="shrink-0 text-muted-foreground" />
      <InlineText value={task.artifactName} placeholder="交付物名称" locked={locked} onCommit={artifactName => update({ artifactName })} />
    </div>
    <div className="flex items-center justify-between border-t border-border pt-2 text-xs text-muted-foreground">
      <span>{task.criteria.length} 项标准{task.requiresHitl && ' · 人工确认'}</span>
      {issues > 0 && <span className="flex items-center gap-1 text-destructive"><AlertCircle size={13} />待补 {issues} 项</span>}
    </div>
    <Handle type="source" position={Position.Right} className={port} isConnectable={isConnectable} title="拖动连接下游任务" />
    {!locked && <button type="button" className={cn('nodrag absolute -right-4 top-6 flex size-7 items-center justify-center rounded-full border border-border bg-card text-foreground hover:bg-secondary focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring', !selected && 'opacity-0 group-hover:opacity-100')}
      data-append={task.id} title="添加下一位助手" aria-label={`在${task.title || agent?.name}后添加下一位助手`}
      onClick={event => { event.stopPropagation(); append(); }}><Plus size={16} /></button>}
  </div>;
});
