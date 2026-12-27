import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  getPublishedAgentCollaboration, listAgentCollaborations, publishAgentCollaboration,
  reviseAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import { fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentCollaborationBuilder } from '../AgentCollaborationBuilder';

import type { AgentCollaborationDefinition as Definition } from '@originos/core/lib/features/agent-collaboration/types';

const agents = [{ id: 'writer', name: '写作助手', agentType: 'assistant' as const }];
const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const file = (): HTMLElement => screen.getByLabelText('产物相对路径');
const display = (): HTMLElement => screen.getByRole('combobox', { name: '展示方式' });
const node = (id: string): HTMLElement => screen.getByTestId(`rf__node-${id}`);
const select = (id: string): boolean => fireEvent.keyDown(node(id), { key: 'Enter' });
const editPath = (value: string): boolean => fireEvent.change(file(), { target: { value } });
let root: string;

async function mount(): Promise<RenderResult> {
  const view = render(<AgentCollaborationBuilder agents={agents} onOpenTaskBoard={vi.fn()} />);
  await screen.findByRole('complementary', { name: '我的协作' });
  fireEvent.click(button('关闭'));
  return view;
}

async function save(): Promise<void> {
  fireEvent.click(button('保存草稿'));
  await waitFor(() => expect(button('保存草稿')).toBeEnabled());
}

