import { fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as downloads from '@/services/download-attachment';

import { AgentCollaborationBuilder } from '../AgentCollaborationBuilder';

import type {
  AgentCollaborationDefinition as Definition, CollaborationValidationIssue as Issue,
} from '@originos/core/lib/features/agent-collaboration/types';

const model = 'engine-3d';
const agents = [{ id: 'worker', name: '建模助手', agentType: 'assistant' as const }];
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const mode = (): HTMLElement => screen.getByLabelText('执行方式');
const limit = (): HTMLElement => screen.getByLabelText('最大并发数');
const source = (): HTMLElement => screen.getByRole('group', { name: '输入来源' });
const select = (id = model): boolean => fireEvent.keyDown(screen.getByTestId(`rf__node-${id}`), { key: 'Enter' });
const edit = (value: string): boolean => fireEvent.change(limit(), { target: { value } });
const changeMode = (value: 'once' | 'forEach'): boolean => fireEvent.change(mode(), { target: { value } });
const publish = (): boolean => fireEvent.click(button('检查并发布'));

function draft(ids = ['source', model, 'summary']): Definition {
  return {
    id: 'model-flow', name: '三维建模', goal: '逐项建模', finalDeliverable: '模型', version: 1, status: 'draft',
    createdAt: '', updatedAt: '',
    deliveries: ids.map((id, index) => ({
      id, title: id, agentId: 'worker', artifactName: `${id} 产物`, requiresHitl: true, approverName: '用户',
      criteria: [{ id: 'check', check: 'human', description: '检查交付' }], notificationConnectorIds: ['notice'],
      externalInputs: index ? [] : ['图纸'], dependsOn: index ? [id === 'summary' ? model : 'source'] : [],
    })),
    editorLayout: {
      schemaVersion: 1, viewport: { x: 10, y: 30, zoom: 0.75 },
      nodes: Object.fromEntries(ids.map((id, index) => [id, { x: 330 * index, y: 40 }])),
    },
  };
}

function configured(): Definition {
  const item = draft();
  item.deliveries[1]!.execution = { mode: 'forEach', maxConcurrency: 4 };
  return item;
}

type SaveBody = Pick<Definition, 'name' | 'goal' | 'finalDeliverable' | 'deliveries' | 'editorLayout'> & { id?: string };
interface Host {
  saves: SaveBody[];
  versions: Definition[];
  failures: Issue[];
  capabilitySignals: AbortSignal[];
}

// Keep the real definitions service, Zustand store and React Flow. Only the host replies are simulated.
function host(initial: Definition, capabilities: unknown = { supportsForEach: true }): Host {
  let current = initial;
  const log: Host = { saves: [], versions: [], failures: [], capabilitySignals: [] };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}): Promise<Response> => {
    const reply = (data: unknown): Response => new Response(JSON.stringify({ data }));
    if (url === '/api/agent-collaborations?view=capabilities') {
      if (init.signal) {log.capabilitySignals.push(init.signal);}
      return reply(await capabilities);
    }
    if (url !== '/api/agent-collaborations') {throw new Error(url);}
    if (!init.method) {return reply([current]);}
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as SaveBody;
      log.saves.push(body);
      current = body.id ? { ...current, ...body } : { ...body, id: 'new-flow', status: 'draft', version: 1, createdAt: '', updatedAt: '' };
    } else {
      const issue = log.failures.shift();
      if (issue) {return new Response(JSON.stringify({ error: '发布失败', issues: [issue] }), { status: 400 });}
      const { action } = JSON.parse(String(init.body)) as { action: 'publish' | 'revise' };
      current = action === 'publish' ? { ...current, status: 'published' }
        : { ...current, status: 'draft', version: current.version + 1 };
      log.versions.push(current);
    }
    return reply(current);
  });
  return log;
}

async function mount(width = 1024, height = 720): Promise<RenderResult> {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(height);
  const view = render(<AgentCollaborationBuilder agents={agents} onOpenTaskBoard={vi.fn()} />);
  await screen.findByRole('complementary', { name: '我的协作' });
  fireEvent.click(button('关闭'));
  return view;
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  vi.stubGlobal('CSS', { escape: (name: string) => name.replace(/[^a-z0-9]/gi, '\\$&') });
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true; },
    close(this: HTMLDialogElement) { this.open = false; },
  });
});

afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('协作流 JSON 导入导出', () => {
  function choose(text: string, size = text.length): void {
    const input = screen.getByLabelText('选择工作流文件');
    fireEvent.change(input, { target: { files: [{ size, text: async (): Promise<string> => text }] } });
  }

  it('从已发布流程导出，再导入为新草稿，保留画布、助手引用和并发配置', async () => {
    const original = configured();
    original.status = 'published';
    original.version = 3;
    original.name = '三维/建模';
    original.deliveries[0]!.artifactPath = 'models/device_${index}/';
    original.deliveries[1]!.agentId = 'missing-agent';
    const { saves, versions } = host(original);
    const download = vi.spyOn(downloads, 'downloadAttachment').mockImplementation(() => undefined);
    await mount(400, 300);
    fireEvent.click(button('导出工作流'));
    const [filename, bytes] = download.mock.calls[0]!;
    expect(filename).toBe('三维-建模.json');
    const text = new TextDecoder().decode(bytes);
    const { name, goal, finalDeliverable, deliveries, editorLayout } = original;
    expect(JSON.parse(text)).toEqual({ name, goal, finalDeliverable, deliveries, editorLayout });
    expect(saves).toHaveLength(0);
    const picker = vi.spyOn(HTMLInputElement.prototype, 'click');
    fireEvent.click(button('导入工作流'));
    expect(picker).toHaveBeenCalledOnce();
    choose(text);
    await screen.findByText(/已导入为新草稿.*单独安装 Agent 包/);
    expect(saves).toEqual([JSON.parse(text)]);
    expect(screen.getByText('草稿 v1')).toBeInTheDocument();
    expect(button('撤销')).toBeDisabled();
    select();
    expect(limit()).toHaveValue('4');
    publish();
    expect(await screen.findByText(/所选 Agent 不存在/)).toBeInTheDocument();
    expect(versions).toHaveLength(0);
    fireEvent.click(button('我的协作'));
    expect(screen.getByText(/v3 · 已发布/)).toBeInTheDocument();
    expect(screen.getByText(/v1 · 草稿/)).toBeInTheDocument();
  });

  it('导出采用当前修改，非法输入不回退旧值。导入前可以取消或保存原草稿', async () => {
    const { saves } = host(configured());
    const download = vi.spyOn(downloads, 'downloadAttachment').mockImplementation(() => undefined);
    await mount();
    select();
    edit('');
    fireEvent.click(button('导出工作流'));
    expect(download).not.toHaveBeenCalled();
    edit('7');
    fireEvent.click(button('导出工作流'));
    expect(JSON.parse(new TextDecoder().decode(download.mock.calls[0]![1])).deliveries[1].execution.maxConcurrency).toBe(7);
    const snapshot = JSON.stringify({ ...configured(), status: 'published', version: 3, runs: ['private'] });
    choose(snapshot);
    fireEvent.click(await screen.findByText('继续编辑'));
    expect(saves).toHaveLength(0);
    expect(limit()).toHaveValue('7');
    choose(snapshot);
    fireEvent.click(await screen.findByText('保存后离开'));
    await screen.findByText('已导入为新草稿。');
    expect(saves[0]?.id).toBe('model-flow');
    expect(saves[0]?.deliveries[1]?.execution?.maxConcurrency).toBe(7);
    expect(saves[1]).not.toHaveProperty('id');
    expect(saves[1]).not.toHaveProperty('runs');
    expect(saves[1]?.deliveries[1]?.execution?.maxConcurrency).toBe(4);
  });

  it('文件损坏、过大或创建失败时保留原画布和未保存的输入', async () => {
    const { saves } = host(configured());
    await mount();
    select();
    edit('8');
    choose('{');
    await screen.findByText(/有效的 JSON/);
    choose('{}', 2 * 1024 * 1024 + 1);
    await screen.findByText(/不能超过/);
    choose('{}');
    await screen.findByText(/工作流格式无效/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(saves).toHaveLength(0);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('保存失败')));
    choose(JSON.stringify(configured()));
    fireEvent.click(await screen.findByText('放弃修改'));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败');
    expect(limit()).toHaveValue('8');
    expect(button('撤销')).toBeEnabled();
  });

  it('读取期间切换到新协作，旧文件随后读完也不创建或切换草稿', async () => {
    const { saves } = host(configured());
    await mount();
    const pending = Promise.withResolvers<string>();
    const file = { size: 100, text: (): Promise<string> => pending.promise };
    fireEvent.change(screen.getByLabelText('选择工作流文件'), { target: { files: [file] } });
    expect(button('导入工作流')).toBeDisabled();
    fireEvent.click(button('新建协作'));
    pending.resolve(JSON.stringify(configured()));
    await pending.promise;
    expect(saves).toHaveLength(0);
    expect(screen.getByText('从一位助手开始')).toBeInTheDocument();
  });
});

