'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Background, getViewportForBounds, getNodesBounds, MarkerType, ReactFlow, ReactFlowProvider, useReactFlow, useOnViewportChange, type Edge, type OnNodeDrag, type ReactFlowProps, type XYPosition, type Viewport } from '@xyflow/react';
import { AlertCircle, Bot, List, Maximize, Minus, Network, Plus, Trash2, Unlink, X } from 'lucide-react';
import type { CollaborationDelivery as Delivery, CollaborationEditorLayout as Layout, CollaborationValidationIssue } from '@originos/core/lib/features/agent-collaboration/types';
import { connectionError, cycleIds, removeDelivery } from '@originos/core/lib/features/agent-collaboration/editor';
import { Button } from '@/components/ui/button';
import { useThemeStore } from '@/store/themeStore';
import { DeliveryNodeCard, type DeliveryNode } from './DeliveryNode';
import { Inspector, inputClass, type ExecutionEditor } from './Inspector';
import { additionViewport, arrange, assistantType, GAP, HEIGHT, newDelivery, outputName, taskName, unoccupied, WIDTH, type Assistant, type Positions } from './graph';

interface Props {
  deliveries: Delivery[];
  agents: Assistant[];
  editorLayout?: Layout;
  locked: boolean;
  executionEditor?: ExecutionEditor;
  issues: readonly CollaborationValidationIssue[];
  focusIssue?: { path: string } | null;
  onChange: (deliveries: Delivery[], layout: Layout, group?: string) => void;
  onManageAgents?: () => void;
}
const nodeTypes = { delivery: DeliveryNodeCard };
const mime = 'application/x-originos-agent';
const fitOptions = { padding: 0.24, maxZoom: 1 };
const iconClass = 'size-8 text-foreground';
type Picker = { type: 'add'; source?: string } | { type: 'connect'; source: string } | { type: 'list' };

export function CollaborationFlow(props: Props) {
  return <ReactFlowProvider><Canvas {...props} /></ReactFlowProvider>;
}

// Keep pointer updates below the editor: unchanged nodes, their data and all
// edges retain their identity until the final drop changes the draft.
function DragSurface({ nodes, onNodeDragStop, ...props }: ReactFlowProps<DeliveryNode> & { nodes: DeliveryNode[] }) {
  const [drag, setDrag] = useState<Pick<DeliveryNode, 'id' | 'position'>>();
  const preview = useCallback<OnNodeDrag<DeliveryNode>>((_, { id, position }) => setDrag({ id, position }), []);
  const finish = useCallback<OnNodeDrag<DeliveryNode>>((event, node, moving) => {
    setDrag(undefined);
    onNodeDragStop?.(event, node, moving);
  }, [onNodeDragStop]);
  const visible = drag && props.nodesDraggable
    ? nodes.map(node => node.id === drag.id ? { ...node, position: drag.position } : node)
    : nodes;
  return <ReactFlow<DeliveryNode> {...props} nodes={visible} onNodeDrag={preview} onNodeDragStop={finish}
    selectNodesOnDrag={false} autoPanOnNodeDrag={false} />;
}

