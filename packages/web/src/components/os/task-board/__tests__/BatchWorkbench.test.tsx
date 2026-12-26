import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

import type { BoardRun, BoardTask } from '@/services/agent-collaboration/board';
import type { StandaloneDeliverable } from '@originos/core/modules/collaboration-runtime/facade';

const launch = vi.hoisted(() => vi.fn());
vi.mock('@/services/AppWindowManager', () => ({
  AppWindowManager: { getInstance: (): { openComponentWindow: typeof launch } => ({ openComponentWindow: launch }) },
}));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({
  createCollaborationSession: launch, executeCollaborationSession: launch,
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: (): null => null, ProjectWorkspace: (): null => null }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: (): undefined => undefined, loadFromServer: vi.fn() };
  return { useSettingsStore: (read: (value: typeof settings) => unknown): unknown => read(settings) };
});

const ref = { definitionId: 'flow', runId: 'run' };
const parentId = 'parent';
const items = Array.from({ length: 20 }, (_, index) => ({
  itemId: `item-${  String(index + 1).padStart(64, '0')}`, ordinal: index + 1, displayName: '输入',
  revision: 0, status: 'pending' as const, reviewState: 'not_ready', artifactRefs: [], artifacts: [],
}));
const standalone = { definitionId: ref.definitionId, runRevision: 4, workItemRevision: 1, artifactName: '结果', criteria: [], upstream: [], downstream: [] };
const task: BoardTask = {
  source: 'standalone', id: 'observer', status: 'planned', title: '整理结果', description: '核对',
  sessionId: ref.runId, runId: ref.runId, projectName: '批量任务', assignedTo: 'reporter', createdAt: '2026-12-24',
  dependsOn: [parentId], artifacts: [], dataChanges: [], standalone,
};
const parent: BoardTask = {
  ...task, id: parentId, status: 'running', title: '逐项处理', assignedTo: 'author', dependsOn: [],
  standalone: { ...standalone, items: items.map(item => ({ ...item, digest: 'a'.repeat(64) })) },
};
const entry = /打开批次工作台/;
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const tick = async (ms = 0): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const files = vi.fn<[unknown, RequestInit], Promise<Response>>();
const board = vi.fn<[string, RequestInit], Promise<Response>>();

function expectBoardReadsOnly(): void {
  for (const [url, init] of board.mock.calls) {
    expect(['/api/collaboration/task-board', '/api/agent-collaborations']).toContain(url.split('?')[0]);
    expect(init?.method ?? 'GET').toBe('GET');
  }
}

