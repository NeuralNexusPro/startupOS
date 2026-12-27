import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openSupervisorTaskBoard } from '../openSupervisorTaskBoard';
import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

import type { BoardRun, BoardTask, WorkerSessionScope } from '@/services/agent-collaboration/board';

const openWindow = vi.hoisted(() => vi.fn());
const launch = vi.hoisted(() => vi.fn());
vi.mock('@/services/AppWindowManager', () => ({
  AppWindowManager: { getInstance: (): { openComponentWindow: typeof openWindow } => ({ openComponentWindow: openWindow }) },
}));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({
  createCollaborationSession: launch, executeCollaborationSession: launch,
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: (): null => null, ProjectWorkspace: (): null => null }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: (): undefined => undefined, loadFromServer: vi.fn() };
  return { useSettingsStore: (read: (value: typeof settings) => unknown): unknown => read(settings) };
});

const ref = { definitionId: 'drawings', runId: 'run1' };
const agent = { agentId: 'artist', agentType: 'assistant' } as const;
const available = { ...agent, status: 'available', attemptId: 'claim2', sessionId: 'session2' } as const;
const delivery: BoardTask = {
  source: 'standalone', id: 'work1', title: '同名图纸', status: 'running', description: '生成模型',
  sessionId: ref.runId, runId: ref.runId, projectName: '建模', assignedTo: agent.agentId, createdAt: '2026-12-24',
  artifacts: [], dataChanges: [], executionSession: available,
  standalone: { definitionId: ref.definitionId, runRevision: 2, workItemRevision: 1,
    artifactName: '模型', criteria: [], upstream: [], downstream: [] },
};
function run(task: BoardTask, runId = ref.runId): BoardRun {
  return { ...ref, runId, definitionVersion: 1, revision: 2, status: 'running', name: '建模', goal: '三维模型',
    taskTitle: `批次 ${runId}`, createdAt: delivery.createdAt, tasks: [task] };
}
const reply = (body: unknown): Response => new Response(JSON.stringify(body));
function history(scope: WorkerSessionScope, sessionId: string, content: string): Response {
  return reply({
    status: 'available', scope, executionSession: { ...available, sessionId, attemptId: scope.attemptId, itemId: scope.itemId },
    events: [{ type: 'message', role: 'assistant', content, timestamp: 100, sequence: 1 }], truncated: false, nextCursor: 1,
  });
}

interface BoardMock {
  reads: { params: Record<string, string>; signal?: AbortSignal | null }[];
  requests: ReturnType<typeof vi.fn<[string, RequestInit?], Promise<Response>>>;
}
function mockBoard(runs: BoardRun[], read?: (query: WorkerSessionScope) => Response | Promise<Response>): BoardMock {
  const reads: BoardMock['reads'] = [];
  const requests = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname.endsWith('/worker-session')) {
      const params = Object.fromEntries(searchParams);
      reads.push({ params, signal: init?.signal });
      const { definitionId, runId, workItemId, attemptId, itemId } = params;
      if (!definitionId || !runId || !workItemId || !attemptId) {throw new Error('执行定位不完整');}
      return read?.({ definitionId, runId, workItemId, attemptId, itemId }) ?? reply({ status: 'unavailable' });
    }
    if (searchParams.has('view')) {return reply({ data: [] });}
    const runId = searchParams.get('runId');
    const standaloneRuns = runId ? runs.filter(item => item.runId === runId)
      : runs.map(item => ({ ...item, tasks: item.tasks.map(task => ({ ...task, executionSession: undefined })) }));
    return reply({ projects: [], standaloneRuns, taskCount: standaloneRuns.length });
  });
  vi.stubGlobal('fetch', requests);
  return { reads, requests };
}

