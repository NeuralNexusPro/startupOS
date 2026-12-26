import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

import type { BoardItem, BoardRun, BoardTask, ItemCommand, ItemHistory } from '@/services/agent-collaboration/board';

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

const ref = { definitionId: 'drawings', runId: 'run-1' };
const workItemId = 'run-1:model';
const agent = { agentId: 'worker', agentType: 'role-agent' };
const itemId = (ordinal: number): string => `item-${String(ordinal).padStart(64, '0')}`;
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const selectIssues = (): void => { fireEvent.change(screen.getByLabelText('筛选批次子项'), { target: { value: 'issues' } }); };
const json = (data: unknown, status = 200): Response => Response.json({ data }, { status });
function row(ordinal: number, status: BoardItem['status']): BoardItem {
  const actions = { failed: 'retryItem', needs_input: 'supplementItem' } as const;
  return {
    itemId: itemId(ordinal), ordinal, displayName: '同名图纸', digest: 'a'.repeat(64), revision: 3,
    status, attemptId: `attempt-${ordinal}`, artifactRefs: [],
    resumeAction: status === 'failed' || status === 'needs_input' ? actions[status] : undefined,
  };
}
function history(item: BoardItem, stopped = false): ItemHistory {
  const { itemId, ordinal, attemptId, resumeAction, revision, status } = item;
  if (!attemptId || !status || status === 'pending') { throw new Error('需要已执行的测试行'); }
  const reasons: Partial<Record<typeof status, string>> = {
    needs_input: '缺少尺寸', failed: '导入失败', unknown: '尚未确认上一次执行是否结束',
  };
  return {
    ...ref, workItemId, itemId, status: 'available', ordinal, attemptId, stopped, itemRevision: revision, itemStatus: status,
    resumeAction: stopped ? undefined : resumeAction,
    attempts: [
      ...(item.previousAttemptIds ?? []).map(id => ({
        attemptId: id, reason: '首次异常', status: 'failed' as const, confirmed: true, resumedBy: 'retryItem' as const,
      })),
      { attemptId, status, confirmed: true, reason: reasons[status] },
    ],
  };
}

