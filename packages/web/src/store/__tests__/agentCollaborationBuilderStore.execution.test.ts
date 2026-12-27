import { afterEach, describe, expect, it, vi } from 'vitest';

import { definitions, DefinitionError } from '@/services/agent-collaboration/definitions';
import { createBuilderStore } from '@/store/agentCollaborationBuilderStore';

import type { AgentCollaborationDefinition as Definition } from '@originos/core/lib/features/agent-collaboration/types';

const model = 'engine-3d';
const enabled = { supportsForEach: true };
const limitPath = 'deliveries[1].execution.maxConcurrency';

function draft(ids = ['source', model, 'summary']): Definition {
  return {
    id: 'flow', name: '建模', goal: '处理清单', finalDeliverable: '模型', version: 1, status: 'draft',
    createdAt: '', updatedAt: '',
    deliveries: ids.map((id, index) => ({
      id, title: id, agentId: id, artifactName: id, requiresHitl: true, approverName: '用户',
      criteria: [{ id: 'check', check: 'human', description: '检查交付' }], notificationConnectorIds: ['notice'],
      externalInputs: index ? [] : ['图纸'], dependsOn: index ? [id === 'summary' ? model : ids[0]!] : [],
    })),
    editorLayout: {
      schemaVersion: 1, viewport: { x: 12, y: 34, zoom: 0.75 },
      nodes: Object.fromEntries(ids.map((id, index) => [id, { x: 300 * index, y: 40 }])),
    },
  };
}

function editing(item = draft()): ReturnType<typeof createBuilderStore> {
  const store = createBuilderStore();
  store.getState().setExecutionCapabilities(enabled);
  store.getState().select(item);
  return store;
}

