import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CollaborationDelivery as Delivery } from '@originos/core/lib/features/agent-collaboration/types';
import { Inspector } from './Inspector';
import { additionViewport, arrange, GAP, HEIGHT, newDelivery, unoccupied, WIDTH } from './graph';

function fixture(): Delivery[] {
  const a = newDelivery('agent-a');
  const b = newDelivery('agent-a', a.id);
  const c = newDelivery('agent-b', a.id);
  const d = newDelivery('agent-b', b.id);
  d.dependsOn.push(c.id);
  return [a, b, c, d];
}

describe('交接图', () => {
  it('同一助手的不同任务不重叠，旧版分叉汇聚图自动排布不改动原契约', () => {
    const tasks = fixture();
    const original = JSON.stringify(tasks);
    const positions = arrange(tasks);
    expect(Object.keys(positions)).toHaveLength(4);
    for (const task of tasks) {
      const point = positions[task.id]!;
      for (const parent of task.dependsOn) expect(point.x).toBeGreaterThan(positions[parent]!.x + WIDTH);
      const added = unoccupied(positions, point);
      expect(added.y).toBeGreaterThan(point.y + HEIGHT);
    }
    expect(arrange(tasks)).toEqual(positions);
    expect(JSON.stringify(tasks)).toEqual(original);
  });

  it('旧草稿含环、悬空边仍能显示以便修复', () => {
    const tasks = fixture();
    tasks[0]!.dependsOn = [tasks[3]!.id, 'missing'];
    const positions = arrange(tasks);
    expect(Object.keys(positions)).toHaveLength(4);
    expect(Object.values(positions).every(({x, y}) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
  });
});

describe('交付验收编辑', () => {
  it('人工标准锁定审批并显示审批人，改为文件检查后可关闭人工确认', () => {
    const start = newDelivery('a');
    function TestPanel() {
      const [task, setTask] = useState(start);
      return <Inspector task={task} tasks={[task]} agents={[{ id: 'a', name: '写作', agentType: 'assistant' }]} locked={false}
        update={patch => setTask({ ...task, ...patch })} remove={vi.fn()} close={vi.fn()} connect={vi.fn()} disconnect={vi.fn()} />;
    }
    render(<TestPanel />);
    fireEvent.click(screen.getByRole('button', {name: '添加标准'}));
    const hitl = screen.getByRole('checkbox');
    expect(hitl).toBeChecked();
    expect(hitl).toBeDisabled();
    expect(screen.getByLabelText('审批人')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('标准 1 类型'), { target: { value: 'artifact_exists' } });
    expect(screen.getByLabelText('产物相对路径')).toBeVisible();
    fireEvent.click(hitl);
    expect(hitl).not.toBeChecked();
    expect(screen.queryByLabelText('审批人')).toBeNull();
  });
});


describe('追加任务的视口', () => {
  const parent = { x: -300, y: 40 };
  const point = { x: parent.x + WIDTH + GAP, y: parent.y };
  it('宽屏保留上游、交接和新任务，为详情留出空间', () => {
    const view = additionViewport(1024, 600, 1, point, parent);
    expect(parent.x * view.zoom + view.x).toBeGreaterThan(0);
    expect((point.x + WIDTH) * view.zoom + view.x).toBeLessThan(1024 - 320);
  });
  it('空间不足时优先保证新任务可读，不挤到详情下面', () => {
    const view = additionViewport(768, 600, 1, point, parent);
    expect(view.zoom).toBe(1);
    expect(point.x + view.x).toBeGreaterThan(0);
    expect(point.x + WIDTH + view.x).toBeLessThan(768 - 320);
  });
});
