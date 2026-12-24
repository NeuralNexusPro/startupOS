import { StrictMode } from 'react';

import { assistantTurnRef, assistantWindowFailure } from '@originos/core/lib/integrations/electron';
import { launchEntry } from '@originos/core/lib/integrations/electron/services/misc';
import { SessionManager } from '@originos/core/lib/integrations/pi-agent/hooks';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AppWindowManager } from '@/services/AppWindowManager';
import { useAppWindowStore } from '@/store/appWindowStore';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';
import useDockStore from '@/store/dockStore';

import { AppWindowContainer } from '../../window/AppWindowContainer';
import AgentDialogContent from '../AgentDialogContent';
import { assistantHost, historyItem, task } from './assistant-window-host';

import type { SessionPresentationActionInput } from '@originos/core/lib/features/agent/presentation';

vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({
  getUserConfig: vi.fn(async () => ({ success: true, data: {} })), launchEntry: vi.fn(),
}));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: vi.fn(async () => ({ success: true, data: { content: '## 欢迎语\n\n准备好了' } })),
  destroyAgentSession: vi.fn(), consolidateMemory: vi.fn(),
}));
// The renderer is an in-app window. Use the controllable V1 bridge for the transport only.
vi.mock('@originos/core/lib/integrations/electron', async original => ({
  ...await original<typeof import('@originos/core/lib/integrations/electron')>(), isElectron: (): boolean => false,
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: (): null => null }));
vi.mock('@/components/os/EntryExportButton', () => ({ EntryExportButton: (): null => null }));
vi.mock('@/services/ViewReconcilerAdapter', () => ({ viewReconcilerAdapter: {} }));

const id = 'agent-dialog-planner';
const windows = AppWindowManager.getInstance();
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const input = (): HTMLElement => screen.getByRole('textbox', { name: '消息' });
const row = (name: string): HTMLElement => within(screen.getByRole('navigation')).getByRole('button', { name: new RegExp(`^${  name}`) });
const click = async (element: HTMLElement): Promise<void> => act(async () => { fireEvent.click(element); });
const send = async (text = '你好'): Promise<void> => {
  fireEvent.change(input(), { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }); });
};

let host: ReturnType<typeof assistantHost>;
let onClose: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('innerWidth', 1300);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, window.innerWidth, 300));
  host = assistantHost([historyItem('A'), historyItem('B'), historyItem('C')]);
  onClose = vi.fn();
  useAppWindowStore.setState({ windows: {}, windowOrder: [], focusedWindowId: null });
  useDockStore.setState({ apps: [] });
});