const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const enter = (): HTMLElement => button('查看执行会话');
const attempts = (): HTMLElement => screen.getByRole('combobox', { name: '历史尝试' });
async function openDetail(): Promise<HTMLElement> {
  const card = await screen.findByRole('button', { name: /同名图纸/ });
  fireEvent.click(card);
  await screen.findByRole('button', { name: '查看执行会话' });
  return card;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ACB.6-C3 在原看板回看执行', () => {
  it.each([[400, 300], [1440, 860]])('在 %i × %i 通过键盘打开、返回和关闭，保留筛选与原卡', async (width, height) => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: (entries: { target: Element; contentRect: { width: number; height: number } }[]) => void) {}
      observe(target: Element): void {this.notify([{ target, contentRect: { width, height } }]);}
      disconnect(): void {}
      unobserve(): void {}
    });
    const user = userEvent.setup();
    const { reads, requests } = mockBoard([run(delivery)], scope => history(scope, available.sessionId, '生成中'));
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    const card = await screen.findByRole('button', { name: /同名图纸/ });
    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: '图纸' } });
    card.focus();
    await user.keyboard('{Enter}');
    expect(button('关闭任务详情')).toHaveFocus();
    expect(screen.queryByLabelText(/历史尝试|子项/)).toBeNull();
    expect(reads).toHaveLength(0);
    await user.tab();
    expect(enter()).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: /同名图纸.*第 1 次执行/ });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await within(dialog).findByText('生成中');
    expect(screen.queryByRole('region', { name: '交付看板' })).toBeNull();
    expect(reads.map(item => item.params)).toEqual([{ ...ref, workItemId: delivery.id, attemptId: 'claim2', after: '0' }]);
    await user.keyboard('{Escape}');
    expect(enter()).toHaveFocus();
    expect(screen.getByLabelText('搜索任务')).toHaveValue('图纸');
    expect(card).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    expect(card).toHaveFocus();
    expect(requests.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('失败后可回看原日志，切换尝试取消未完成的请求，忽略最后返回的旧记录', async () => {
    const late = Promise.withResolvers<Response>();
    const closing = Promise.withResolvers<Response>();
    const task = { ...delivery, status: 'revision' as const,
      executionSession: { ...available, previousAttemptIds: ['claim1'] },
      standalone: { ...delivery.standalone!, failureReason: '构建失败' } };
    const { reads } = mockBoard([run(task)], scope => {
      if (reads.length === 3) {return closing.promise;}
      return scope.attemptId === 'claim2' ? late.promise : history(scope, 'session1', '首次失败记录');
    });
    const { unmount } = render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await openDetail();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('构建失败');
    expect(attempts()).toHaveValue('claim2');
    fireEvent.click(enter());
    const current = screen.getByRole('dialog', { name: /第 2 次执行/ });
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.click(within(current).getByRole('button', { name: /返回/ }));
    expect(enter()).toHaveFocus();
    expect(reads[0]?.signal?.aborted).toBe(true);
    fireEvent.change(attempts(), { target: { value: 'claim1' } });
    fireEvent.click(enter());
    const original = screen.getByRole('dialog', { name: /第 1 次执行/ });
    await within(original).findByText('首次失败记录');
    await act(async () => late.resolve(history({ ...ref, workItemId: delivery.id, attemptId: 'claim2' }, 'session2', '迟到消息')));
    expect(original).not.toHaveTextContent('迟到消息');
    expect(reads.map(item => item.params['attemptId'])).toEqual(['claim2', 'claim1']);
    fireEvent.keyDown(original, { key: 'Escape' });
    expect(attempts()).toHaveValue('claim1');
    fireEvent.click(enter());
    await waitFor(() => expect(reads).toHaveLength(3));
    unmount();
    expect(reads[2]?.signal?.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('会话打开期间任务转入已完成列，返回详情后可聚焦同一张卡', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const runs = [run(delivery)];
    const { reads } = mockBoard(runs, scope => history(scope, 'session2', '原尝试记录'));
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    const initial = await openDetail();
    fireEvent.click(enter());
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('原尝试记录');
    runs[0] = run({ ...delivery, status: 'completed' });
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(initial).not.toBeInTheDocument();
    expect(reads).toHaveLength(1);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(enter()).toHaveFocus();
    fireEvent.keyDown(enter(), { key: 'Escape' });
    expect(within(screen.getByLabelText('已完成任务')).getByRole('button', { name: /同名图纸/ })).toHaveFocus();
  });

  it('刷新与重试不替换正在查看的尝试，撤销授权时移除会话并恢复可用焦点', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const runs = [run(delivery)];
    const { reads } = mockBoard(runs, scope => history(scope, 'session2', '原尝试记录'));
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await openDetail();
    fireEvent.click(enter());
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('原尝试记录');
    runs[0] = run({ ...delivery, executionSession: { ...available, attemptId: 'claim3', status: 'starting',
      previousAttemptIds: ['claim2'], sessionId: undefined } });
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(reads).toHaveLength(1);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(attempts()).toHaveValue('claim2');
    fireEvent.change(attempts(), { target: { value: 'claim3' } });
    expect(enter()).toBeDisabled();
    expect(screen.getByText('正在建立会话')).toBeVisible();
    fireEvent.change(attempts(), { target: { value: 'claim2' } });
    fireEvent.click(enter());
    await screen.findByText('原尝试记录');
    runs[0] = run({ ...delivery, executionSession: undefined });
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('原尝试记录')).toBeNull();
    expect(enter()).toBeDisabled();
    expect(screen.getByRole('region', { name: '执行会话' })).toHaveFocus();
    expect(screen.queryByLabelText('历史尝试')).toBeNull();
    expect(reads).toHaveLength(2);
  });

  it('临时断线保留查看位置，运行拒绝访问后必须重新取得授权才能再打开', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { reads, requests } = mockBoard([run(delivery)], scope => history(scope, 'session2', '原尝试记录'));
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await openDetail();
    fireEvent.click(enter());
    await screen.findByText('原尝试记录');
    requests.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.getByRole('dialog')).toHaveTextContent('原尝试记录');
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(enter()).toBeDisabled();
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(enter()).toBeDisabled();
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(enter()).toBeEnabled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(reads).toHaveLength(1);
  });

  it('认领后在原详情等待确认，换绑同一尝试时不跟随新会话', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const runs = [run({ ...delivery, executionSession: { ...available, status: 'starting', sessionId: undefined } })];
    const { reads } = mockBoard(runs, scope => history(scope, 'session2', '已启动'));
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await openDetail();
    expect(enter()).toBeDisabled();
    runs[0] = run(delivery);
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(enter()).toBeEnabled();
    expect(reads).toHaveLength(0);
    fireEvent.click(enter());
    await screen.findByText('已启动');
    runs[0] = run({ ...delivery, executionSession: { ...available, sessionId: 'other' } });
    await act(async () => {await vi.advanceTimersByTimeAsync(3000);});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('已启动')).toBeNull();
    expect(reads).toHaveLength(1);
  });

  it('主卡快捷入口只请求选中的运行，快速切换同名任务和子项时隔离迟到响应', async () => {
    const late = Promise.withResolvers<Response>();
    const other = { ...delivery, runId: 'run2', sessionId: 'run2', executionSession: { ...available, itemId: 'item2' } };
    const { reads } = mockBoard([run(delivery), run(other, 'run2')], scope =>
      scope.runId === ref.runId ? late.promise : history(scope, 'session2', '第二批记录'));
    render(<SupervisorTaskBoardWindow />);
    fireEvent.click(await screen.findByRole('button', { name: /查看子任务.*run1/ }));
    fireEvent.click(await screen.findByRole('button', { name: '查看执行会话' }));
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(button('关闭任务详情'));
    fireEvent.click(screen.getByRole('button', { name: /查看子任务.*run2/ }));
    fireEvent.click(await screen.findByRole('button', { name: '查看执行会话' }));
    await screen.findByText('第二批记录');
    await act(async () => late.resolve(history({ ...ref, workItemId: delivery.id, attemptId: 'claim2' }, 'session2', '第一批记录')));
    expect(screen.getByRole('dialog')).not.toHaveTextContent('第一批记录');
    expect(reads[1]?.params).toEqual({ ...ref, runId: 'run2', workItemId: delivery.id, itemId: 'item2', attemptId: 'claim2', after: '0' });
  });
});