async function detail(observer = task, upstream = parent): Promise<BoardRun> {
  const run: BoardRun = { ...ref, definitionVersion: 1, revision: 4, status: 'running', createdAt: task.createdAt,
    name: '批量任务', goal: '处理清单', tasks: [upstream, observer] };
  board.mockImplementation(async () => Response.json({ projects: [], standaloneRuns: [run], taskCount: 2 }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/deliverables')) { return files(JSON.parse(String(init.body)), init); }
    return board(url, init);
  });
  vi.useFakeTimers();
  render(<SupervisorTaskBoardWindow initialRun={ref} />);
  await tick();
  fireEvent.click(button(/整理结果/));
  expectBoardReadsOnly();
  return run;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('ACB.10 任务看板与审批', () => {
  it.each([{ dependsOn: [parent.id] }, { dependsOn: [] }, { dependsOn: ['unrelated'] }])('C1 不从上游连线推断工作台 %o', async patch => {
    await detail({ ...task, ...patch });
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('等待上游');
    expect(files).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
  });

  it('C8 审批证据在打开时冻结，更新时保留意见', async () => {
    const run = await detail({ ...task, status: 'waiting_hitl', output: '证据甲', acceptance: {
      mode: 'user', question: '人工核对', approverRole: 'user', approverName: '审批人',
      requestId: 'approval', attemptId: 'attempt-1', leaseEpoch: 1, options: ['approve', 'reject', 'edit'],
    } });
    const text = screen.getByLabelText('其他处理意见');
    fireEvent.change(text, { target: { value: '保留这条意见' } });
    run.tasks[1] = { ...run.tasks[1]!, output: '证据乙', dependsOn: [], standalone: { ...standalone, workItemRevision: 2 } };
    await tick(3000);
    expect(screen.queryByTitle('批次进度')).toBeNull();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('证据甲');
    expect(screen.getByLabelText('任务详情')).not.toHaveTextContent('证据乙');
    expect(screen.getByText(/结果已更新/)).toBeVisible();
    expect(text).toHaveValue('保留这条意见');
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });
});

const report = (total: number): string => `<!doctype html><html><head><style>h1{color:teal}</style></head>
  <body><h1>已交付 ${total} 项</h1><table><tr><td>助手生成的报告</td></tr></table></body></html>`;
const delivery = { ...standalone, hasFileDelivery: true, artifactDisplay: 'html' } as const;
const submitted: BoardTask = { ...task, standalone: delivery, status: 'completed', output: '交付说明' };
const queryFile = { ...ref, workItemId: task.id };
function metadata(
  body: string, state: StandaloneDeliverable['state'] = 'accepted', artifactDisplay: StandaloneDeliverable['artifactDisplay'] = 'html',
): StandaloneDeliverable {
  const expiresAt = Date.now() + 60_000;
  const file = { expiresAt, ref: `delivery-${expiresAt}-${'a'.repeat(64)}`, displayName: 'report.html',
    revision: 1, state, artifactDisplay, bytes: new TextEncoder().encode(body).length, digest: 'b'.repeat(64) };
  return file;
}
const binary = (text: string): Response => new Response(new TextEncoder().encode(text), {
  headers: { 'content-type': 'application/octet-stream' },
});

describe('ACB.10 交付任务', () => {
  it('C4/C8 人工验收优先于行汇总，不给逐项父任务生成额外文件入口', async () => {
    await detail(task, { ...parent, status: 'waiting_hitl', standalone: { ...delivery,
      items: parent.standalone!.items!.map(row => ({ ...row, status: 'submitted' })) } });
    fireEvent.click(button('关闭任务详情'));
    const card = button(/逐项处理/);
    expect(card).toHaveTextContent('已生成，待验收');
    fireEvent.click(card);
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('已生成，待验收');
    expect(files).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it('C3 断线保留进度，重连后过期版本不能覆盖最新计数', async () => {
    const run = await detail();
    fireEvent.click(button('关闭任务详情'));
    board.mockRejectedValueOnce(new Error('offline'));
    await tick(3000);
    expect(screen.getByText(/正在重新连接.*上次更新/)).toBeVisible();
    expect(button(/逐项处理/)).toHaveTextContent('排队 20');
    const updated = { ...run, revision: 6, tasks: [{ ...parent, standalone: { ...parent.standalone!,
      items: parent.standalone!.items!.map(row => ({ ...row, status: 'submitted' })) } }, task] };
    board.mockResolvedValueOnce(Response.json({ projects: [], standaloneRuns: [updated], taskCount: 2 }));
    await tick(3000);
    expect(button(/逐项处理/)).toHaveTextContent('已交付 20');
    await tick(3000);
    expect(button(/逐项处理/)).toHaveTextContent('已交付 20');
    expect(launch).not.toHaveBeenCalled();
  });

  it('C1/C9 等待上游时不查询、不创建会话或工作台，真实交付到达才提供入口', async () => {
    const file = metadata(report(20));
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }));
    const run = await detail({ ...task, standalone: delivery });
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('等待交付');
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
    expect(files).not.toHaveBeenCalled();
    run.tasks[1] = submitted;
    await tick(3000);
    expect(button('查看页面')).toBeVisible();
    expect(files).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([1, 20])('C9 单次及汇总报告按需查看、返回并重新授权下载，交付项数 %i', async total => {
    const html = report(total);
    const file = metadata(html);
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }))
      .mockResolvedValueOnce(binary(html)).mockResolvedValueOnce(binary(html));
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL = vi.fn(() => 'blob:authorized');
      static override revokeObjectURL = vi.fn();
    });
    await detail({ ...submitted, dependsOn: total === 1 ? [] : [parent.id] });
    await tick(9000);
    const section = within(screen.getByLabelText('交付物'));
    const show = section.getByRole('button', { name: '查看页面' });
    expect(files.mock.calls.map(([command]) => command)).toEqual([{ action: 'list', query: queryFile }]);
    expect(screen.queryByTitle('report.html')).toBeNull();
    fireEvent.click(show);
    await tick();
    expect(screen.getByTitle('report.html')).toHaveAttribute('sandbox', '');
    expect(screen.getByTitle('report.html').getAttribute('srcdoc')).toContain(`已交付 ${total} 项`);
    expect(button('返回任务详情')).toHaveFocus();
    fireEvent.keyDown(button('返回任务详情'), { key: 'Escape' });
    expect(show).toHaveFocus();
    fireEvent.click(section.getByRole('button', { name: /下载/ }));
    await tick();
    expect(save).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:authorized');
    expect(files.mock.calls.slice(1).map(([command]) => command)).toEqual(['preview', 'download'].map(purpose =>
      ({ action: 'file', query: { ...queryFile, ref: file.ref, purpose } })));
    expectBoardReadsOnly();
    expect(launch).not.toHaveBeenCalled();
  });

  it('C8/C10 待审报告须显式标记，换版后保留原说明并关闭报告，不能打开新版本', async () => {
    const html = report(20);
    const file = metadata(html, 'pending_hitl');
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] })).mockResolvedValueOnce(binary(html));
    const run = await detail({ ...submitted, status: 'waiting_hitl', acceptance: {
      mode: 'user', question: '人工核对', approverRole: 'user', approverName: '审批人',
      requestId: 'approval', attemptId: 'attempt-1', leaseEpoch: 1, options: ['approve', 'reject', 'edit'],
    } });
    await tick();
    expect(screen.getByLabelText('交付物')).toHaveTextContent('待验收');
    fireEvent.click(button('查看页面'));
    await tick();
    expect(screen.getByRole('dialog')).toHaveTextContent('待验收');
    run.tasks[1] = { ...run.tasks[1]!, output: '新版说明', standalone: { ...delivery, workItemRevision: 2 } };
    await tick(3000);
    expect(screen.queryByTitle('report.html')).toBeNull();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('交付说明');
    expect(screen.getByLabelText('任务详情')).not.toHaveTextContent('新版说明');
    expect(screen.queryByRole('button', { name: '查看页面' })).toBeNull();
    expect(files.mock.calls.slice(2).every(([command]) => (command as { action: string }).action === 'list')).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it('C9 不按后缀猜测展示方式，旧文件只允许下载，非文件任务不查清单', async () => {
    const file = { ...metadata('旧版', 'accepted', 'default'), displayName: '报告.md' };
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }));
    await detail({ ...submitted, standalone: { ...delivery, artifactDisplay: undefined } });
    await tick();
    expect(button(/下载/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /查看页面|查看文档|预览/ })).toBeNull();
    expect(files).toHaveBeenCalledOnce();
  });

  it('C9 只有展示配置但不是正式文件交付时不申请文件权限', async () => {
    await detail({ ...submitted, standalone: { ...standalone, artifactDisplay: 'html' } });
    await tick();
    expect(files).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '查看页面' })).toBeNull();
  });

  it('C11 文件任务的说明不得加载远程资源或直接解释网页源码', async () => {
    const output = '交付说明 ![图](https://blocked.invalid/leak.png) [查看](https://blocked.invalid)';
    files.mockResolvedValueOnce(Response.json({ status: 'unavailable' }));
    await detail({ ...submitted, output });
    await tick();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('交付说明');
    expect(screen.getByLabelText('任务详情').querySelector('img,iframe,a')).toBeNull();
  });

  it('C10 详情关闭时放弃迟到的下载结果', async () => {
    const late = Promise.withResolvers<Response>();
    const file = metadata(report(1));
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] })).mockReturnValueOnce(late.promise);
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await detail(submitted);
    await tick();
    fireEvent.click(button(/下载/));
    fireEvent.click(button('关闭任务详情'));
    expect(files.mock.calls[1]?.[1].signal?.aborted).toBe(true);
    late.resolve(binary(report(1)));
    await tick();
    expect(save).not.toHaveBeenCalled();
  });
});