afterEach(async () => {
  cleanup();
  await Promise.resolve();
  expect(host.streams.size).toBe(0);
  expect(host.watches.size).toBe(0);
  useConversationWorkbenchStore.getState().resetAll();
  localStorage.clear();
  Reflect.deleteProperty(Element.prototype, 'scrollTo');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(ready = true): Promise<void> {
  windows.openComponentWindow(id, '规划师', AgentDialogContent,
    { agentId: 'planner', agentName: '规划师', agentType: 'assistant' }, {
      metadata: { entryType: 'agent', entryId: 'planner', projectId: 'planner' },
      position: { width: window.innerWidth, height: 300 }, onClose,
    });
  useDockStore.setState({ apps: [{
    id, windowId: id, isPinned: false, name: '规划师', index: 0, isRunning: true, icon: 'P', iconType: 'emoji',
  }] });
  await act(async () => { render(<StrictMode><AppWindowContainer /></StrictMode>); });
  if (ready) {
    expect(input()).toBeEnabled();
  }
  expect(launchEntry).not.toHaveBeenCalled();
}

it.each(['A', 'B'])('T01/T03 concurrent identical prompts, %s settles first, unread clears only after display', async first => {
  await mount();
  await send();
  await click(row('B'));
  await send();
  const turns = host.requests('send');
  expect(turns.map(t => [t.sessionId, t.content])).toEqual([['A', '你好'], ['B', '你好']]);
  expect(host.streams.size).toBe(2);
  expect(row('A')).toHaveTextContent('运行中');
  expect(row('B')).toHaveTextContent('运行中');
  for (const turn of first === 'A' ? turns : [...turns].reverse()) {
    await act(async () => host.finish(turn, `${turn.sessionId  } 的结果`));
  }
  expect(row('A')).toHaveTextContent('未读');
  expect(screen.queryByText('A 的结果')).toBeNull();
  expect(screen.getByText('B 的结果')).toBeVisible();
  await click(row('A'));
  expect(screen.getAllByText('你好')).toHaveLength(1);
  expect(screen.getAllByText('A 的结果')).toHaveLength(1);
  expect(screen.getByText('准备好了')).toBeVisible();
  expect(row('A')).not.toHaveTextContent('未读');
  expect(host.requests('send')).toHaveLength(2);
  expect(host.requests('restore')).toHaveLength(2);
  expect(host.requests('issue')).toHaveLength(1);
});

it.each(['first token', 'partial reply', 'tool'])('T02/T05 keeps the stream at %s through new/minimize and stops only its captured turn', async phase => {
  await mount();
  await send();
  const a = host.requests('send')[0]!;
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(host.requests('send')).toHaveLength(1);
  if (phase !== 'first token') {
    act(() => host.emit(a, { type: 'assistant_message', data: { content: '一半' } }));
  }
  if (phase === 'tool') {
    act(() => host.emit(a, { type: 'tool_start', data: { toolCallId: '1', toolName: 'read_file' } }));
  }
  expect(button('删除会话 A')).toBeDisabled();
  expect(button('删除会话 A')).toHaveAttribute('title', '请先停止会话并等待保存完成');
  await click(button('新建会话'));
  expect(host.requests('create')).toHaveLength(1);
  expect(host.requests('create')[0]).toMatchObject({ projectName: '规划师' });
  expect(host.requests('create')[0]).not.toHaveProperty('systemPrompt');
  await send('另一轮');
  await click(button('Minimize'));
  expect(windows.getWindow(id)?.state).toBe('minimized');
  expect(host.streams.size).toBe(2);
  act(() => windows.focusWindow(id));
  await click(row('A'));
  expect(host.requests('restore')).toHaveLength(1);
  expect(host.requests('send')).toHaveLength(2);
  if (phase !== 'first token') {
    expect(screen.getByText('一半')).toBeVisible();
  }
  if (phase === 'tool') {
    expect(screen.getByText('读取文件')).toBeVisible();
  }
  expect(host.requests('stop')).toHaveLength(0);
  expect(input()).toBeDisabled();
  const user = userEvent.setup();
  button('停止生成').focus();
  await user.keyboard('{Enter}');
  expect(host.requests('stop')).toHaveLength(1);
  expect(host.requests('stop')[0]?.target).toEqual(assistantTurnRef(a));
  expect(screen.getByText(/（已停止）/)).toBeVisible();
  await send('下一轮');
  act(() => host.finish(a, '过期内容'));
  expect(screen.queryByText('过期内容')).toBeNull();
  expect(host.requests('send')).toHaveLength(3);
  expect(host.streams.size).toBe(2);
});

it('T03 shows a background preview and tool question only in its owner, keeps draft and routes answer', async () => {
  await mount();
  await send();
  const turn = host.requests('send')[0]!;
  await click(row('B'));
  input().focus();
  fireEvent.change(input(), { target: { value: 'B 草稿' } });
  const tool = { toolCallId: 'view-1', toolName: 'render_report' };
  const presentationAction: SessionPresentationActionInput = {
    version: '1.0', target: 'originos-conversation-sidebar', action: 'open', actionId: 'preview',
    source: { ...tool, sessionId: 'A' },
    view: { kind: 'artifact', viewId: 'result', url: '/workspace', title: '成果', artifact: { artifactId: '1', mediaType: 'text/html' } },
  };
  const args = { question: '选择方案', options: [{ label: '采用甲' }] };
  act(() => host.emit(turn, { type: 'tool_start', data: tool },
    { type: 'tool_end', data: { ...tool, result: { presentationAction } } },
    { type: 'tool_start', data: { toolCallId: 'ask', toolName: 'ask_user_question', args } },
    { type: 'status', data: { ...assistantTurnRef(turn), kind: 'chat', state: 'waiting_user', saved: false } }));
  expect(row('A')).toHaveTextContent('待答');
  expect(input()).toHaveFocus();
  expect(screen.queryByText('选择方案')).toBeNull();
  expect(screen.queryByRole('complementary')).toBeNull();
  await click(row('A'));
  expect(screen.getByRole('complementary')).toHaveTextContent('成果');
  await click(button('采用甲'));
  expect(host.requests('answer')[0]).toMatchObject({ target: assistantTurnRef(turn), toolCallId: 'ask' });
  await click(row('B'));
  expect(input()).toHaveValue('B 草稿');
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(host.requests('send')).toHaveLength(1);
});

it('T03/T04 retains unread and live updates on failed selection, lets C overtake B, deletes without restore', async () => {
  await mount();
  await send();
  const turn = host.requests('send')[0]!;
  const slow = Promise.withResolvers<unknown>();
  host.hooks.set('restore', request => {
    if (request.op !== 'restore') {
      return;
    }
    if (request.sessionId === 'B') {
      return slow.promise;
    }
    return host.result(request, {
      contractVersion: 1, sessionId: 'C', projectContext: { projectId: 'planner', entryType: 'agent', entryId: 'planner' },
      messages: [{ role: 'user', content: '历史记录', stopped: true }], runtime: { restored: true, resumable: true },
    });
  });
  const before = performance.now();
  fireEvent.click(row('B'));
  expect(screen.getByText('切换中')).toBeVisible();
  const feedback = performance.now() - before;
  console.info('T04 切换反馈（ms）', Math.round(feedback));
  expect(feedback).toBeLessThan(500);
  expect(input()).toBeDisabled();
  expect(button('删除会话 C')).toBeDisabled();
  await waitFor(() => expect(host.requests('restore').at(-1)?.sessionId).toBe('B'));
  await click(row('C'));
  expect(screen.getByText(/历史记录/)).toHaveTextContent('已停止');
  await act(async () => slow.resolve(assistantWindowFailure('CORRUPT_SESSION')));
  expect(screen.queryByText('会话记录无效')).toBeNull();
  await act(async () => host.finish(turn, '已完成 A'));
  host.hooks.set('select', () => assistantWindowFailure('WINDOW_CONFLICT'));
  await click(row('A'));
  expect(screen.getByText('会话已由其他窗口管理')).toBeVisible();
  expect(row('A')).toHaveTextContent('未读');
  expect(row('C')).toHaveAttribute('aria-current');
  host.hooks.delete('select');
  await click(row('A'));
  expect(screen.getByText('已完成 A')).toBeVisible();
  expect(row('A')).not.toHaveTextContent('未读');
  await click(button('删除会话 B'));
  expect(host.requests('delete')).toHaveLength(1);
  expect(host.requests('restore')).toHaveLength(3);
});

it('T03/T05 keeps task progress, draft, controlled replies, and failures scoped to the selected session', async () => {
  await mount();
  await click(button('创建任务'));
  fireEvent.change(screen.getByLabelText('标题'), { target: { value: '未提交的任务' } });
  await click(row('B'));
  expect(screen.queryByLabelText('标题')).toBeNull();
  act(() => host.notify(task('B', { status: 'running', taskId: 'task-1', expectedRevision: 1 })));
  expect(input()).toBeDisabled();
  expect(screen.getByRole('region', { name: '当前任务' })).toBeVisible();
  await click(row('A'));
  expect(screen.getByLabelText('标题')).toHaveValue('未提交的任务');
  await click(button('取消任务草稿'));
  await send();
  const turn = host.requests('send')[0]!;
  act(() => host.notify(task('B', { status: 'waiting_user', taskId: 'task-1', expectedRevision: 2 })));
  await click(row('B'));
  await act(async () => host.emit(turn, { type: 'settled', data: {
    ...assistantTurnRef(turn), state: 'failed', saved: true, kind: 'chat', code: 'EXECUTION_FAILED',
  } }));
  expect(row('A')).toHaveTextContent('失败');
  expect(screen.queryByText('执行失败')).toBeNull();
  await send('已提供资料');
  expect(host.requests('send')[1]).toMatchObject({
    sessionId: 'B', replyTo: { taskId: 'task-1', bridgeEpoch: 1, expectedRevision: 2 },
  });
  await click(row('A'));
  expect(screen.getByText('执行失败')).toBeVisible();
  expect(input()).toBeEnabled();
});

it('T13 lazy-loads 1,000 histories and releases cold controllers without losing unread or subscriptions', async () => {
  host = assistantHost(Array.from({ length: 1000 }, (_, i) => historyItem(i ? `S${  i}` : 'A')));
  vi.stubGlobal('IntersectionObserver', class { observe(): void {} disconnect(): void {} });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const before = performance.now();
  await mount();
  const duration = performance.now() - before;
  console.info('T13 千条历史首次挂载（ms）', Math.round(duration));
  expect(duration).toBeLessThan(1000);
  expect(screen.getAllByRole('button').length).toBeLessThan(30);
  expect(host.requests('restore')).toHaveLength(1);
  await send();
  const turn = host.requests('send')[0]!;
  await click(row('S999'));
  await act(async () => host.finish(turn, '完成'));
  vi.setSystemTime(Date.now() + 60 * 60_000);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(host.requests('release')).toHaveLength(1);
  expect(host.watches.size).toBe(1);
  expect(row('A')).toHaveTextContent('未读');
});

function busyPreview() {
  const executions = host.requests('send').map(turn => ({ ...assistantTurnRef(turn), title: '同名' }));
  const preview = { closeId: 'close', revision: 1, executions };
  host.hooks.set('preflight', request => host.result(request, preview));
  return preview;
}

it('T09 busy close from a 400 × 300 window defaults to cancel and restores keyboard focus on Escape', async () => {
  vi.stubGlobal('innerWidth', 400);
  await mount();
  await send();
  const user = userEvent.setup();
  button('展开会话列表').focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('navigation').parentElement).toHaveAttribute('data-layout', 'drawer');
  row('B').focus();
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('navigation')).toBeNull();
  await send();
  await click(button('展开会话列表'));
  await click(row('C'));
  busyPreview();
  const trigger = button('Close');
  trigger.focus();
  await user.keyboard('{Enter}');
  act(() => windows.closeWindow(id));
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toHaveAccessibleName('还有 2 个会话正在运行');
  expect(dialog).toHaveTextContent('同名（会话 1）');
  expect(dialog).toHaveTextContent('同名（会话 2）');
  expect(host.requests('preflight')).toHaveLength(1);
  expect(button('取消')).toHaveFocus();
  await user.tab();
  expect(button('停止并关闭')).toHaveFocus();
  await user.tab();
  expect(button('取消')).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(host.requests('cancel')).toHaveLength(1);
  expect(host.requests('confirm')).toHaveLength(0);
  expect(host.streams.size).toBe(2);
  expect(useDockStore.getState().apps).toHaveLength(1);
  expect(onClose).not.toHaveBeenCalled();
  input().focus();
  await user.keyboard('{Meta>}w{/Meta}');
  expect(button('取消')).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(host.requests('cancel')).toHaveLength(2);
  expect(input()).toBeEnabled();
  expect(input()).toHaveFocus();
});