async function publish(): Promise<void> {
  fireEvent.click(button('检查并发布'));
  await screen.findByText('只读');
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'acb-flow-display-'));
  const delivery = {
    agentId: 'writer', artifactName: '报告', requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    criteria: [{ id: 'review', check: 'human' as const, description: '核对内容' }],
  };
  await saveAgentCollaboration({
    id: 'reports', name: '报告协作', goal: '整理材料', finalDeliverable: '汇总报告', status: 'draft',
    deliveries: [
      { ...delivery, id: 'source', title: '普通报告', artifactPath: 'report.md', dependsOn: [], externalInputs: ['材料'] },
      { ...delivery, id: 'items', title: '逐项核对', execution: { mode: 'forEach', maxConcurrency: 2 }, dependsOn: ['source'] },
      { ...delivery, id: 'summary', title: '汇总报告', artifactPath: 'summary.html', dependsOn: ['items'],
        criteria: [{ id: 'file', check: 'artifact_exists', description: '报告存在' }] },
    ],
  }, root);
  // Only replace the transport. Reopening the editor reads the saved JSON from a fresh directory.
  const capabilities = { supportsForEach: true };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}): Promise<Response> => {
    const reply = (data: unknown): Response => new Response(JSON.stringify({ data }));
    if (url === '/api/agent-collaborations?view=capabilities') {return reply(capabilities);}
    if (url !== '/api/agent-collaborations') {throw new Error(url);}
    if (!init.method) {return reply(await listAgentCollaborations(root));}
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Definition;
      return reply(await saveAgentCollaboration({ ...body, status: 'draft' }, root));
    }
    const { id, action } = JSON.parse(String(init.body)) as { id: string; action: 'publish' | 'revise' };
    return reply(action === 'publish' ? await publishAgentCollaboration(id, root, new Set(['writer']), capabilities)
      : await reviseAgentCollaboration(id, root));
  });
  vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} });
  vi.stubGlobal('CSS', { escape: (name: string) => name.replace(/[^a-z0-9]/gi, '\\$&') });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe('ACB.10-C9 Flow 交付物展示方式', () => {
  it('ACB8-T5 仅直接上游提示编号文件和目录，发布后保持默认展示与原路径', async () => {
    await mount();
    select('items');
    expect(screen.getByText(/可在上游任务/)).toBeVisible();
    expect(file()).not.toHaveAccessibleDescription(/编号文件/);
    select('source');
    const pattern = '文稿/第${index}章.md';
    expect(file()).toHaveAccessibleDescription(/文稿.*\$\{index\}.*目录.*固定目录只算一项/);
    for (const path of [pattern, 'models/device_${index}/', 'models/device_002/']) {
      editPath(path);
      expect(file()).toHaveAttribute('aria-invalid', 'false');
      expect(display()).toBeDisabled();
      expect(display()).toHaveValue('default');
      expect(display()).not.toHaveAccessibleDescription(/建议/);
    }
    await publish();
    const saved = (await getPublishedAgentCollaboration('reports', 1, root))!.deliveries[0]!;
    expect(saved.artifactPath).toBe('models/device_002/');
    expect(saved).not.toHaveProperty('artifactDisplay');
    select('source');
    expect(file()).toBeDisabled();
    expect(file()).toHaveValue(saved.artifactPath);
  });

  it('ACB8-T5 修改模板保留原展示选择，定位非法表达式和不再连接按需并发的路径', async () => {
    const user = userEvent.setup();
    await mount();
    select('source');
    await user.selectOptions(display(), 'markdown');
    editPath('文稿/${index}.md');
    fireEvent.click(button('检查并发布'));
    expect(display()).toHaveFocus();
    expect(display()).toHaveValue('markdown');
    expect(display()).toHaveAccessibleDescription(/不支持单文件预览/);
    expect(within(display()).getByRole('option', { name: 'HTML' })).toBeDisabled();
    await user.selectOptions(display(), 'default');
    editPath('文稿/${name}.md');
    expect(file()).toHaveAttribute('aria-invalid', 'true');
    expect(file()).toHaveAccessibleDescription(/只能使用一个/);
    editPath('文稿/${index}.md');
    select('items');
    await user.selectOptions(screen.getByLabelText('执行方式'), 'once');
    fireEvent.click(button('检查并发布'));
    expect(file()).toHaveFocus();
    expect(file()).toHaveAccessibleDescription(/只能用于按需并发节点的直接上游/);
    expect(await getPublishedAgentCollaboration('reports', 1, root)).toBeNull();
    editPath('文稿/第1章.md');
    expect(display()).toBeEnabled();
    await publish();
  });

  it('旧 Markdown 和 HTML 只提示格式，修改路径、保存和发布均不补写展示方式', async () => {
    await mount();
    select('source');
    expect(display()).toHaveDisplayValue('默认文件');
    expect(within(display()).getAllByRole('option').map(option => option.textContent)).toEqual(['默认文件', 'Markdown', 'HTML']);
    expect(display()).toHaveAccessibleDescription(/Agent.*不会自动转换/);
    editPath('reports/notes.MARKDOWN');
    expect(display()).toHaveAccessibleDescription(/建议.*Markdown/);
    expect(display()).toHaveValue('default');
    select('summary');
    expect(display()).toHaveValue('default');
    await save();
    const [saved] = await listAgentCollaborations(root);
    expect(saved?.deliveries[0]?.artifactPath).toBe('reports/notes.MARKDOWN');
    for (const task of saved!.deliveries) {expect(task).not.toHaveProperty('artifactDisplay');}
    await publish();
    expect((await getPublishedAgentCollaboration('reports', 1, root))?.deliveries).toEqual(saved?.deliveries);
  });

  it('400 × 300 键盘配置普通和汇总报告，保存重开、发布只读及新版本互不覆盖', async () => {
    const user = userEvent.setup();
    const view = await mount();
    node('source').focus();
    await user.keyboard('{Enter}');
    expect(screen.getByLabelText('任务名称')).toHaveFocus();
    await user.keyboard('{Tab}{Tab}{Tab}');
    expect(file()).toHaveFocus();
    await user.tab();
    expect(display()).toHaveFocus();
    expect(display().closest('.overflow-y-auto')).toHaveClass('min-h-0');
    await user.selectOptions(display(), 'markdown');
    await user.keyboard('{Escape}');
    expect(node('source')).toHaveFocus();
    select('summary');
    await user.selectOptions(display(), 'html');
    await save();
    view.unmount();

    const draft = await mount();
    select('source');
    expect(display()).toHaveValue('markdown');
    select('summary');
    expect(display()).toHaveValue('html');
    await publish();
    draft.unmount();

    await mount();
    select('summary');
    expect(file()).toBeDisabled();
    expect(display()).toBeDisabled();
    expect(display()).toHaveDisplayValue('HTML');
    fireEvent.click(button('创建新版本'));
    await screen.findByText('草稿 v2');
    select('summary');
    await user.selectOptions(display(), 'default');
    await publish();
    const first = await getPublishedAgentCollaboration('reports', 1, root);
    const second = await getPublishedAgentCollaboration('reports', 2, root);
    expect(first?.deliveries.map(item => item.artifactDisplay)).toEqual(['markdown', undefined, 'html']);
    expect(second?.deliveries[2]).toEqual({ ...first?.deliveries[2], artifactDisplay: 'default' });
    expect(second?.deliveries.slice(0, 2)).toEqual(first?.deliveries.slice(0, 2));
  });

  it('无批量节点时也校验预览格式，发布定位错误，修正前不改变路径或展示选择', async () => {
    const user = userEvent.setup();
    await mount();
    select('items');
    await user.selectOptions(screen.getByLabelText('执行方式'), 'once');
    select('source');
    await user.selectOptions(display(), 'html');
    expect(file()).toHaveValue('report.md');
    expect(display()).toHaveAttribute('aria-invalid', 'true');
    expect(display()).toHaveAccessibleDescription(/展示方式与产物文件扩展名不匹配/);
    select('summary');
    fireEvent.click(button('检查并发布'));
    expect(display()).toHaveFocus();
    expect(display()).toHaveValue('html');
    expect(await getPublishedAgentCollaboration('reports', 1, root)).toBeNull();
    editPath('report.HTM');
    expect(display()).toHaveAttribute('aria-invalid', 'false');
    editPath('report.pdf');
    expect(display()).toHaveAccessibleDescription(/扩展名不匹配/);
    editPath('../report.html');
    fireEvent.click(button('检查并发布'));
    expect(file()).toHaveFocus();
    expect(file()).toHaveAccessibleDescription(/预览需要安全的产物相对路径/);
    editPath('');
    expect(file()).toHaveAttribute('aria-invalid', 'true');
    expect(display()).toHaveValue('html');
    editPath('report.html');
    await publish();
    expect((await getPublishedAgentCollaboration('reports', 1, root))?.deliveries[0]).toMatchObject({
      artifactDisplay: 'html', artifactPath: 'report.html', requiresHitl: true,
    });
  });

  it('人工验收节点可添加文件，撤销与重做只影响当前节点，普通文件不建议预览', async () => {
    const user = userEvent.setup();
    await mount();
    select('items');
    expect(screen.queryByRole('combobox', { name: '展示方式' })).toBeNull();
    editPath('evidence/result.html');
    expect(file()).toHaveAttribute('aria-invalid', 'true');
    expect(display()).not.toHaveAccessibleDescription(/建议/);
    editPath('result.zip');
    expect(display()).toHaveValue('default');
    expect(display()).not.toHaveAccessibleDescription(/建议/);
    editPath('result.html');
    expect(display()).toHaveAccessibleDescription(/建议.*HTML/);
    await user.selectOptions(display(), 'html');
    fireEvent.click(button('撤销'));
    expect(display()).toHaveValue('default');
    fireEvent.click(button('重做'));
    expect(display()).toHaveValue('html');
    expect(screen.getByLabelText('最大并发数')).toHaveValue('2');
    await save();
    const [saved] = await listAgentCollaborations(root);
    expect(saved?.deliveries[1]).toMatchObject({
      artifactDisplay: 'html', artifactPath: 'result.html', execution: { mode: 'forEach', maxConcurrency: 2 },
    });
    select('source');
    expect(display()).toHaveValue('default');
  });
});