function mount(initialItem?: { workItemId: string; itemId: string; attemptId: string }, initialRows?: BoardItem[], display?: 'html'): {
  items: BoardItem[]; open: () => Promise<void>; session: Mock<[Record<string, string>], void>; state: { unconfirmed?: number };
  deliverables: Mock<[unknown], Promise<Response>>; read: Mock<[string], Promise<Response>>; submit: Mock<[ItemCommand], Promise<Response>>;
} {
  const items = Array.from({ length: 7 }, (_, i) => row(i + 1, 'submitted'));
  items[2] = row(3, 'needs_input');
  items[4] = row(5, 'unknown');
  items[6] = { ...row(7, 'failed'), previousAttemptIds: ['original'] };
  if (initialRows) { items.splice(0, items.length, ...initialRows); }
  const task: BoardTask = {
    source: 'standalone', id: workItemId, title: '逐图建模', status: 'running', description: '模型',
    sessionId: ref.runId, runId: ref.runId, projectName: '建模', assignedTo: agent.agentId, createdAt: '2026-12-24',
    artifacts: [], dataChanges: [],
    standalone: { definitionId: ref.definitionId, requestId: 'request', runRevision: 21, workItemRevision: 2,
      artifactDisplay: display, artifactName: '模型', criteria: [], upstream: [], downstream: [], items },
  };
  const run: BoardRun = {
    ...ref, requestId: 'request', definitionVersion: 2, revision: 21, status: 'running', name: '建模',
    goal: '三维模型', taskTitle: '制图', createdAt: task.createdAt, tasks: [task],
  };
  const state: { unconfirmed?: number } = {};
  const session = vi.fn<[Record<string, string>], void>();
  const submit = vi.fn<[ItemCommand], Promise<Response>>();
  const read = vi.fn(async (id: string): Promise<Response> =>
    json(history(items.find(item => item.itemId === id)!, state.unconfirmed !== undefined)));
  const deliverables = vi.fn<[unknown], Promise<Response>>();
  const web = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname.endsWith('/deliverables')) { return deliverables(JSON.parse(String(init?.body))); }
    if (pathname.endsWith('/worker-session')) {
      const { after: _after, ...scope } = Object.fromEntries(searchParams);
      session(scope);
      return Response.json({
        status: 'available', scope,
        executionSession: { ...agent, status: 'available', sessionId: 'old', attemptId: scope['attemptId'], itemId: scope['itemId'] },
        events: [{ type: 'message', role: 'assistant', content: '原始执行记录', timestamp: 100, sequence: 1 }],
        truncated: false, nextCursor: 1,
      });
    }
    if (pathname.endsWith('/runs')) {
      if (init?.method === 'POST') { return submit(JSON.parse(String(init.body))); }
      if (searchParams.get('view') === 'itemHistory') { return read(searchParams.get('itemId')!); }
      return json({
        scope: { kind: 'agent-collaboration', definitionId: ref.definitionId }, runId: ref.runId, definitionVersion: 2,
        revision: run.revision, workItems: [{ id: workItemId, assignedAgentId: agent.agentId,
          agentType: agent.agentType, execution: { mode: 'forEach' } }],
        ...(state.unconfirmed !== undefined ? { stopRequestedAt: new Date().toISOString(), unconfirmedItems: state.unconfirmed } : {}),
      });
    }
    if (searchParams.has('view')) { return json([]); }
    return Response.json({ projects: [], standaloneRuns: [run], taskCount: 1 });
  });
  vi.stubGlobal('fetch', web);
  render(<SupervisorTaskBoardWindow initialRun={ref} initialItem={initialItem} />);
  async function open(): Promise<void> {
    fireEvent.click(await screen.findByRole('button', { name: /逐图建模/ }));
    await screen.findByLabelText('筛选批次子项');
  }
  return { items, submit, read, open, session, state, deliverables };
}