it('T09 waits for closed even when the preview is empty, cleaning window, Dock and callback once', async () => {
  await mount();
  const pending = Promise.withResolvers<unknown>();
  host.hooks.set('confirm', () => pending.promise);
  await act(async () => windows.closeAllWindows());
  expect(host.requests('confirm')[0]?.targets).toEqual([]);
  expect(screen.queryByRole('button', { name: '停止并关闭' })).toBeNull();
  expect(windows.isWindowOpen(id)).toBe(true);
  expect(useDockStore.getState().apps).toHaveLength(1);
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => pending.resolve(host.result(host.requests('confirm')[0]!, {
    outcome: 'closed', closeId: 'close', revision: 1,
  })));
  expect(windows.isWindowOpen(id)).toBe(false);
  expect(useDockStore.getState().apps).toHaveLength(0);
  expect(onClose).toHaveBeenCalledOnce();
  expect(host.watches.size).toBe(0);
});

it('T11 keeps execution during lookup failure, reconfirms changed turns, retries only the incomplete close', async () => {
  await mount();
  await send();
  await click(row('B'));
  await send();
  host.hooks.set('preflight', () => assistantWindowFailure('DISCONNECTED'));
  await click(button('Close'));
  expect(screen.getByText('无法确认运行状态，窗口已保留')).toBeVisible();
  expect(button('返回窗口')).toHaveFocus();
  expect(host.streams.size).toBe(2);
  const preview = busyPreview();
  await click(button('重试'));
  expect(button('取消')).toHaveFocus();
  const [first, second] = host.requests('send');
  await act(async () => host.finish(first!, '自然完成'));
  const changed = { ...preview, revision: 2, executions: [{ ...assistantTurnRef(second!), title: '保留的任务' }] };
  host.hooks.set('confirm', request => host.result(request, host.requests('confirm').length === 1
    ? { outcome: 'reconfirm', preview: changed }
    : { outcome: 'incomplete', closeId: 'close', revision: 2, results: [
      { ...assistantTurnRef(second!), state: 'save_failed', code: 'SAVE_FAILED' },
    ] }));
  await click(button('停止并关闭'));
  expect(button('取消')).toHaveFocus();
  expect(screen.getByRole('alertdialog')).toHaveTextContent('保留的任务');
  await click(button('停止并关闭'));
  expect(screen.getByRole('alertdialog')).toHaveTextContent('保存失败');
  expect(host.requests('confirm')[1]?.targets).toEqual([assistantTurnRef(second!)]);
  expect(onClose).not.toHaveBeenCalled();
  expect(useDockStore.getState().apps).toHaveLength(1);
  await click(button('重试'));
  expect(host.requests('retry')).toHaveLength(1);
  expect(host.requests('confirm')).toHaveLength(2);
  expect(onClose).toHaveBeenCalledOnce();
  expect(host.requests('stop')).toHaveLength(0);
  expect(host.requests('send')).toHaveLength(2);
});