function Canvas({ deliveries, agents, editorLayout, locked, executionEditor, issues, focusIssue, onChange, onManageAgents }: Props) {
  const flow = useReactFlow<DeliveryNode>();
  const theme = useThemeStore(state => state.theme);
  const root = useRef<HTMLDivElement>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const restorePicker = useRef<Picker | null>(null);
  const clickTimer = useRef<number>();
  const cancelClick = () => window.clearTimeout(clickTimer.current);
  useEffect(() => () => window.clearTimeout(clickTimer.current), [deliveries, focusIssue, locked]);
  useLayoutEffect(() => {
    const previous = restorePicker.current;
    if (picker || !previous) return;
    restorePicker.current = null;
    const selector = previous.type === 'add' && previous.source
      ? `[data-append="${CSS.escape(previous.source)}"]`
      : `[data-picker="${previous.type}"]`;
    root.current?.querySelector<HTMLElement>(selector)?.focus();
  }, [picker]);
  const cancelPicker = () => { restorePicker.current = picker; setPicker(null); };
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string>();
  const [pendingFocus, setPendingFocus] = useState<{ id: string; field: string }>();
  const [selectedEdge, setSelectedEdge] = useState<string>();
  const [notice, setNotice] = useState('');
  const [zoom, setZoom] = useState(editorLayout?.viewport.zoom ?? 1);
  const task = deliveries.find(item => item.id === selected);
  // React Flow only reads defaultViewport on mount; undo/redo replaces the
  // saved layout without remounting the active draft.
  const savedView = editorLayout?.viewport;
  useEffect(() => {
    if (!savedView) return;
    const current = flow.getViewport();
    if (current.x !== savedView.x || current.y !== savedView.y || current.zoom !== savedView.zoom) {
      void flow.setViewport(savedView);
    }
  }, [flow, savedView]);
  const cycle = useMemo(() => cycleIds(deliveries), [deliveries]);
  const positions = useMemo(() => {
    const saved = editorLayout?.nodes;
    if (!saved || !deliveries.every(item => Object.hasOwn(saved, item.id))) return { ...arrange(deliveries), ...saved };
    return saved;
  }, [deliveries, editorLayout?.nodes]);
  const commit = (next: Delivery[], nodes: Positions = positions, group?: string, viewport = flow.getViewport()) => {
    if (!locked) onChange(next, { schemaVersion: 1, nodes, viewport }, group);
  };
  useOnViewportChange({ onChange: view => setZoom(view.zoom) });
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4200);
    return () => clearTimeout(timer);
  }, [notice]);
  const update = (id: string, patch: Partial<Delivery>, group?: string) => {
    commit(deliveries.map(item => item.id === id ? { ...item, ...patch } : item), positions, group && `${id}:${group}`);
  };
  const open = (next: Picker) => { setPicker(next); setQuery(''); setSelectedEdge(undefined); setNotice(''); };
  const close = () => {
    setPendingFocus(undefined); setPicker(null); setSelectedEdge(undefined); setSelected(undefined);
    const node = [...(root.current?.querySelectorAll<HTMLElement>('.react-flow__node') ?? [])].find(item => item.dataset['id'] === selected);
    (node ?? root.current)?.focus({ preventScroll: true });
  };
  const reveal = (point: XYPosition) => {
    const width = root.current?.clientWidth ?? 0;
    const view = flow.getViewport();
    const scale = Math.min(1, Math.max(0.65, view.zoom));
    const x = point.x + WIDTH / 2;
    const y = point.y + HEIGHT / 2;
    void flow.setCenter(x + (width > 600 ? 160 / scale : 0), y, { zoom: scale });
  };
  const select = (id: string, field?: string) => {
    setSelected(id); setSelectedEdge(undefined); setPicker(null);
    const point = positions[id];
    if (point) {
      const { zoom: currentZoom, x: offsetX } = flow.getViewport();
      const right = (point.x + WIDTH) * currentZoom + offsetX;
      const width = root.current?.clientWidth ?? 0;
      if (width > 600 && (field || right > width - 350)) reveal(point);
    }
    setPendingFocus(field ? { id, field } : undefined);
  };
  // Focus once, before the mounted inspector can receive keyboard input.
  useLayoutEffect(() => {
    if (!pendingFocus) return;
    setPendingFocus(undefined);
    if (picker || task?.id !== pendingFocus.id) return;
    const { field } = pendingFocus;
    const panel = root.current?.querySelector('aside');
    const missing = task.criteria.findIndex(entry => !entry.description.trim());
    const section = field.startsWith('execution.') ? field : field.split('.')[0]!;
    const name = field === 'criteria' ? `criteria[${Math.max(0, missing)}]` : section;
    // A disabled mode selector cannot take focus. Its explanation can.
    const input = panel?.querySelector<HTMLElement>(`[name="${CSS.escape(name)}"]:not(:disabled)`)
      ?? panel?.querySelector<HTMLElement>(`[data-field="${CSS.escape(section)}"]`)
      ?? panel?.querySelector<HTMLElement>('[tabindex="0"]');
    input?.focus();
    input?.scrollIntoView?.({ block: 'nearest' });
  }, [pendingFocus, picker, task]);
  useEffect(() => {
    if (!focusIssue) return;
    const match = /^deliveries\[(\d+)\]\.(.*)$/.exec(focusIssue.path);
    const item = match ? deliveries[Number(match[1])] : undefined;
    if (item) select(item.id, match?.[2]);
    else if (focusIssue.path === 'deliveries') {
      if (cycle[0]) select(cycle[0], 'dependsOn');
      else if (!locked) open({ type: 'add' });
    }
    // Intentional: react only to a new navigation request, never to typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusIssue]);
  const add = (agentId: string, at?: XYPosition) => {
    if (locked || !agents.some(agent => agent.id === agentId && agent.agentType !== 'unknown')) return;
    const source = picker?.type === 'add' ? picker.source : undefined;
    const parent = source ? positions[source] : undefined;
    const origin = at ?? (parent ? { x: parent.x + WIDTH + GAP, y: parent.y } : { x: 0, y: 0 });
    const point = unoccupied(positions, origin);
    const item = newDelivery(agentId, source);
    const width = root.current?.clientWidth ?? 800;
    const height = root.current?.clientHeight ?? 480;
    const view = flow.getViewport();
    const visible = (point.x + WIDTH) * view.zoom + view.x <= width - (width > 600 ? 320 : 0)
      && point.x * view.zoom + view.x >= 0 && point.y * view.zoom + view.y >= 0
      && (point.y + HEIGHT) * view.zoom + view.y <= height;
    const viewport = at && visible ? view : additionViewport(width, height, view.zoom, point, parent);
    void flow.setViewport(viewport);
    commit([...deliveries, item], { ...positions, [item.id]: point }, undefined, viewport);
    select(item.id, 'title');
  };
  const connect = (source: string, target: string) => {
    const problem = connectionError(deliveries, source, target);
    const item = deliveries.find(entry => entry.id === target);
    if (problem || !item) { setNotice(problem || '任务已失效'); return; }
    update(target, { dependsOn: [...item.dependsOn, source] });
    setNotice('已添加交接'); close();
  };
  const disconnect = (source: string, target: string) => {
    const item = deliveries.find(entry => entry.id === target);
    if (item) update(target, { dependsOn: item.dependsOn.filter(id => id !== source) });
    setSelectedEdge(undefined); setNotice('已移除交接');
  };
  const remove = (item: Delivery) => {
    const nodes = { ...positions }; delete nodes[item.id];
    const count = item.dependsOn.length + deliveries.filter(other => other.dependsOn.includes(item.id)).length;
    commit(removeDelivery(deliveries, item.id), nodes);
    setNotice(`已移除任务，${count} 个交接受影响 · 可撤销`); close();
  };
  const nodes: DeliveryNode[] = deliveries.map((item, index) => ({
    id: item.id, type: 'delivery', position: positions[item.id]!, selected: selected === item.id,
    // DeliveryNodeCard is fixed-size. Without dimensions React Flow hides a
    // changed node and drops its handle bounds until ResizeObserver runs again.
    measured: { width: WIDTH, height: HEIGHT },
    ariaLabel: `${taskName(item)}，交付${outputName(item)}`,
    domAttributes: { 'aria-current': selected === item.id, 'aria-invalid': issues.some(issue => issue.path.startsWith(`deliveries[${index}].`)) },
    data: { task: item, agent: agents.find(agent => agent.id === item.agentId), locked, cyclic: cycle.includes(item.id),
      issues: issues.filter(issue => issue.path.startsWith(`deliveries[${index}].`)).length,
      append: () => open({ type: 'add', source: item.id }), update: patch => update(item.id, patch) },
  }));
  const edges: Edge[] = deliveries.flatMap(target => [...new Set(target.dependsOn)].flatMap(id => {
    const source = deliveries.find(entry => entry.id === id);
    if (!source) return [];
    const key = `${id}:${target.id}`;
    const highlight = selectedEdge === key || selected === id || selected === target.id;
    const error = cycle.includes(id) && cycle.includes(target.id);
    const name = outputName(source);
    return [{ id: key, source: id, target: target.id, selected: selectedEdge === key,
      ariaLabel: `${taskName(source)} 将 ${name} 交给 ${taskName(target)}`,
      label: name.length > 8 ? `${name.slice(0, 7)}…` : name,
      markerEnd: { type: MarkerType.ArrowClosed, color: `hsl(var(--${error ? 'destructive' : highlight ? 'primary' : 'muted-foreground'}))` },
      className: error ? '[--xy-edge-stroke:hsl(var(--destructive))] [--xy-edge-stroke-selected:hsl(var(--destructive))]'
        : highlight ? '[--xy-edge-stroke:hsl(var(--primary))] [--xy-edge-stroke-width:2.5px]' : undefined,
    }];
  }));
  const edge = edges.find(item => item.id === selectedEdge);
  const persistView = (view: Viewport) => commit(deliveries, positions, 'viewport', view);
  const showEdge = (id: string) => { setSelected(undefined); setPicker(null); setSelectedEdge(id); };
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());
  const candidates = agents.filter(agent => matches(agent.name));
  const targets = deliveries.filter(item => matches(`${taskName(item)} ${outputName(item)} ${agents.find(agent => agent.id === item.agentId)?.name ?? ''}`));
  return <div ref={root} tabIndex={-1} className="relative h-full min-h-0 w-full overflow-hidden bg-muted/40 text-sm outline-none"
    onPointerDownCapture={cancelClick} onDoubleClickCapture={cancelClick}
    onDragOver={event => { if (!locked && event.dataTransfer.types.includes(mime)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
    onDrop={event => {
      const agentId = event.dataTransfer.getData(mime);
      if (!agentId) return;
      event.preventDefault();
      const point = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      add(agentId, { x: point.x - WIDTH / 2, y: point.y - HEIGHT / 2 });
    }}
    onKeyDownCapture={event => {
      cancelClick();
      if (!(event.target instanceof HTMLElement) || event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') {
        if (event.target.closest('.react-flow__node input')) return;
        if (picker) cancelPicker(); else close();
        event.stopPropagation(); return;
      }
      if (event.target.closest('input,textarea,select,button,[contenteditable]')) return;
      if (!picker && !locked && (event.key === 'Delete' || event.key === 'Backspace')) {
        if (edge) disconnect(edge.source, edge.target);
        else if (task) remove(task);
        event.preventDefault();
      }
      if (event.key === 'Enter' || event.key === ' ') {
        const node = event.target.closest('.react-flow__node')?.getAttribute('data-id');
        if (node) { event.preventDefault(); event.stopPropagation(); select(node, 'title'); }
      }
    }}>
    <DragSurface colorMode={theme} nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      className="!bg-transparent [--xy-edge-stroke-width:2px] [--xy-edge-stroke:hsl(var(--muted-foreground))] [--xy-edge-stroke-selected:hsl(var(--primary))] [--xy-edge-label-color:hsl(var(--foreground))] [--xy-edge-label-background-color:hsl(var(--card))] [&_text]:!text-xs [&_rect]:!fill-opacity-100 [&_[data-id]:focus-visible]:!rounded-xl [&_[data-id]:focus-visible]:!outline [&_[data-id]:focus-visible]:!outline-ring"
      onNodeClick={(event, node) => {
        // Opening details can shift even a fully visible node between the two clicks.
        cancelClick();
        if (event.target instanceof Element && event.target.closest('[data-inline-edit]')) {
          if (event.detail <= 1) clickTimer.current = window.setTimeout(() => select(node.id), 300);
          return;
        }
        select(node.id);
      }} onPaneClick={close} onEdgeClick={(_, item) => showEdge(item.id)}
      onConnect={link => connect(link.source, link.target)} nodesConnectable={!locked} nodesDraggable={!locked}
      onNodeDragStop={(_, { id, position }) => {
        const previous = positions[id];
        if (previous && (position.x !== previous.x || position.y !== previous.y)) {
          commit(deliveries, { ...positions, [id]: position });
        }
      }}
      onMoveEnd={(event, view) => { if (event && deliveries.length) persistView(view); }}
      defaultViewport={editorLayout?.viewport} fitView={!editorLayout && deliveries.length > 0} fitViewOptions={fitOptions}
      deleteKeyCode={null} multiSelectionKeyCode={null} minZoom={0.2} maxZoom={2} zoomOnDoubleClick={false}>
      <Background gap={20} size={1.2} color="hsl(var(--border))" />
    </DragSurface>
    {!deliveries.length && !picker && <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-5 text-center">
      <Network className="mb-2 text-muted-foreground" size={32} strokeWidth={1.5} />
      <h3 className="text-base font-semibold">{locked ? '暂无交付任务' : '从一位助手开始'}</h3>
      {!locked && <><p className="text-sm text-muted-foreground">为助手安排任务，连接产物和下一位接手人。</p>
        <Button size="sm" className="pointer-events-auto mt-3 gap-1.5" data-picker="add" onClick={() => open({ type: 'add' })}><Plus size={16} />添加第一位助手</Button></>}
    </div>}
    {deliveries.length > 0 && <>
      <div className="absolute left-3 top-3 flex items-center gap-1 rounded-xl border border-border bg-card p-1 shadow-sm">
        {!locked && <Button size="sm" className="h-8 gap-1.5" data-picker="add" onClick={() => open({ type: 'add' })}><Plus size={16} />添加助手</Button>}
        <Button size="icon" className={iconClass} variant="ghost" aria-label="任务列表" data-picker="list" title="任务列表" onClick={() => open({ type: 'list' })}><List size={17} /></Button>
        {!locked && <Button size="icon" className={iconClass} variant="ghost" aria-label="自动整理" title="自动整理" onClick={() => {
          const next = arrange(deliveries);
          close();
          const bounds = getNodesBounds(nodes.map(node => ({ ...node, position: next[node.id]!, width: WIDTH, height: HEIGHT })));
          const viewport = getViewportForBounds(bounds, root.current!.clientWidth, root.current!.clientHeight, 0.2, fitOptions.maxZoom, fitOptions.padding);
          void flow.setViewport(viewport);
          commit(deliveries, next, undefined, viewport);
        }}><Network size={16} /></Button>}
      </div>
      <div className="absolute bottom-3 left-3 flex items-center rounded-xl border border-border bg-card p-1 shadow-sm">
        <Button size="icon" className={iconClass} variant="ghost" aria-label="缩小" onClick={() => void flow.zoomOut().then(() => persistView(flow.getViewport()))}><Minus size={15} /></Button>
        <span className="min-w-12 text-center text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button size="icon" className={iconClass} variant="ghost" aria-label="放大" onClick={() => void flow.zoomIn().then(() => persistView(flow.getViewport()))}><Plus size={15} /></Button>
        <span className="mx-1 h-4 w-px bg-border" />
        <Button size="icon" className={iconClass} variant="ghost" aria-label="适应画布" title="适应画布" onClick={() => void flow.fitView(fitOptions).then(() => persistView(flow.getViewport()))}><Maximize size={15} /></Button>
      </div>
    </>}
    {task && !picker && <Inspector task={task} tasks={deliveries} agents={agents} locked={locked} executionEditor={executionEditor} issues={issues}
      update={(patch, group) => update(task.id, patch, group)}
      close={close} remove={() => remove(task)} connect={() => open({ type: 'connect', source: task.id })} disconnect={disconnect} />}
    {edge && <div className="absolute inset-x-2 top-2 mx-auto flex w-fit max-w-[95%] items-center gap-2 rounded-xl border border-border bg-card p-2 shadow-md">
      <span className="truncate pl-2">{edge.ariaLabel}</span>
      {!locked && <Button variant="ghost" size="sm" className="gap-1 text-destructive" onClick={() => disconnect(edge.source, edge.target)}><Unlink size={14} />移除交接</Button>}
      <Button size="icon" variant="ghost" className={iconClass} aria-label="关闭交接详情" onClick={close}><X size={16} /></Button>
    </div>}
    {picker && <div className="absolute left-2 top-2 z-30 flex max-h-[calc(100%-1rem)] w-[calc(100%-1rem)] max-w-[312px] flex-col rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-lg">
      <div className="mb-2 flex items-center justify-between"><h3 className="pl-1 font-semibold">{picker.type === 'list' ? '任务列表' : picker.type === 'connect' ? '连接到任务' : picker.source ? '添加下一位助手' : '添加助手'}</h3>
        <Button variant="ghost" size="icon" className={iconClass} aria-label="关闭列表" onClick={cancelPicker}><X size={16} /></Button></div>
      <input autoFocus className={inputClass} placeholder={picker.type === 'add' ? '搜索助手或专家' : '搜索任务、助手或产物'} aria-label="搜索" value={query} onChange={event => setQuery(event.target.value)} />
      <div className="mt-2 min-h-0 space-y-1 overflow-y-auto overscroll-contain">
        {picker.type === 'add' ? candidates.map(agent => <button key={agent.id} type="button" disabled={agent.agentType === 'unknown'}
          className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-muted focus-visible:bg-muted disabled:opacity-60"
          draggable={agent.agentType !== 'unknown'} onDragStart={event => { event.dataTransfer.setData(mime, agent.id); event.dataTransfer.effectAllowed = 'copy'; }}
          onClick={() => add(agent.id)}><Bot size={17} /><span className="min-w-0 flex-1 truncate">{agent.name}</span><span className="text-xs text-muted-foreground">{assistantType(agent)}</span></button>) :
          targets.map(item => <div key={item.id} className="flex items-center rounded-lg hover:bg-muted">
            <button type="button" className="min-w-0 flex-1 rounded-lg p-2 text-left focus-visible:bg-muted"
              onClick={() => picker.type === 'connect' ? connect(picker.source, item.id) : select(item.id, 'title')}>
              <span className="block truncate font-medium">{taskName(item)} · {agents.find(agent => agent.id === item.agentId)?.name || item.agentId}</span>
              <span className="block truncate text-xs text-muted-foreground">{outputName(item)} · 上游 {item.dependsOn.length} · 下游 {deliveries.filter(entry => entry.dependsOn.includes(item.id)).length}</span>
            </button>
            {!locked && picker.type === 'list' && <Button size="icon" variant="ghost" className={iconClass} aria-label={`删除任务 ${taskName(item)}`} onClick={() => remove(item)}><Trash2 size={15} /></Button>}
          </div>)}
        {(picker.type === 'add' ? !candidates.length : !targets.length) && <div className="p-4 text-center text-muted-foreground">
          {picker.type === 'add' && !agents.length ? <><p>还没有可用的助手</p>{onManageAgents && <Button variant="link" onClick={onManageAgents}>前往我的助手</Button>}</> : '没有匹配结果'}
        </div>}
      </div>
    </div>}
    {notice && <div role="status" className="absolute bottom-16 left-3 z-40 flex max-w-[90%] items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 shadow-sm"><AlertCircle size={15} />{notice}</div>}
  </div>;
}