afterEach(() => {
  expect(launch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ACB.11 看板批次详情', () => {
  it('通知直接展开同名项中的第七项，跨页定位且不自动重试', async () => {
    const { submit, read } = mount({ workItemId, itemId: itemId(7), attemptId: 'attempt-7' });
    expect(await screen.findByRole('button', { name: '重试第 7 项' })).toBeVisible();
    expect(read).toHaveBeenCalledWith(itemId(7));
    expect(read).not.toHaveBeenCalledWith(itemId(3));
    expect(submit).not.toHaveBeenCalled();
  });

  it('待补料通知打开原项，只在用户提交后重新派发', async () => {
    const { submit } = mount({ workItemId, itemId: itemId(3), attemptId: 'attempt-3' });
    expect(await screen.findByLabelText('第 3 项补充说明')).toBeVisible();
    expect(button('提交第 3 项补料')).toBeDisabled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('待核对提醒只能打开核对入口，不会直接重试', async () => {
    const { submit } = mount({ workItemId, itemId: itemId(5), attemptId: 'attempt-5' });
    expect(await screen.findByRole('button', { name: '核对第 5 项执行状态' })).toBeVisible();
    expect(screen.queryByRole('button', { name: '重试第 5 项' })).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('核对后仍无退出凭据时说明原因，不能重发', async () => {
    const { submit } = mount({ workItemId, itemId: itemId(5), attemptId: 'attempt-5' });
    submit.mockResolvedValueOnce(json({ ...ref, revision: 22, itemRevision: 3, itemStatus: 'unknown' }));
    fireEvent.click(await screen.findByRole('button', { name: '核对第 5 项执行状态' }));
    expect(await screen.findByText(/已核对，仍缺少执行结束或交付记录/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('旧尝试的通知不打开新尝试或其他待处理项', async () => {
    const { submit, read } = mount({ workItemId, itemId: itemId(7), attemptId: 'original' });
    expect(await screen.findByText(/提醒对应的执行状态已变化/)).toBeVisible();
    expect(read).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('C1 补料只带选中行的尝试和版本，阻止双击，提交后保留行和焦点', async () => {
    const { open, items, submit, read } = mount();
    await open();
    await screen.findByText('缺少尺寸');
    const send = button('提交第 3 项补料');
    expect(send).toBeDisabled();
    fireEvent.change(screen.getByLabelText('第 3 项补充说明'), { target: { value: ' 直径 38 mm ' } });
    fireEvent.change(screen.getByLabelText('第 3 项授权文件引用'), { target: { value: 'drawing-size' } });
    const gate = Promise.withResolvers<Response>();
    submit.mockReturnValue(gate.promise);
    fireEvent.click(send);
    fireEvent.click(send);
    expect(send).toBeDisabled();
    const query = { ...ref, workItemId, itemId: itemId(3) };
    expect(submit.mock.calls).toEqual([[{ ...query, action: 'supplementItem', expectedItemRevision: 3,
      operationId: expect.any(String), attemptId: 'attempt-3', note: '直径 38 mm', reference: 'drawing-size' }]]);
    items[2] = { ...row(3, 'submitted'), revision: 6, previousAttemptIds: ['attempt-3'], attemptId: 'new' };
    await act(async () => gate.resolve(json({ ...query, status: 'queued', revision: 22, itemRevision: 4 })));
    await screen.findByText('已加入队列');
    expect(button(/第 3 项 · 同名图纸.*已提交/)).toHaveFocus();
    expect(read.mock.calls.every(([id]) => id === itemId(3))).toBe(true);
    expect(screen.queryByLabelText('第 3 项补充说明')).toBeNull();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('C2 旧尝试只能查看原会话，返回原行，最新尝试重试冲突后刷新', async () => {
    const { open, items, session, submit } = mount();
    await open();
    selectIssues();
    fireEvent.click(button(/第 7 项 · 同名图纸/));
    let picker = await screen.findByLabelText('第 7 项历史尝试');
    fireEvent.change(picker, { target: { value: 'original' } });
    expect(screen.queryByRole('button', { name: '重试第 7 项' })).toBeNull();
    fireEvent.click(button('查看第 7 项第 1 次执行会话（只读）'));
    await screen.findByText('原始执行记录');
    const transcript = screen.getByRole('region', { name: '公开执行记录' });
    expect(transcript).toHaveTextContent('逐图建模');
    expect(transcript).toHaveTextContent('首次异常');
    expect(transcript).not.toHaveTextContent('导入失败');
    expect(session).toHaveBeenCalledWith({ ...ref, workItemId, itemId: itemId(7), attemptId: 'original' });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(button(/第 7 项 · 同名图纸/)).toHaveFocus();
    expect(picker).toHaveValue('original');
    fireEvent.click(button('刷新状态'));
    picker = await screen.findByLabelText('第 7 项历史尝试');
    expect(picker).toHaveValue('original');
    expect(screen.queryByRole('button', { name: '重试第 7 项' })).toBeNull();
    fireEvent.change(picker, { target: { value: 'attempt-7' } });
    submit.mockImplementation(async () => {
      items[6] = { ...row(7, 'running'), revision: 5, attemptId: 'replacement' };
      return json('PRIVATE', 409);
    });
    const retry = button('重试第 7 项');
    fireEvent.click(retry);
    fireEvent.click(retry);
    await screen.findByText(/任务状态已变化/);
    await waitFor(() => expect(screen.getByLabelText('第 7 项历史尝试')).toHaveValue('replacement'));
    expect(screen.queryByText('PRIVATE')).toBeNull();
    expect(screen.queryByRole('button', { name: '重试第 7 项' })).toBeNull();
    expect(submit.mock.calls).toEqual([[{ ...ref, action: 'retryItem', workItemId, itemId: itemId(7), attemptId: 'attempt-7',
      operationId: expect.any(String), expectedItemRevision: 3 }]]);
  });

  it.each(['failed', 'unknown', 'needs_input'] as const)('执行工具不匹配时保留 %s 历史，隐藏无法执行的单项操作', async status => {
    const item = row(1, status);
    const { open, read, submit } = mount(undefined, [item]);
    read.mockResolvedValue(json({ ...history(item), executorMismatch: true }));
    await open();
    expect(await screen.findByText(/本批次使用了不同的执行工具/)).toBeVisible();
    expect(screen.getByRole('button', { name: /查看第 1 项第 1 次执行会话/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /重试第|核对第|提交第/ })).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('核对遭拒时提示批次权限，不误报为图纸或补料授权问题', async () => {
    const { open, submit } = mount(undefined, [row(1, 'unknown')]);
    submit.mockResolvedValueOnce(json('PRIVATE', 403));
    await open();
    fireEvent.click(await screen.findByRole('button', { name: '核对第 1 项执行状态' }));
    expect(await screen.findByText(/请核对所选批次及运行权限/)).toBeVisible();
    expect(screen.queryByText(/原图及补充资料|PRIVATE/)).toBeNull();
  });

  it('C1 本地路径不发出，拒绝后保留说明；更正授权引用再独立提交', async () => {
    const { open, submit } = mount();
    await open();
    const note = await screen.findByLabelText('第 3 项补充说明');
    const reference = screen.getByLabelText('第 3 项授权文件引用');
    fireEvent.change(note, { target: { value: '保留这份说明' } });
    fireEvent.change(reference, { target: { value: '/tmp/private' } });
    fireEvent.click(button('提交第 3 项补料'));
    await screen.findByText(/请勿填写文件路径/);
    expect(submit).not.toHaveBeenCalled();
    expect(note).toHaveValue('保留这份说明');
    fireEvent.change(reference, { target: { value: 'grant-3' } });
    submit.mockResolvedValueOnce(json('PRIVATE', 403));
    fireEvent.click(button('提交第 3 项补料'));
    await screen.findByText(/无权操作该项/);
    expect(note).toHaveValue('保留这份说明');
    expect(submit).toHaveBeenCalledOnce();
  });

  it('C2 同名子项快速切换，迟到读取和提交不覆盖当前行或占用另一项', async () => {
    const { open, items, submit, read } = mount();
    const slowRead = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(slowRead.promise);
    await open();
    selectIssues();
    fireEvent.click(button(/第 7 项 · 同名图纸/));
    await screen.findByText('导入失败');
    await act(async () => slowRead.resolve(json(history(items[2]!))));
    expect(screen.queryByText('缺少尺寸')).toBeNull();
    const late = Promise.withResolvers<Response>();
    submit.mockReturnValueOnce(late.promise);
    fireEvent.click(button('重试第 7 项'));
    fireEvent.click(button(/第 3 项 · 同名图纸/));
    const input = await screen.findByLabelText('第 3 项补充说明');
    input.focus();
    fireEvent.change(input, { target: { value: '只用于本行' } });
    expect(button('提交第 3 项补料')).toBeEnabled();
    await act(async () => late.resolve(json('PRIVATE', 409)));
    expect(input).toHaveFocus();
    expect(input).toHaveValue('只用于本行');
    expect(screen.queryByText(/任务状态已变化/)).toBeNull();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('C5 断网后先只读查账，无法确认时不重发；未知项仅允许显式核对', async () => {
    const { open, submit, read, items } = mount();
    await open();
    await screen.findByText('缺少尺寸');
    fireEvent.change(screen.getByLabelText('第 3 项授权文件引用'), { target: { value: 'extra' } });
    const check = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(check.promise);
    submit.mockRejectedValueOnce(new Error('PRIVATE'));
    fireEvent.click(button('提交第 3 项补料'));
    await screen.findByText(/操作结果未确认/);
    expect(screen.queryByLabelText('第 3 项补充说明')).toBeNull();
    expect(read.mock.calls).toEqual([[itemId(3)], [itemId(3)]]);
    await act(async () => check.resolve(json({ status: 'unavailable' })));
    await screen.findByText(/本项记录暂不可用/);
    expect(submit).toHaveBeenCalledOnce();
    fireEvent.click(button(/第 5 项 · 同名图纸/));
    await screen.findByText('尚未确认上一次执行是否结束');
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
    submit.mockImplementation(async () => {
      items[4] = { ...row(5, 'failed'), revision: 4 };
      return json({ ...ref, revision: 22, itemRevision: 4, itemStatus: 'failed' });
    });
    fireEvent.click(button('核对第 5 项执行状态'));
    await screen.findByRole('button', { name: '重试第 5 项' });
    expect(submit.mock.calls[1]).toEqual([{ ...ref, workItemId, action: 'reconcile', itemId: itemId(5),
      attemptId: 'attempt-5', expectedItemRevision: 3, operationId: expect.any(String) }]);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('整批取消确认范围，保留未确认数，核实停止前不显示已取消', async () => {
    const { open, submit, state, items } = mount();
    await open();
    await screen.findByText('缺少尺寸');
    fireEvent.click(button('取消整批'));
    expect(screen.getByText(/当前节点共 7 项/)).toBeInTheDocument();
    fireEvent.click(button('继续执行'));
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(button('取消整批'));
    submit.mockImplementation(async () => {
      state.unconfirmed = 1;
      items[2] = { ...row(3, 'needs_input'), resumeAction: undefined };
      return json({ ...ref, revision: 22, stopRequestedAt: new Date().toISOString(), unconfirmedItems: 1 });
    });
    fireEvent.click(button('确认取消整批'));
    await screen.findByText(/仍有 1 项尚未确认退出/);
    expect(button(/逐图建模/)).toHaveTextContent('取消中');
    expect(screen.queryByText(/整批已取消/)).toBeNull();
    expect(screen.queryByRole('button', { name: /提交第 .*补料|重试第/ })).toBeNull();
    state.unconfirmed = 0;
    fireEvent.click(button('刷新状态'));
    await screen.findByText(/整批已取消/);
    expect(button(/逐图建模/)).toHaveTextContent('已取消');
    expect(submit.mock.calls).toEqual([[{ ...ref, action: 'cancel', expectedRunRevision: 21, operationId: expect.any(String) }]]);
  });
});

describe('ACB.10 执行节点进度与原行文件', () => {
  it('C2 只为已选择的当前行查询文件，切换历史或撤权后禁止再用旧授权', async () => {
    const { open, submit, deliverables } = mount(undefined, [
      { ...row(1, 'submitted'), artifactRefs: [`file-${'e'.repeat(64)}`], previousAttemptIds: ['former'] },
      row(3, 'needs_input'),
    ]);
    const expiresAt = Date.now() + 60_000;
    const file = {
      ref: `delivery-${expiresAt}-${'a'.repeat(64)}`, displayName: '零件.txt', digest: 'a'.repeat(64), bytes: 6,
      expiresAt, revision: 3, state: 'candidate', artifactDisplay: 'default',
    };
    const list = (): Response => Response.json({ status: 'available', files: [file] });
    deliverables.mockResolvedValueOnce(list()).mockResolvedValueOnce(list())
      .mockResolvedValueOnce(Response.json({ status: 'unavailable' }, { status: 403 }));
    await open();
    await screen.findByLabelText('第 3 项补充说明');
    expect(deliverables).not.toHaveBeenCalled();
    fireEvent.click(button(/第 1 项 · 同名图纸/));
    expect(await screen.findByRole('button', { name: '下载 零件.txt' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /查看文件|查看页面|查看文档/ })).toBeNull();
    const selector = screen.getByLabelText('第 1 项历史尝试');
    fireEvent.change(selector, { target: { value: 'former' } });
    expect(screen.queryByText('零件.txt')).toBeNull();
    fireEvent.change(selector, { target: { value: 'attempt-1' } });
    fireEvent.click(await screen.findByRole('button', { name: /下载/ }));
    await screen.findByText(/文件已失效/);
    expect(screen.queryByRole('button', { name: /查看文件/ })).toBeNull();
    const query = { ...ref, workItemId, itemId: itemId(1) };
    expect(deliverables.mock.calls.flat()).toEqual([
      { action: 'list', query }, { action: 'list', query },
      { action: 'file', query: { ...query, ref: file.ref, purpose: 'download' } },
    ]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('C2 原行只有显式配置且匹配的文件可看页面，其余只可下载', async () => {
    const { open, deliverables } = mount(undefined, [
      { ...row(1, 'submitted'), artifactRefs: [`file-${'e'.repeat(64)}`, `file-${'d'.repeat(64)}`] },
    ], 'html');
    const expiresAt = Date.now() + 60_000;
    const meta = { digest: 'a'.repeat(64), bytes: 6, expiresAt, revision: 3, state: 'candidate' };
    deliverables.mockResolvedValueOnce(Response.json({ status: 'available', files: [
      { ...meta, ref: `delivery-${expiresAt}-${'a'.repeat(64)}`, displayName: '零件.html', artifactDisplay: 'html' },
      { ...meta, ref: `delivery-${expiresAt}-${'b'.repeat(64)}`, displayName: '模型.bin', artifactDisplay: 'default' },
    ] }));
    await open();
    expect(await screen.findByRole('button', { name: '查看页面 零件.html' })).toBeVisible();
    expect(button('下载 模型.bin')).toBeVisible();
    expect(screen.queryByRole('button', { name: /查看文件/ })).toBeNull();
    expect(deliverables).toHaveBeenCalledOnce();
  });

  it('C1/C4 一轮 20 项跨页且重复刷新不增行，18 交付后等待两个问题项', async () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(index + 1, 'submitted'));
    rows[2] = row(3, 'needs_input');
    rows[6] = row(7, 'failed');
    const { open, submit } = mount(undefined, rows);
    await open();
    await screen.findByLabelText('第 3 项补充说明');
    const seen = new Set<string>();
    for (let page = 1; page <= 4; page++) {
      fireEvent.click(button('刷新状态'));
      await screen.findByLabelText(`第 ${page === 1 ? 3 : 6 * (page - 1) + 1} 项历史尝试`);
      for (const node of screen.getAllByRole('button', { name: /第 \d+ 项 · 同名图纸/ })) {
        seen.add(node.textContent ?? '');
      }
      if (page < 4) { fireEvent.click(button('下一页')); }
    }
    expect(seen.size).toBe(20);
    expect(button(/逐图建模/)).toHaveTextContent('已交付 18');
    expect(button(/逐图建模/)).toHaveTextContent('等待处理 · 1 项失败，1 项待补料');
    expect(submit).not.toHaveBeenCalled();
  });

  it('C4 卡片与详情在只剩问题时显示等待处理，不写账，保留两行各自的操作', async () => {
    const { open, submit } = mount(undefined, [row(1, 'failed'), row(2, 'needs_input')]);
    await open();
    const status = '等待处理 · 1 项失败，1 项待补料';
    expect(button(/逐图建模/)).toHaveTextContent(status);
    expect(screen.getByLabelText('任务详情')).toHaveTextContent(status);
    for (const label of ['总数 2', '已交付 0', '排队 0', '执行中 0', '待补料 1', '失败 1', '待核对 0', '取消 0']) {
      expect(button(/逐图建模/)).toHaveTextContent(label);
      expect(screen.getByLabelText('任务详情')).toHaveTextContent(label);
    }
    expect(await screen.findByRole('button', { name: '重试第 1 项' })).toBeVisible();
    fireEvent.click(button(/第 2 项 · 同名图纸/));
    expect(await screen.findByLabelText('第 2 项补充说明')).toBeVisible();
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['running', '执行中 · 2 项待处理'], ['pending', '排队中 · 2 项待处理'],
    ['unknown', '待核对'], ['canceled', '已取消'],
  ] as const)('C4 %s 优先于等待处理', async (status, expected) => {
    const { open } = mount(undefined, [row(1, 'failed'), row(2, 'needs_input'), row(3, status)]);
    await open();
    expect(button(/逐图建模/)).toHaveTextContent(expected);
    expect(button(/逐图建模/)).not.toHaveTextContent('等待处理');
  });
});
