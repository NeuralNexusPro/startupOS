import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

import type { BoardItem, BoardRun, BoardTask, ItemHistory } from '@/services/agent-collaboration/board';
import type { StandaloneItemAnswer, StandaloneItemLocator, StandaloneItemQuestion } from '@originos/core/modules/collaboration-runtime/facade';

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

const ref = { definitionId: 'notes', runId: 'run' };
const workItemId = 'run:writer';
const agent = { agentId: 'writer', agentType: 'assistant' };
const locator = (n: number): StandaloneItemLocator => ({
  ...ref, workItemId, itemId: `item-${String(n).repeat(64)}`, attemptId: `try-${n}`,
});
const questionId = 'call-1';
const question = (n: number): StandaloneItemQuestion & StandaloneItemLocator & { status: 'available' } => ({
  ...locator(n), status: 'available', type: 'ask_user_question', questionId, question: `第 ${n} 份如何处理？`,
  options: [{ label: '保留', description: '原文' }, { label: '备注', description: '添加说明' }], multiSelect: false,
});
const json = (data: unknown): Response => Response.json({ data });
const accepted = (n: number): Response => json({ ...locator(n), status: 'accepted', questionId });
const empty = (): Response => json({ status: 'unavailable' });
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const tick = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(3000); }); };

function mount(reminder?: number): {
  open: () => Promise<void>; advance: () => void; items: BoardItem[];
  state: { confirmed: boolean; stopped: boolean; newer: boolean; denied: boolean };
  read: Mock<[StandaloneItemLocator, (AbortSignal | null)?], Promise<Response>>;
  send: Mock<[StandaloneItemAnswer], Promise<Response>>; cancel: Mock<[], Promise<Response>>;
} {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const items: BoardItem[] = [1, 2].map(n => ({
    ...locator(n), displayName: '同名便笺', ordinal: n, digest: 'a'.repeat(64), status: 'running',
    previousAttemptIds: ['old'], revision: 3, artifactRefs: [],
  }));
  const task: BoardTask = {
    source: 'standalone', id: workItemId, title: '逐项校对', status: 'running', description: '校对', createdAt: '2026-12-25',
    sessionId: ref.runId, runId: ref.runId, projectName: '便笺', assignedTo: agent.agentId, artifacts: [], dataChanges: [],
    standalone: { definitionId: ref.definitionId, requestId: 'request', runRevision: 21, workItemRevision: 2,
      artifactName: '便笺', criteria: [], upstream: [], downstream: [], items },
  };
  const run: BoardRun = {
    ...ref, requestId: 'request', definitionVersion: 2, revision: 21, status: 'running', name: '校对',
    goal: '校对', taskTitle: '便笺', createdAt: task.createdAt, tasks: [task],
  };
  const state = { confirmed: true, stopped: false, newer: false, denied: false };
  const read = vi.fn(async (query: StandaloneItemLocator, _signal?: AbortSignal | null) =>
    json(question(query.itemId === locator(1).itemId ? 1 : 2)));
  const send = vi.fn<[StandaloneItemAnswer], Promise<Response>>();
  const cancel = vi.fn<[], Promise<Response>>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname.endsWith('/worker-session')) {
      const { after: _after, ...scope } = Object.fromEntries(searchParams);
      return Response.json({
        status: 'available', scope,
        executionSession: { ...agent, status: 'available', sessionId: 'past', attemptId: scope['attemptId'], itemId: scope['itemId'] },
        events: [{ type: 'message', role: 'assistant', content: '旧提问记录', timestamp: 100, sequence: 1 }],
        truncated: false, nextCursor: 1,
      });
    }
    if (pathname.endsWith('/runs')) {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return body.action === 'cancel' ? cancel() : send(body);
      }
      const { view, ...query } = Object.fromEntries(searchParams);
      if (view === 'itemQuestion') { return read(query as StandaloneItemLocator, init?.signal); }
      if (view === 'itemHistory') {
        const { ordinal, itemId, revision, attemptId } = items.find(row => row.itemId === query['itemId'])!;
        return json({
          ...ref, workItemId, itemId, ordinal, attemptId, status: 'available', itemStatus: 'running', stopped: state.stopped,
          itemRevision: revision + Number(state.newer), attempts: [
            { attemptId: 'old', status: 'failed', confirmed: true, resumedBy: 'retryItem' },
            { attemptId: attemptId!, status: 'running', confirmed: state.confirmed },
          ],
        } satisfies ItemHistory);
      }
      return json({
        scope: { kind: 'agent-collaboration', definitionId: ref.definitionId }, runId: ref.runId, definitionVersion: 2,
        revision: run.revision, workItems: [{ id: workItemId, assignedAgentId: agent.agentId,
          agentType: agent.agentType, execution: { mode: 'forEach' } }],
        ...(state.stopped ? { stopRequestedAt: new Date().toISOString(), unconfirmedItems: 1 } : {}),
      });
    }
    if (searchParams.has('view')) { return json([]); }
    if (state.denied) { return new Response(null, { status: 403 }); }
    return Response.json({ projects: [], standaloneRuns: [run], taskCount: 1 });
  });
  render(<SupervisorTaskBoardWindow initialRun={ref} initialItem={reminder ? locator(reminder) : undefined} />);
  async function open(): Promise<void> {
    // The stop count moves the card to the column for pending verification.
    const name = state.stopped ? /逐项校对.*取消中/ : /逐项校对/;
    fireEvent.click(await screen.findByRole('button', { name }));
    await screen.findByLabelText('第 1 项历史尝试');
  }
  const advance = (): void => { task.standalone!.runRevision = ++run.revision; };
  return { open, send, cancel, read, items, state, advance };
}