it('T11 reports partial close results, returns without restarting stopped work, and queries unknown status', async () => {
  await mount();
  await send();
  await click(row('B'));
  await send();
  const [a, b] = host.requests('send');
  busyPreview();
  host.hooks.set('confirm', request => host.result(request, {
    outcome: 'incomplete', closeId: 'close', revision: 1, results: [
      { ...assistantTurnRef(a!), state: 'stopped' },
      { ...assistantTurnRef(b!), state: 'unknown', code: 'STOP_TIMEOUT' },
    ],
  }));
  host.hooks.set('status', () => assistantWindowFailure('STOP_TIMEOUT'));
  await click(button('Close'));
  await click(button('停止并关闭'));
  const dialog = screen.getByRole('alertdialog');
  expect(dialog).toHaveTextContent('已停止');
  expect(dialog).toHaveTextContent('待核实');
  await click(button('返回窗口'));
  expect(onClose).not.toHaveBeenCalled();
  expect(button('查询执行状态')).toBeEnabled();
  host.hooks.delete('status');
  await click(button('查询执行状态'));
  expect(input()).toBeEnabled();
  await click(row('A'));
  expect(screen.getByText(/你好.*已停止/)).toBeVisible();
  expect(host.requests('send')).toHaveLength(2);
});

it('T02/T03 minimizes without disposing, preserves usage and reads completion only on restoration', async () => {
  const mark = vi.spyOn(SessionManager.prototype, 'markDisplayed');
  await mount();
  await send();
  const turn = host.requests('send')[0]!;
  await click(button('Minimize'));
  mark.mockClear();
  const usage = { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 8 };
  await act(async () => host.emit(turn,
    { type: 'done', data: { content: '有用量', usage } },
    { type: 'settled', data: { ...assistantTurnRef(turn), kind: 'chat', saved: true, state: 'completed' } }));
  expect(mark).not.toHaveBeenCalled();
  expect(screen.getByText('未读')).toBeInTheDocument();
  act(() => windows.focusWindow(id));
  expect(row('A')).not.toHaveTextContent('未读');
  expect(screen.getByText(/Token 8/)).toBeVisible();
  await click(row('B'));
  expect(screen.queryByText(/Token 8/)).toBeNull();
  expect(screen.queryByText('有用量')).toBeNull();
});

