import { graphlib, layout } from '@dagrejs/dagre';
import type { Viewport, XYPosition } from '@xyflow/react';
import type { CollaborationDelivery as Delivery } from '@originos/core/lib/features/agent-collaboration/types';

export interface Assistant { id: string; name: string; agentType: 'assistant' | 'role-agent' | 'unknown' }
export type Positions = Record<string, XYPosition>;
export const WIDTH = 248;
export const HEIGHT = 156;
export const GAP = 144;
export const taskName = (item: Delivery) => item.title.trim() || '未命名任务';
export const outputName = (item: Delivery) => item.artifactName.trim() || '待定义产物';
export const assistantType = (agent: Assistant) => agent.agentType === 'role-agent' ? '专家' : agent.agentType === 'assistant' ? '助手' : '不可运行';

export function newDelivery(agentId: string, source?: string): Delivery {
  return {
    id: `delivery-${crypto.randomUUID()}`, agentId, title: '', artifactName: '',
    externalInputs: [], criteria: [], dependsOn: source ? [source] : [],
    requiresHitl: false, notificationConnectorIds: [],
  };
}

// Dagre may mutate its labels. Pass only private geometry, never the draft itself.
export function arrange(tasks: readonly Delivery[]): Positions {
  const graph = new graphlib.Graph().setGraph({ rankdir: 'LR', ranksep: GAP, nodesep: 56 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const task of tasks) graph.setNode(task.id, { width: WIDTH, height: HEIGHT });
  for (const task of tasks) {
    for (const parent of task.dependsOn) {
      if (parent !== task.id && graph.hasNode(parent)) graph.setEdge(parent, task.id);
    }
  }
  layout(graph);
  return Object.fromEntries(tasks.map(({ id }) => {
    const { x, y } = graph.node(id);
    return [id, { x: x - WIDTH / 2, y: y - HEIGHT / 2 }];
  }));
}

export function unoccupied(positions: Positions, origin: XYPosition): XYPosition {
  const points = Object.values(positions);
  const point = { ...origin };
  while (points.some(p => Math.abs(p.x - point.x) < WIDTH + 48 && Math.abs(p.y - point.y) < HEIGHT + 24)) {
    point.y += HEIGHT + 48;
  }
  return point;
}

// Keep the handoff visible while the inspector is open, unless fitting both tasks
// would make their text too small. Narrow windows show details over the canvas.
export function additionViewport(width: number, height: number, zoom: number, point: XYPosition, parent?: XYPosition): Viewport {
  const area = width > 600 ? width - 320 : width;
  const scale = Math.min(1, Math.max(0.65, zoom));
  const fit = parent ? Math.min(scale,
    (area - 48) / (Math.abs(point.x - parent.x) + WIDTH),
    (height - 112) / (Math.abs(point.y - parent.y) + HEIGHT),
  ) : scale;
  const start = parent && fit >= 0.65 ? parent : point;
  const nextZoom = fit >= 0.65 ? fit : scale;
  return {
    zoom: nextZoom,
    x: (area - nextZoom * (point.x + start.x + WIDTH)) / 2,
    y: (height - nextZoom * (point.y + start.y + HEIGHT)) / 2,
  };
}
