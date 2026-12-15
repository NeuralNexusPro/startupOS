import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { createBuilderStore } from '@/store/agentCollaborationBuilderStore';
import { CollaborationFlow } from './index';
import { HEIGHT, newDelivery, WIDTH } from './graph';

// jsdom has no layout engine. Let the real React Flow measure each node once,
// then hold subsequent observer notifications so transient hiding is observable.
function mountFlow(locked = false) {
  const measured = new Set<Element>();
  Object.defineProperty(SVGElement.prototype, 'getBBox', { configurable: true, value: () => new DOMRect(0, 0, 60, 16) });
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly notify: (entries: { target: HTMLElement }[]) => void) {}
    observe(el: HTMLElement): void {
      if (!el.classList.contains('react-flow__node') || measured.has(el)) return;
      measured.add(el);
      this.notify([{ target: el }]);
    }
    unobserve(): void {}
    disconnect(): void {}
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('react-flow__node') ? WIDTH : 960;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('react-flow__node') ? HEIGHT : 600;
  });
  const store = createBuilderStore();
  const first = { ...newDelivery('one'), id: 'a' };
  const second = { ...newDelivery('two', first.id), id: 'b' };
  const viewport = { x: 0, y: 0, zoom: 1 };
  const nodes = { a: { x: 20, y: 60 }, b: { x: 470, y: 60 } };
  store.getState().select({ ...store.getState().definition, deliveries: [first, second], editorLayout: { schemaVersion: 1, viewport, nodes } });
  const writes = vi.fn();
  store.subscribe(writes);
  function Editor(): React.JSX.Element {
    const { definition, change } = useStore(store);
    return <CollaborationFlow deliveries={definition.deliveries} editorLayout={definition.editorLayout} agents={[]} locked={locked} issues={[]}
      onChange={(deliveries, editorLayout, group) => change({ deliveries, editorLayout }, group, group === 'viewport')} />;
  }
  const { container } = render(<Editor />);
  return { store, writes, viewport, first: screen.getByTestId('rf__node-a'), second: screen.getByTestId('rf__node-b'), container };
}

function mouse(target: HTMLElement | Window, type: 'mousedown' | 'mousemove' | 'mouseup', clientX: number): void {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 95, buttons: type === 'mouseup' ? 0 : 1 });
  // Vitest wraps jsdom's window, which fails the MouseEvent constructor's view check.
  Object.defineProperty(event, 'view', { value: window });
  fireEvent(target, event);
}

afterEach(() => {
  Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('协作画布拖动', () => {
  it('D1–D2：连续移动时节点和边保持可见，松手只提交一次，撤销与重做恢复位置', () => {
    const { store, writes, first, second, container, viewport } = mountFlow();
    const original = first.style.transform;
    const other = second.style.transform;
    const edge = container.querySelector('.react-flow__edge');
    expect(edge).toBeInTheDocument();
    const canvas = container.querySelector<HTMLElement>('.react-flow__viewport')!;
    const initialView = canvas.style.transform;
    mouse(first, 'mousedown', 50);
    mouse(window, 'mousemove', 55);
    let last = original;
    for (let x = 60; x <= 160; x += 5) {
      mouse(window, 'mousemove', x);
      expect(first.style.transform).not.toBe(last);
      last = first.style.transform;
      expect(first.style.visibility).toBe('visible');
      expect(second.style.visibility).toBe('visible');
      expect(second.style.transform).toBe(other);
      expect(canvas.style.transform).toBe(initialView);
      expect(edge).toBeInTheDocument();
    }
    expect(writes).not.toHaveBeenCalled();
    mouse(window, 'mouseup', 160);
    expect(writes).toHaveBeenCalledOnce();
    expect(store.getState().definition.editorLayout?.viewport).toEqual(viewport);
    expect(first.style.transform).toBe(last);
    act(() => store.getState().history('undo'));
    expect(first.style.transform).toBe(original);
    act(() => store.getState().history('redo'));
    expect(first.style.transform).toBe(last);
  });

  it.each([true, false])('D2：锁定（%s）或回到原位时不产生历史', locked => {
    const { first, writes } = mountFlow(locked);
    const original = first.style.transform;
    mouse(first, 'mousedown', 50);
    mouse(window, 'mousemove', 55);
    mouse(window, 'mousemove', 160);
    if (locked) expect(first.style.transform).toBe(original);
    mouse(window, 'mousemove', 55);
    mouse(window, 'mouseup', 55);
    expect(first.style.transform).toBe(original);
    expect(writes).not.toHaveBeenCalled();
  });
});