it('T03/T04 a binding failure does not replace the foreground or unsubscribe its pending turn', async () => {
  await mount();
  await send();
  const turn = host.requests('send')[0]!;
  const pending = Promise.withResolvers<unknown>();
  host.hooks.set('bind', () => pending.promise);
  await click(row('B'));
  act(() => host.emit(turn, { type: 'assistant_message', data: { content: '切换期间到达' } }));
  await act(async () => pending.resolve(assistantWindowFailure('OWNERSHIP_MISMATCH')));
  expect(screen.getByText('切换期间到达')).toBeVisible();
  expect(screen.getByText('无法访问该会话')).toBeVisible();
  expect(row('A')).toHaveAttribute('aria-current');
  expect(host.streams.size).toBe(1);
  expect(host.requests('stop')).toHaveLength(0);
});

it('T13 keeps the composer locked until the V1 host authorizes the window, including retries', async () => {
  host.hooks.set('issue', () => assistantWindowFailure('UNAVAILABLE'));
  await mount(false);
  expect(input()).toBeDisabled();
  expect(host.requests('restore')).toHaveLength(0);
  host.hooks.delete('issue');
  await click(button('重新加载会话'));
  expect(input()).toBeEnabled();
  expect(host.requests('issue')).toHaveLength(2);
  expect(host.requests('restore')).toHaveLength(1);
  expect(launchEntry).not.toHaveBeenCalled();
});