function savedModel(): Definition {
  const item = draft();
  item.deliveries[1]!.execution = { mode: 'forEach', maxConcurrency: 4 };
  return item;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('协作节点执行配置', () => {
  it.each([['双节点', ['source', model]], ['四路静态', ['source', 'a', 'b', 'c', 'd']]] as const)(
    'ACB.7-C1 %s旧定义加载、保存和发布不补写 execution', async (_, ids) => {
      const legacy = draft([...ids]);
      const store = createBuilderStore();
      const { load, setExecutionMode, write } = store.getState();
      const list = vi.spyOn(definitions, 'list').mockResolvedValue([legacy]);
      const save = vi.spyOn(definitions, 'save').mockImplementation(async value => value);
      vi.spyOn(definitions, 'version').mockResolvedValue({ ...legacy, status: 'published' });
      await load(new AbortController().signal);
      expect(list).toHaveBeenCalledOnce();
      setExecutionMode(ids[1], 'once');
      expect(store.getState().definition).toBe(legacy);
      expect(await write('save')).toBe(true);
      expect(await write('publish')).toBe(true);
      for (const [value] of save.mock.calls) {
        expect(value.editorLayout).toEqual(legacy.editorLayout);
        for (const task of value.deliveries) {expect(task).not.toHaveProperty('execution');}
      }
    },
  );

  it('ACB.7-C2 只修改建模节点，保存重载再发布，不传递输入缓冲、能力或额外布局信息', async () => {
    const original = draft();
    const store = editing(original);
    const { setExecutionMode, setConcurrencyInput, write } = store.getState();
    setExecutionMode(model, 'forEach');
    expect(store.getState().definition.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
    setConcurrencyInput(model, '4');
    expect(store.getState().definition.editorLayout).toBe(original.editorLayout);
    expect(store.getState().definition.deliveries[0]).toBe(original.deliveries[0]);
    expect(store.getState().definition.deliveries[2]).toBe(original.deliveries[2]);
    expect(original.deliveries[1]).not.toHaveProperty('execution');

    const expected = savedModel();
    const reply = (data: unknown): Response => new Response(JSON.stringify({ data }));
    const fetch = vi.fn().mockResolvedValueOnce(reply(expected)).mockResolvedValueOnce(reply([expected]))
      .mockResolvedValueOnce(reply(expected)).mockResolvedValueOnce(reply({ ...expected, status: 'published' }));
    vi.stubGlobal('fetch', fetch);
    expect(await write('save')).toBe(true);
    expect(store.getState().definition).toBe(store.getState().baseline);
    expect(store.getState().concurrencyInputs.size).toBe(0);
    const reopened = createBuilderStore();
    await reopened.getState().load(new AbortController().signal);
    expect(reopened.getState().definition).toEqual(expected);
    reopened.getState().setExecutionCapabilities(enabled);
    expect(await reopened.getState().write('publish')).toBe(true);
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['POST', undefined, 'POST', 'PATCH']);
    const { id, name, goal, finalDeliverable, deliveries, editorLayout } = expected;
    for (const index of [0, 2]) {
      expect(JSON.parse(fetch.mock.calls[index]![1].body)).toEqual({ id, name, goal, finalDeliverable, deliveries, editorLayout });
    }
    expect(reopened.getState().definition).toEqual({ ...expected, status: 'published' });
  });

  it('ACB.7-C5 切回单次清除上限与错误，撤销重做恢复相应输入，不改其他设置', async () => {
    const original = draft();
    const store = editing(original);
    const { setExecutionMode, setConcurrencyInput, blurConcurrencyInput, history, write } = store.getState();
    setExecutionMode(model, 'once');
    expect(store.getState().definition).toBe(original);
    setExecutionMode(model, 'forEach');
    setConcurrencyInput(model, '');
    blurConcurrencyInput(model);
    expect(store.getState().serverIssues[0]?.path).toBe(limitPath);
    setExecutionMode(model, 'once');
    const once = store.getState().definition;
    expect(once.deliveries[1]).toStrictEqual({ ...original.deliveries[1], execution: { mode: 'once' } });
    expect(store.getState().concurrencyInputs.has(model)).toBe(false);
    expect(store.getState().serverIssues).toEqual([]);
    history('undo');
    expect(store.getState().concurrencyInputs.get(model)).toBe('');
    expect(store.getState().serverIssues[0]?.path).toBe(limitPath);
    history('undo');
    expect(store.getState().definition.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
    history('undo');
    expect(store.getState().definition).toBe(original);
    history('redo'); history('redo'); history('redo');
    expect(store.getState().definition).toBe(once);
    const save = vi.spyOn(definitions, 'save').mockResolvedValue(once);
    expect(await write('save')).toBe(true);
    expect(save).toHaveBeenCalledWith(once);
    setExecutionMode(model, 'forEach');
    expect(store.getState().definition.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
  });

  it.each(['', ' ', '0', '-1', '1.2', '1.00000000000000001', '2e1', '0x10', '2a', '9007199254740992'])(
    'ACB.7-C2/C3 非法上限 %j 在失焦前快捷保存、离开保存和发布均不发送旧值，纠正后可保存', async value => {
      const store = editing(savedModel());
      const { setConcurrencyInput, blurConcurrencyInput, write, baseline } = store.getState();
      const save = vi.spyOn(definitions, 'save').mockImplementation(async item => item);
      const version = vi.spyOn(definitions, 'version');
      setConcurrencyInput(model, value);
      expect(store.getState().definition).not.toBe(baseline);
      expect(store.getState().serverIssues).toEqual([]);
      expect(await write('save')).toBe(false);
      expect(store.getState().serverIssues).toEqual([{ path: limitPath, message: expect.stringContaining('请输入大于 0 的整数') }]);
      blurConcurrencyInput(model);
      expect(await write('save')).toBe(false);
      expect(await write('publish')).toBe(false);
      expect(save).not.toHaveBeenCalled();
      expect(version).not.toHaveBeenCalled();
      expect(store.getState().concurrencyInputs.get(model)).toBe(value);
      expect(store.getState().definition.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 4 });
      setConcurrencyInput(model, String(Number.MAX_SAFE_INTEGER));
      expect(store.getState().serverIssues).toEqual([]);
      expect(await write('save')).toBe(true);
      expect(save.mock.calls[0]?.[0].deliveries[1]?.execution?.maxConcurrency).toBe(Number.MAX_SAFE_INTEGER);
    },
  );

  it('通用编辑和视口变化不能绕过保存校验，合法缓冲失焦后以已提交的数值为准', async () => {
    const store = editing(savedModel());
    const { change, setConcurrencyInput, blurConcurrencyInput, write } = store.getState();
    const save = vi.spyOn(definitions, 'save').mockImplementation(async item => item);
    setConcurrencyInput(model, '04');
    expect(store.getState().concurrencyInputs.get(model)).toBe('04');
    blurConcurrencyInput(model);
    expect(store.getState().concurrencyInputs.has(model)).toBe(false);
    expect(store.getState().definition.deliveries[1]?.execution?.maxConcurrency).toBe(4);
    const invalid = savedModel();
    invalid.deliveries[1]!.execution = { mode: 'forEach', maxConcurrency: NaN };
    setConcurrencyInput(model, '3');
    change({ deliveries: invalid.deliveries });
    expect(store.getState().concurrencyInputs.has(model)).toBe(false);
    expect(await write('save')).toBe(false);
    expect(store.getState().serverIssues[0]?.path).toBe(limitPath);
    setConcurrencyInput(model, '');
    change({ editorLayout: invalid.editorLayout, deliveries: invalid.deliveries }, 'viewport', true);
    expect(await write('save')).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('提交失败后保留当前输入和错误，重试成功后仍可撤销并重做', async () => {
    const store = editing(savedModel());
    const { setConcurrencyInput, write, history } = store.getState();
    const issue = { path: limitPath, message: '并发数超出可用范围' };
    vi.spyOn(definitions, 'save').mockRejectedValueOnce(new DefinitionError('保存失败', [issue]))
      .mockImplementation(async item => item);
    setConcurrencyInput(model, '08');
    expect(await write('save')).toBe(false);
    expect(store.getState().serverIssues).toEqual([issue]);
    expect(store.getState().concurrencyInputs.get(model)).toBe('08');
    expect(store.getState().baseline.deliveries[1]?.execution?.maxConcurrency).toBe(4);
    expect(await write('save')).toBe(true);
    expect(store.getState().serverIssues).toEqual([]);
    history('undo');
    expect(store.getState().definition.deliveries[1]?.execution?.maxConcurrency).toBe(4);
    history('redo');
    expect(store.getState().definition).toBe(store.getState().baseline);
    expect(store.getState().definition.deliveries[1]?.execution?.maxConcurrency).toBe(8);
  });

  it('按 ID 隔离输入，重排后重新定位，删除后不残留，撤销可还原，切稿清空', async () => {
    const store = editing(savedModel());
    const { change, select, setExecutionMode, setConcurrencyInput, history, write } = store.getState();
    setExecutionMode('summary', 'forEach');
    setConcurrencyInput(model, '');
    setConcurrencyInput('summary', '6');
    const [source, engine, summary] = store.getState().definition.deliveries;
    expect(summary?.execution).toEqual({ mode: 'forEach', maxConcurrency: 6 });
    expect(engine?.execution).toEqual({ mode: 'forEach', maxConcurrency: 4 });
    change({ deliveries: [source!, summary!, engine!] });
    expect(await write('save')).toBe(false);
    expect(store.getState().serverIssues.map(issue => issue.path)).toEqual(['deliveries[2].execution.maxConcurrency']);
    change({ deliveries: [source!, summary!] });
    expect(store.getState().serverIssues).toEqual([]);
    expect(store.getState().concurrencyInputs.has(model)).toBe(false);
    history('undo');
    expect(store.getState().concurrencyInputs.get(model)).toBe('');
    expect(store.getState().serverIssues[0]?.path).toBe('deliveries[2].execution.maxConcurrency');
    setConcurrencyInput('summary', '-2');
    setExecutionMode(model, 'once');
    expect(store.getState().serverIssues.map(issue => issue.path)).toEqual([limitPath]);
    expect(store.getState().concurrencyInputs.get('summary')).toBe('-2');
    select({ ...savedModel(), id: 'other' });
    expect(store.getState().concurrencyInputs.size).toBe(0);
    expect(store.getState().past).toEqual([]);
    expect(store.getState().serverIssues).toEqual([]);
  });

  it('连续输入成组撤销，重做恢复最后值，保存中和已发布版本只读，新版本独立编辑', async () => {
    const saved = savedModel();
    const store = editing(saved);
    const { history, setExecutionMode, setConcurrencyInput, write } = store.getState();
    setConcurrencyInput(model, '1');
    setConcurrencyInput(model, '12');
    history('undo');
    expect(store.getState().definition).toBe(saved);
    expect(store.getState().concurrencyInputs.size).toBe(0);
    history('redo');
    const current = store.getState().definition;
    expect(current.deliveries[1]?.execution?.maxConcurrency).toBe(12);
    const published = { ...current, status: 'published' as const };
    vi.spyOn(definitions, 'save').mockResolvedValue(current);
    vi.spyOn(definitions, 'version').mockResolvedValueOnce(published).mockResolvedValueOnce({ ...current, version: 2 });
    const publishing = write('publish');
    setExecutionMode(model, 'once');
    setConcurrencyInput(model, '');
    expect(store.getState().definition).toBe(current);
    expect(await publishing).toBe(true);
    setExecutionMode(model, 'once');
    setConcurrencyInput(model, '2');
    history('undo');
    expect(store.getState().definition).toBe(published);
    expect(store.getState().concurrencyInputs.size).toBe(0);
    expect(await write('save')).toBe(false);
    expect(await write('revise')).toBe(true);
    setConcurrencyInput(model, '2');
    expect(store.getState().definition.deliveries[1]?.execution?.maxConcurrency).toBe(2);
    expect(published.deliveries[1]?.execution?.maxConcurrency).toBe(12);
    expect(saved.deliveries[1]?.execution?.maxConcurrency).toBe(4);
  });

  it('未获能力时不可开启、覆盖或发布逐项设置，宿主支持后仍保留服务端拒绝原因', async () => {
    const store = createBuilderStore();
    const { select, setExecutionCapabilities, setExecutionMode, setConcurrencyInput, write } = store.getState();
    const legacy = draft();
    select(legacy);
    setExecutionMode(model, 'forEach');
    expect(store.getState().definition).toBe(legacy);
    const saved = savedModel();
    select(saved);
    setExecutionMode(model, 'once');
    setConcurrencyInput(model, '2');
    expect(store.getState().definition).toBe(saved);
    const save = vi.spyOn(definitions, 'save').mockImplementation(async item => item);
    expect(await write('publish')).toBe(false);
    expect(save).not.toHaveBeenCalled();
    const issue = { path: 'deliveries[1].execution.mode', message: '当前运行端暂不支持按需并发' };
    expect(store.getState().serverIssues).toEqual([issue]);
    setExecutionCapabilities(enabled);
    setConcurrencyInput(model, '3');
    vi.spyOn(definitions, 'version').mockRejectedValue(new DefinitionError('发布失败', [issue]));
    expect(await write('publish')).toBe(false);
    expect(store.getState().serverIssues).toEqual([issue]);
    expect(store.getState().definition.deliveries[1]?.execution?.maxConcurrency).toBe(3);
    expect(store.getState().pending).toBeNull();
  });

  it.each([[], ['source', 'summary']])('上游数量不合法时阻止发布但允许保存草稿 %#', async (...dependsOn) => {
    const item = savedModel();
    item.deliveries[1]!.dependsOn = dependsOn;
    const store = editing(item);
    const save = vi.spyOn(definitions, 'save').mockResolvedValue(item);
    expect(await store.getState().write('publish')).toBe(false);
    expect(store.getState().serverIssues[0]?.path).toBe('deliveries[1].dependsOn');
    expect(save).not.toHaveBeenCalled();
    expect(await store.getState().write('save')).toBe(true);
  });
});