describe('ACB.6-C4 只使用详情核准的历史绑定', () => {
  it.each<[string, Partial<BoardTask>, string]>([
    ['排队', { status: 'pending', executionSession: undefined }, '尚未开始'],
    ['启动', { executionSession: { ...available, status: 'starting', sessionId: undefined } }, '正在建立会话'],
    ['旧账本无会话', { status: 'completed', executionSession: undefined }, '本次执行记录不可用'],
    ['已清理', { executionSession: { ...available, status: 'unavailable', sessionId: undefined } }, '本次执行记录不可用'],
    ['错配运行', { runId: 'run2' }, '本次执行记录不可用'],
    ['错配 Agent', { assignedTo: 'other' }, '本次执行记录不可用'],
    ['以运行号冒充会话', { executionSession: { ...available, sessionId: ref.runId } }, '本次执行记录不可用'],
  ])('%s 时禁用入口，不启动或回退其他会话', async (_name, change, reason) => {
    const { requests, reads } = mockBoard([run({ ...delivery, ...change })]);
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await openDetail();
    expect(enter()).toBeDisabled();
    expect(screen.getByText(reason)).toBeVisible();
    fireEvent.click(enter());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByLabelText('历史尝试')).toBeNull();
    expect(reads).toEqual([]);
    expect(requests.mock.calls.every(([, init]) => !init?.body)).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('历史运行的已核验单次交付可读，文件随后缺失也不会新建会话', async () => {
    const { reads, requests } = mockBoard([run({ ...delivery, status: 'completed' })],
      scope => reads.length === 1 ? history(scope, available.sessionId, '旧会话记录') : reply({ status: 'unavailable' }));
    render(<SupervisorTaskBoardWindow />);
    fireEvent.click(await screen.findByText('批次 run1'));
    await openDetail();
    fireEvent.click(enter());
    await screen.findByText('旧会话记录');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByLabelText('历史运行')).toHaveValue(JSON.stringify([ref.definitionId, ref.runId]));
    fireEvent.click(enter());
    await within(screen.getByRole('dialog')).findByText(/本次执行记录不可用/);
    expect(screen.queryByText('旧会话记录')).toBeNull();
    expect(reads).toHaveLength(2);
    expect(requests.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('既有窗口登记允许最小尺寸，并保留受信看板入口', () => {
    openSupervisorTaskBoard();
    expect(openWindow).toHaveBeenCalledWith('supervisor-task-board', '任务看板', SupervisorTaskBoardWindow, expect.any(Object),
      expect.objectContaining({ constraints: { minWidth: 400, minHeight: 300 },
        metadata: expect.objectContaining({ entryType: 'supervisor-task-board' }) }));
  });
});