describe('Flow 检查器执行方式', () => {
  it.each([
    { name: '双节点', ids: ['source', model] },
    { name: '四路静态', ids: ['source', model, 'a', 'b', 'c'] },
  ])('ACB.7-C1 $name 旧草稿保存和发布仍省略执行配置', async ({ ids }) => {
    const original = draft(ids);
    const { saves, versions } = host(original, {});
    await mount();
    select();
    expect(mode()).toHaveDisplayValue('执行一次');
    expect(mode()).toBeDisabled();
    expect(screen.queryByLabelText('最大并发数')).toBeNull();
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(button('检查并发布')).toBeEnabled());
    publish();
    await screen.findByText('只读');
    expect(saves).toHaveLength(2);
    expect(versions[0]).toEqual({ ...original, status: 'published' });
    for (const saved of saves) {
      expect(saved.deliveries).toEqual(original.deliveries);
      expect(saved.editorLayout).toEqual(original.editorLayout);
    }
  });

  it.each([[400, 300], [1024, 720]])('ACB.7-C2 %i × %i 键盘配置、保存重开、发布，布局和其他节点不变', async (width, height) => {
    const user = userEvent.setup();
    const original = draft();
    const { saves, capabilitySignals } = host(original);
    const view = await mount(width, height);
    select();
    expect(screen.getByLabelText('任务名称')).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(mode()).toHaveFocus();
    await user.selectOptions(mode(), 'forEach');
    await user.tab();
    expect(limit()).toHaveFocus();
    expect(limit()).toHaveValue('1');
    expect(limit()).toBeRequired();
    expect(limit().closest('.overflow-y-auto')).toHaveClass('min-h-0');
    edit('04');
    expect(limit()).toHaveValue('04');
    await user.tab();
    expect(limit()).toHaveValue('4');
    expect(limit()).toHaveAccessibleDescription(/最多同时处理 4 项/);
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(button('保存草稿')).toBeEnabled());
    expect(saves[0]).toEqual({
      id: original.id, name: original.name, goal: original.goal, finalDeliverable: original.finalDeliverable,
      deliveries: configured().deliveries, editorLayout: original.editorLayout,
    });
    view.unmount();
    expect(capabilitySignals[0]?.aborted).toBe(true);
    await mount(width, height);
    select();
    expect(mode()).toHaveDisplayValue('按需并发');
    expect(limit()).toHaveValue('4');
    expect(screen.getAllByTestId(/^rf__node-/)).toHaveLength(3);
    publish();
    await screen.findByText('只读');
    expect(saves[1]).toEqual(saves[0]);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])('ACB.7-C2 清空时快捷键 %j 不发送旧值，原地纠正后立即保存', async keys => {
    const { saves } = host(configured());
    await mount();
    select();
    limit().focus();
    edit('');
    expect(limit()).toHaveFocus();
    expect(fireEvent.keyDown(limit(), { key: 's', ...keys })).toBe(false);
    await waitFor(() => expect(limit()).toHaveAccessibleDescription(/请输入大于 0 的整数/));
    expect(limit()).toHaveFocus();
    expect(saves).toHaveLength(0);
    edit('7');
    fireEvent.keyDown(limit(), { key: 's', ...keys });
    await waitFor(() => expect(button('保存草稿')).toBeEnabled());
    expect(saves[0]?.deliveries[1]?.execution?.maxConcurrency).toBe(7);
  });

  it('ACB.7-C2 清空后保存、发布与离开保存都不发送旧值，修正后可保存并切换', async () => {
    const { saves, versions } = host(configured());
    await mount();
    select();
    limit().focus();
    edit('');
    expect(limit()).toHaveFocus();
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(limit()).toHaveAccessibleDescription(/请输入大于 0 的整数/));
    publish();
    fireEvent.click(button('新建协作'));
    fireEvent.click(within(screen.getByRole('dialog')).getByText('保存后离开'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(limit()).toHaveFocus();
    expect(limit()).toHaveValue('');
    expect(saves).toHaveLength(0);
    expect(versions).toHaveLength(0);
    edit('6');
    fireEvent.click(button('新建协作'));
    fireEvent.click(button('保存后离开'));
    await screen.findByText('从一位助手开始');
    expect(saves[0]?.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 6 });
  });

  it.each(['', '0', '-1', '1.2', '2e1', '9007199254740992'])('ACB.7-C3 失焦保留非法原文 %j，切换节点后定位、纠正并发布', async value => {
    const { saves } = host(configured());
    await mount();
    select();
    edit(value);
    fireEvent.blur(limit());
    expect(limit()).toHaveAccessibleDescription(/请输入大于 0 的整数/);
    select('summary');
    changeMode('forEach');
    expect(limit()).toHaveValue('1');
    edit('3');
    publish();
    await waitFor(() => expect(screen.getByLabelText('任务名称')).toHaveValue(model));
    expect(limit()).toHaveFocus();
    expect(limit()).toHaveValue(value);
    expect(saves).toHaveLength(0);
    edit('2');
    publish();
    await screen.findByText('只读');
    expect(saves[0]?.deliveries.map(item => item.execution?.maxConcurrency)).toEqual([undefined, 2, 3]);
  });

  it.each([{ sources: [] }, { sources: ['source', 'other'] }])('ACB.7-C3 上游 $sources 定位到输入来源，允许暂存，修正后可发布', async ({ sources }) => {
    const item = draft(['source', model, 'other']);
    item.deliveries[1]!.execution = { mode: 'forEach', maxConcurrency: 1 };
    item.deliveries[1]!.dependsOn = sources;
    const { saves } = host(item);
    await mount();
    publish();
    const group = source();
    expect(group).toHaveFocus();
    expect(group).toHaveAccessibleDescription('请为按需并发节点连接一个上游任务');
    expect(saves).toHaveLength(0);
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(button('检查并发布')).toBeEnabled());
    expect(saves[0]?.deliveries[1]?.dependsOn).toEqual(sources);
    if (sources.length) {
      fireEvent.click(button(/^移除交接 other/));
    } else {
      select('source');
      fireEvent.click(button('连接到…'));
      fireEvent.click(button(/^engine-3d ·/));
    }
    publish();
    await screen.findByText('只读');
    expect(saves[1]?.deliveries[1]?.dependsOn).toEqual(['source']);
  });

  it.each([
    { field: 'execution.mode', target: mode },
    { field: 'execution.maxConcurrency', target: limit },
    { field: 'dependsOn', target: source },
  ])('ACB.7-C3 服务端 $field 错误及检查列表均聚焦对应字段，修正后重发', async ({ field, target }) => {
    const { failures, versions } = host(configured());
    failures.push({ path: `deliveries[1].${field}`, message: '请检查节点执行设置' });
    await mount();
    select('source');
    publish();
    await waitFor(() => expect(target()).toHaveFocus());
    expect(target()).toHaveAccessibleDescription('请检查节点执行设置');
    expect(screen.getByLabelText('任务名称')).toHaveValue(model);
    expect(limit()).toHaveValue('4');
    select('summary');
    fireEvent.click(button(/项待完善/));
    fireEvent.click(button(/请检查节点执行设置/));
    expect(target()).toHaveFocus();
    edit('2');
    publish();
    await screen.findByText('只读');
    expect(versions[0]?.deliveries[1]?.execution?.maxConcurrency).toBe(2);
  });

  it('ACB.7-C3 原有空标准错误仍可从发布检查定位到添加标准', async () => {
    const item = configured();
    item.deliveries[1]!.criteria = [];
    host(item);
    await mount();
    publish();
    fireEvent.click(button(/请定义完成标准/));
    expect(button('添加标准')).toHaveFocus();
  });

  it('ACB.7-C4 已发布快照只读，新版本编辑上限不改变旧版', async () => {
    const { versions } = host(configured());
    await mount();
    publish();
    await screen.findByText('只读');
    select();
    expect(mode()).toBeDisabled();
    expect(limit()).toBeDisabled();
    expect(limit()).toHaveValue('4');
    expect(limit().closest('.overflow-y-auto')).toHaveFocus();
    fireEvent.click(button('创建新版本'));
    await screen.findByText('草稿 v2');
    select();
    edit('2');
    publish();
    await screen.findByText('只读');
    expect(versions.filter(item => item.status === 'published').map(item => item.deliveries[1]?.execution?.maxConcurrency)).toEqual([4, 2]);
  });

  it('ACB.7-C5 上限 1 仍逐项执行，切回单次清错，撤销重做恢复对应模式和原文', async () => {
    const original = draft();
    const { saves } = host(original);
    await mount();
    select();
    changeMode('forEach');
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(button('保存草稿')).toBeEnabled());
    expect(saves[0]?.deliveries[1]?.execution).toEqual({ mode: 'forEach', maxConcurrency: 1 });
    edit('');
    fireEvent.blur(limit());
    changeMode('once');
    expect(screen.queryByLabelText('最大并发数')).toBeNull();
    expect(screen.getByText('可发布')).toBeInTheDocument();
    fireEvent.click(button('撤销'));
    expect(limit()).toHaveValue('');
    expect(limit()).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(button('重做'));
    expect(mode()).toHaveDisplayValue('执行一次');
    publish();
    await screen.findByText('只读');
    expect(saves[1]?.deliveries[1]).toEqual({ ...original.deliveries[1], execution: { mode: 'once' } });
  });

  it('ACB.7-C6 宿主能力返回前默认关闭，可信响应到达后同步开放检查器与本地校验', async () => {
    const capabilities = Promise.withResolvers<{ supportsForEach: boolean }>();
    host(configured(), capabilities.promise);
    await mount();
    select();
    expect(mode()).toBeDisabled();
    expect(limit()).toHaveAttribute('readonly');
    expect(button(/项待完善/)).toBeInTheDocument();
    capabilities.resolve({ supportsForEach: true });
    await waitFor(() => expect(mode()).toBeEnabled());
    expect(limit()).not.toHaveAttribute('readonly');
    expect(screen.getByText('可发布')).toBeInTheDocument();
  });

  it.each([{}, { supportsForEach: false }, { supportsForEach: 'true' }])('ACB.7-C6 能力响应 %j 禁止启用及发布，已有上限只读且可原样保存', async capabilities => {
    const { saves, versions } = host(configured(), capabilities);
    await mount();
    select('summary');
    expect(mode()).toBeDisabled();
    expect(mode()).toHaveAccessibleDescription('当前运行端暂不支持按需并发');
    publish();
    expect(screen.getByLabelText('任务名称')).toHaveValue(model);
    expect(screen.getByText('当前运行端暂不支持按需并发')).toHaveFocus();
    expect(mode()).toBeDisabled();
    expect(mode()).toHaveDisplayValue('按需并发');
    expect(limit()).toHaveAttribute('readonly');
    expect(limit()).toHaveValue('4');
    expect(saves).toHaveLength(0);
    expect(versions).toHaveLength(0);
    fireEvent.click(button('保存草稿'));
    await waitFor(() => expect(button('保存草稿')).toBeEnabled());
    expect(saves[0]?.deliveries).toEqual(configured().deliveries);
  });
});