afterEach(() => {
  expect(launch).not.toHaveBeenCalled();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ACB.8 C8 原行应答', () => {
  it('中断通知跳转到仍占用原会话的指定项，点击继续才发送一次回答', async () => {
    const { read, send } = mount(2);
    read.mockResolvedValue(json({ ...question(2), question: '模型输出达到长度上限',
      options: [{ label: '继续执行', description: '保留进度' }] }));
    send.mockResolvedValueOnce(accepted(2));
    const resume = await screen.findByRole('button', { name: /继续执行 保留进度/ });
    expect(screen.getByLabelText('第 2 项自定义回答')).toBeVisible();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(resume);
    await screen.findByText(/已回答/);
    expect(send.mock.calls).toEqual([[{ ...locator(2), action: 'answerItemQuestion', questionId, answer: '继续执行' }]]);
  });

  it('账本未换版也自动读到提问，单选只发一次，原尝试继续接下一问', async () => {
    const { open, read, send } = mount();
    read.mockResolvedValueOnce(empty());
    await open();
    expect(read.mock.calls[0]?.[0]).toEqual(locator(1));
    expect(screen.queryByText(question(1).question)).toBeNull();
    await tick();
    const row = button(/第 1 项 · 同名便笺/).closest('li')!;
    const panel = within(row).getByRole('group', { name: /第 1 项 · 同名便笺/ });
    expect(panel).toHaveTextContent(question(1).question);
    expect(screen.queryByRole('button', { name: /重试|补料/ })).toBeNull();
    const gate = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(gate.promise);
    const option = button(/保留 原文/);
    fireEvent.click(option);
    fireEvent.click(option);
    await tick();
    expect(send.mock.calls).toEqual([[{ action: 'answerItemQuestion', ...locator(1), questionId, answer: '保留' }]]);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce(json({ ...question(1), questionId: 'call-2', question: '还要哪些内容？', multiSelect: true }));
    await act(async () => gate.resolve(accepted(1)));
    expect(screen.getByText('还要哪些内容？')).toBeVisible();
    fireEvent.click(button(/保留 原文/));
    fireEvent.click(button(/备注 添加说明/));
    expect(send).toHaveBeenCalledOnce();
    send.mockResolvedValueOnce(json({ ...locator(1), status: 'accepted', questionId: 'call-2' }));
    read.mockResolvedValueOnce(empty());
    fireEvent.click(button(/确认选择.*2/));
    await screen.findByText(/已回答/);
    expect(send.mock.calls[1]).toEqual([{ action: 'answerItemQuestion', ...locator(1), questionId: 'call-2', answer: '保留、备注' }]);
    expect(screen.queryByText('还要哪些内容？')).toBeNull();
  });

  it('同名同号的两项互不占用，迟到回执不改变另一项的自定义回答', async () => {
    const { open, send, read } = mount();
    const gate = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(gate.promise);
    await open();
    fireEvent.click(await screen.findByRole('button', { name: /保留 原文/ }));
    fireEvent.click(button(/第 2 项 · 同名便笺/));
    const input = await screen.findByLabelText('第 2 项自定义回答');
    expect(input).toHaveAttribute('maxlength', '4000');
    fireEvent.change(input, { target: { value: '  ' } });
    expect(button('提交回答')).toBeDisabled();
    fireEvent.change(input, { target: { value: '  只修改第二份  ' } });
    input.focus();
    await act(async () => gate.resolve(accepted(1)));
    await tick();
    expect(input).toHaveFocus();
    expect(input).toHaveValue('  只修改第二份  ');
    expect(screen.queryByText(/已回答/)).toBeNull();
    read.mockResolvedValueOnce(empty());
    send.mockResolvedValueOnce(accepted(2));
    fireEvent.click(button('提交回答'));
    await screen.findByText(/已回答/);
    expect(send.mock.calls[1]).toEqual([{ action: 'answerItemQuestion', ...locator(2), questionId, answer: '只修改第二份' }]);
  });

  it('桌面原行只从专用桥接收问题，应答过期后丢弃正在返回的旧问题', async () => {
    const { open, send, read } = mount();
    const gate = Promise.withResolvers<unknown>();
    const dispatch = vi.fn(async ({ action }: { action: string }): Promise<unknown> => {
      if (action === 'launchable') { return { status: 'launchable', data: [] }; }
      if (action === 'itemHistory') {
        return { ...locator(1), status: 'available', ordinal: 1, itemRevision: 3, itemStatus: 'running', stopped: false,
          attempts: [{ attemptId: 'try-1', status: 'running', confirmed: true }] };
      }
      if (action === 'itemQuestion') { return question(1); }
      return { status: 'unavailable' };
    });
    vi.stubGlobal('electron', { collaboration: { dispatchStandaloneBatch: dispatch } });
    await open();
    await screen.findByText(question(1).question);
    dispatch.mockReturnValueOnce(gate.promise);
    await tick();
    fireEvent.click(button(/保留 原文/));
    await screen.findByText(/问题已失效/);
    await act(async () => gate.resolve(question(1)));
    expect(screen.queryByLabelText(/自定义回答/)).toBeNull();
    expect(dispatch).toHaveBeenCalledWith({ action: 'itemQuestion', ...locator(1) });
    expect(dispatch).toHaveBeenCalledWith({ action: 'answerItemQuestion', ...locator(1), questionId, answer: '保留' });
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('切换旧尝试、查看只读会话与关闭详情都清除问题并停止查询', async () => {
    const { open, read, send } = mount();
    await open();
    await screen.findByText(question(1).question);
    const select = screen.getByLabelText('第 1 项历史尝试');
    fireEvent.change(select, { target: { value: 'old' } });
    await tick();
    expect(screen.queryByText(question(1).question)).toBeNull();
    expect(read).toHaveBeenCalledOnce();
    fireEvent.change(select, { target: { value: 'try-1' } });
    await screen.findByText(question(1).question);
    fireEvent.click(button('查看第 1 项第 2 次执行会话（只读）'));
    await screen.findByText('旧提问记录');
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(question(1).question)).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await screen.findByText(question(1).question);
    fireEvent.click(button('关闭任务详情'));
    await tick();
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(question(1).question)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['stopped', 'newer', 'unconfirmed'] as const)('拒绝未确认、已取消或过期版本 %s', async condition => {
    const { open, state, read } = mount();
    if (condition === 'unconfirmed') { state.confirmed = false; }
    else { state[condition] = true; }
    await open();
    await tick();
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(/自定义回答/)).toBeNull();
  });

  it('确认只推进运行版本时重新核对当前尝试，其他项交付不丢失本项草稿', async () => {
    const { open, state, items, read, advance } = mount();
    state.confirmed = false;
    await open();
    expect(read).not.toHaveBeenCalled();
    state.confirmed = true;
    advance();
    await tick();
    const input = await screen.findByLabelText('第 1 项自定义回答');
    fireEvent.change(input, { target: { value: '仅本项' } });
    items[1] = { ...items[1]!, status: 'submitted', revision: 4 };
    advance();
    await tick();
    expect(screen.getByLabelText('第 1 项自定义回答')).toHaveValue('仅本项');
    expect(button(/第 2 项 · 同名便笺.*已提交/)).toBeVisible();
  });

  it('旧尝试的慢查询不能覆盖换版后的新问题，撤权后清除新问题', async () => {
    const { open, read, items, state } = mount();
    const gate = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(gate.promise);
    await open();
    items[0] = { ...items[0]!, revision: 4, attemptId: 'new' };
    read.mockResolvedValueOnce(json({ ...question(1), attemptId: 'new', question: '新尝试' }));
    await tick();
    await screen.findByText('新尝试');
    expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => gate.resolve(json(question(1))));
    expect(screen.queryByText(question(1).question)).toBeNull();
    state.denied = true;
    await tick();
    expect(screen.queryByText('新尝试')).toBeNull();
    expect(screen.queryByLabelText(/自定义回答/)).toBeNull();
  });

  it('整批取消立即收起答题，不能根据迟到查询恢复或补料', async () => {
    const { open, read, cancel, send, state } = mount();
    await open();
    await screen.findByText(question(1).question);
    const gate = Promise.withResolvers<Response>();
    const stop = Promise.withResolvers<Response>();
    read.mockReturnValueOnce(gate.promise);
    cancel.mockReturnValueOnce(stop.promise);
    await tick();
    fireEvent.click(button('取消整批'));
    fireEvent.click(button('确认取消整批'));
    expect(screen.queryByText(question(1).question)).toBeNull();
    state.stopped = true;
    await act(async () => {
      gate.resolve(json(question(1)));
      stop.resolve(json({ ...ref, revision: 22, stopRequestedAt: new Date().toISOString(), unconfirmedItems: 1 }));
    });
    await screen.findByText(/尚未确认退出/);
    await tick();
    expect(screen.queryByRole('button', { name: /提交回答|补料|重试/ })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('应答未确认时只允许刷新核对，轮询与手动刷新都不自动重发', async () => {
    const { open, read, send } = mount();
    send.mockRejectedValueOnce(new Error('PRIVATE'));
    await open();
    fireEvent.click(await screen.findByRole('button', { name: /保留 原文/ }));
    await screen.findByText(/回答.*未确认/);
    await tick();
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
    expect(screen.queryByRole('button', { name: /提交回答|保留 原文/ })).toBeNull();
    read.mockResolvedValueOnce(empty());
    fireEvent.click(button('刷新状态'));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledOnce();
  });

  it('窄屏可用键盘回答，定时读取发现问题不可用后移除所有应答控件', async () => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private notify: (entries: { target: Element; contentRect: { width: number; height: number } }[]) => void) {}
      observe(target: Element): void { this.notify([{ target, contentRect: { width: 400, height: 300 } }]); }
      disconnect(): void {}
      unobserve(): void {}
    });
    const user = userEvent.setup();
    const { open, read, send } = mount();
    const long = 'a'.repeat(256);
    read.mockResolvedValueOnce(json({ ...question(1), question: long, options: [] }));
    await open();
    expect(await screen.findByText(long)).toBeVisible();
    const input = screen.getByLabelText('第 1 项自定义回答');
    input.focus();
    await user.keyboard('键盘回答');
    await user.tab();
    expect(button('提交回答')).toHaveFocus();
    send.mockResolvedValueOnce(accepted(1));
    await user.keyboard('{Enter}');
    await screen.findByText(/已回答/);
    expect(screen.queryByText(question(1).question)).toBeNull();
    expect(send.mock.calls[0]?.[0].answer).toBe('键盘回答');
    read.mockResolvedValueOnce(json({ ...question(1), questionId: 'next' }));
    await tick();
    expect(screen.getByText(question(1).question)).toBeVisible();
    read.mockResolvedValueOnce(empty());
    await tick();
    expect(screen.queryByLabelText(/自定义回答/)).toBeNull();
    expect(screen.queryByText(/已回答/)).toBeNull();
  });
});