it('T03 leaves a completion unread when the drawer obscures the active conversation', async () => {
  vi.stubGlobal('innerWidth', 400);
  await mount();
  await send();
  await click(button('展开会话列表'));
  await act(async () => host.finish(host.requests('send')[0]!, '抽屉后的结果'));
  expect(row('A')).toHaveTextContent('未读');
  await click(row('A'));
  expect(screen.getByText('抽屉后的结果')).toBeVisible();
  await click(button('展开会话列表'));
  expect(row('A')).not.toHaveTextContent('未读');
});

it('T03 restores a saved question and binds the reply to its tool call only once', async () => {
  host.snapshots.set('A', { toolExecutions: [{
    toolName: 'ask_user_question', toolCallId: 'saved-1', timestamp: 42, isError: false,
    result: { question: '确定日期', options: [{ label: '周一' }] },
  }] });
  await mount(false);
  expect(input()).toBeDisabled();
  expect(host.requests('send')).toHaveLength(0);
  await click(button('周一'));
  expect(host.requests('send')).toHaveLength(1);
  expect(host.requests('send')[0]).toMatchObject({ sessionId: 'A', replyTo: { toolCallId: 'saved-1' } });
  expect(host.requests('answer')).toHaveLength(0);
});

it('T04 a new session supersedes a slow selection without dropping the active stream', async () => {
  await mount();
  await send();
  const pending = Promise.withResolvers<unknown>();
  host.hooks.set('restore', () => pending.promise);
  await click(row('B'));
  expect(input()).toBeDisabled();
  await click(button('新建会话'));
  expect(input()).toBeEnabled();
  expect(host.requests('create')).toHaveLength(1);
  await act(async () => pending.resolve(assistantWindowFailure('CORRUPT_SESSION')));
  expect(row('新会话')).toHaveAttribute('aria-current');
  expect(screen.queryByText('会话记录无效')).toBeNull();
  expect(host.streams.size).toBe(1);
  expect(host.requests('stop')).toHaveLength(0);
});

it('T09 a revised empty preview still needs its own closed receipt', async () => {
  await mount();
  await send();
  const preview = busyPreview();
  const pending = Promise.withResolvers<unknown>();
  host.hooks.set('confirm', request => host.requests('confirm').length === 1
    ? host.result(request, { outcome: 'reconfirm', preview: { ...preview, revision: 2, executions: [] } })
    : pending.promise);
  await click(button('Close'));
  await act(async () => host.finish(host.requests('send')[0]!, '自然完成'));
  await click(button('停止并关闭'));
  const next = host.requests('confirm')[1]!;
  expect(next).toMatchObject({ revision: 2, targets: [] });
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => pending.resolve(host.result(next, { outcome: 'closed', closeId: 'close', revision: 2 })));
  expect(onClose).toHaveBeenCalledOnce();
});
