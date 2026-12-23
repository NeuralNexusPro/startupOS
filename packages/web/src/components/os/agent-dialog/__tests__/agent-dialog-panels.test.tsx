import { act, cleanup, fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { WorkspaceWindow } from '@/components/os/workspace';

import AgentDialogContent from '../AgentDialogContent';
import { assistantHost, capturePresentation } from './assistant-window-host';

import type { SessionPresentationActionInput } from '@originos/core/lib/features/agent/presentation';
import type {
  RestoreAgentSessionRequest, RestoreAgentSessionResult, RestoreToolExecution,
} from '@originos/core/lib/integrations/pi-agent/session-restore';

const agentId = 'planning-agent';
const agentName = '产品规划与跨团队交付进度跟踪助手';
let host: ReturnType<typeof assistantHost>;
let present: ReturnType<typeof capturePresentation>;

const mocks = vi.hoisted(() => ({
  content: vi.fn(),
  openComponentWindow: vi.fn(),
  restore: vi.fn<[RestoreAgentSessionRequest], Promise<RestoreAgentSessionResult | null>>(),
  bind: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({
  getUserConfig: vi.fn(async () => ({ success: true, data: {} })),
  launchEntry: vi.fn(async () => ({ success: true, data: { baseDir: '/test/agent' } })),
}));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: mocks.content,
}));
vi.mock('../use-agent-task-runtime', () => ({
  supportsAgentTaskRuntime: (): boolean => false,
  useAgentTaskRuntime: (): { blocksChat: boolean } => ({ blocksChat: false }),
}));
vi.mock('../MessageList', () => ({ default: (): null => null }));
vi.mock('@/services/AppWindowManager', () => ({
  AppWindowManager: { getInstance: vi.fn(() => ({ openComponentWindow: mocks.openComponentWindow })) },
}));
vi.mock('@/components/os/workspace', () => ({
  WorkspaceWindow: ({ entryId }: { entryId: string }): JSX.Element => <div>工作目录 {entryId}</div>,
}));

function report(sessionId: string, url = '/workspace'): RestoreToolExecution {
  const source = { toolCallId: 'call-1', toolName: 'render_report' };
  const presentationAction: SessionPresentationActionInput = {
    version: '1.0', target: 'originos-conversation-sidebar', action: 'open', actionId: 'show-report',
    source: { ...source, sessionId },
    view: {
      viewId: 'report', kind: 'artifact', title: '规划报告', url,
      artifact: { artifactId: 'report-1', mediaType: 'text/html' },
    },
  };
  return { ...source, isError: false, result: { presentationAction } };
}

function emit(tool: RestoreToolExecution): void {
  act(() => present('empty', { type: 'tool_execution_end', ...tool }));
}

function delayAgentContent(): (content: string) => Promise<void> {
  let resolve!: (value: { success: boolean; data: { content: string } }) => void;
  mocks.content.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  return async (content) => {
    await act(async () => resolve({ success: true, data: { content } }));
  };
}

function restore(sessionId: string, toolExecutions: RestoreToolExecution[] = []): RestoreAgentSessionResult {
  const messages: RestoreAgentSessionResult['messages'] = sessionId === 'empty' ? [] : [{ role: 'user', content: '制定计划' }];
  return {
    sessionId, contractVersion: 1, projectContext: { projectId: agentId }, messages,
    runtime: { restored: true, resumable: true }, toolExecutions,
  };
}

// Change the dialog's measured width independently of the browser viewport.
let width: number;
const measurements = new Set<() => void>();
function resize(nextWidth: number): void {
  width = nextWidth;
  act(() => measurements.forEach((measure) => measure()));
}

beforeEach(() => {
  width = 1350;
  present = capturePresentation();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 800));
  vi.stubGlobal('ResizeObserver', class {
    constructor(private notify: (entries: Pick<ResizeObserverEntry, 'target' | 'contentRect'>[]) => void) {}
    private measure = (): void => {};
    observe(target: Element): void {
      this.measure = (): void => this.notify([{ target, contentRect: target.getBoundingClientRect() }]);
      measurements.add(this.measure);
      this.measure();
    }
    disconnect(): void { measurements.delete(this.measure); }
  });
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12).getTime();
  const sessions = [
    { sessionId: 'empty', summary: '空白草稿', messageCount: 0, createdAt: today.getTime(), updatedAt: today.getTime() },
    { sessionId: 'past', summary: '上次规划', messageCount: 2, createdAt: yesterday, updatedAt: yesterday },
  ];
  host = assistantHost(sessions);
  host.hooks.set('restore', async request => {
    if (request.op !== 'restore') {
      return;
    }
    const { sessionId } = request;
    const restored = sessionId === 'empty' ? restore(sessionId)
      : await mocks.restore({ sessionId, projectId: agentId, entryType: 'agent', entryId: agentId });
    return host.result(request, {
      ...restored, projectContext: { projectId: agentId, entryType: 'agent', entryId: agentId },
    });
  });
  host.hooks.set('bind', request => {
    if (request.op !== 'bind') {
      return;
    }
    mocks.bind({ sessionId: request.sessionId, projectId: request.window.projectId });
    return host.result(request, { sessionId: request.sessionId, execution: null });
  });
  host.hooks.set('delete', async request => {
    if (request.op !== 'delete') {
      return;
    }
    await mocks.remove(request.sessionId, request.window.projectId);
    return host.result(request, { sessionId: request.sessionId, deleted: true });
  });
  mocks.content.mockClear().mockResolvedValue({ success: true, data: { content: '' } });
  mocks.bind.mockResolvedValue({ success: true });
  mocks.remove.mockImplementation(async (id: string) => {
    sessions.splice(sessions.findIndex(session => session.sessionId === id), 1);
    return { success: true };
  });
  mocks.restore.mockClear().mockImplementation(async ({ sessionId }) => restore(sessionId));
});

afterEach(() => {
  cleanup();
  useConversationWorkbenchStore.getState().resetAll();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountDialog(): Promise<RenderResult> {
  mocks.bind.mockClear();
  const dialog = render(<AgentDialogContent agentId={agentId} agentName={agentName} agentType="agent" />);
  await waitFor(() => expect(mocks.bind).toHaveBeenCalledWith({ sessionId: 'empty', projectId: agentId }));
  return dialog;
}

const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const navigation = (): HTMLElement => screen.getByRole('navigation', { name: '会话列表' });
const workbench = (): HTMLElement | null => screen.queryByRole('complementary', { name: '会话工作台' });
const sessionButton = (title: string): HTMLElement => within(navigation()).getByRole('button', {
  name: (name) => name.includes(title) && !name.includes('删除'),
});
const pastSession = (): HTMLElement => sessionButton('上次规划');

function expectPastSelected(): void {
  expect(pastSession().getAttribute('aria-current')).toMatch(/^(true|page)$/);
}

function expectNoWorkbench(): void {
  expect(workbench()).toBeNull();
  expect(screen.queryByRole('button', { name: /展开工作台|收起工作台|Sidebar/ })).toBeNull();
}

it('AC1–2 keeps the title, status, export and new session available when collapsed and remembers that choice', async () => {
  const dialog = await mountDialog();
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  fireEvent.click(button('收起会话列表'));
  expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull();
  expect(screen.getByText(agentName)).toBeVisible();
  expect(screen.getByText(/在线/)).toBeVisible();
  expect(screen.getByText('上次规划')).toBeVisible();
  expect(button('导出 ZIP')).toBeEnabled();
  fireEvent.click(button('新建会话'));
  await waitFor(() => expect(host.requests('select').at(-1)?.sessionId).toBe('empty'));
  expect(mocks.bind).toHaveBeenCalledTimes(2);
  dialog.unmount();
  await mountDialog();
  expect(button('展开会话列表')).toHaveAttribute('aria-expanded', 'false');
});

it('AC2 groups and selects sessions, then starts a fresh one after deleting the reusable draft', async () => {
  await mountDialog();
  expect(navigation()).toHaveTextContent(/今天.*空白草稿.*昨天.*上次规划/);
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  fireEvent.click(pastSession());
  expect(mocks.restore).toHaveBeenCalledTimes(1);
  fireEvent.click(button(/删除.*空白草稿/));
  await waitFor(() => expect(within(navigation()).queryByText('空白草稿')).toBeNull());
  expect(mocks.remove).toHaveBeenCalledWith('empty', agentId);
  expectPastSelected();
  fireEvent.click(button('新建会话'));
  await waitFor(() => expect(host.requests('create')).toHaveLength(1));
  expect(screen.getByRole('textbox')).toBeEnabled();
});

it('AC3 closes the temporary session drawer on Escape or selection without changing the wide preference', async () => {
  await mountDialog();
  expect(navigation()).toBeVisible();
  resize(960);
  fireEvent.click(button('展开会话列表'));
  expect(navigation()).toBeVisible();
  fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
  expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull();
  await waitFor(() => expect(button('展开会话列表')).toHaveFocus());
  resize(640);
  fireEvent.click(button('展开会话列表'));
  fireEvent.click(pastSession());
  await waitFor(() => expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull());
  resize(1350);
  await waitFor(expectPastSelected);
});

it('AC3 dismisses the workbench with Escape in a narrow dialog', async () => {
  resize(640);
  await mountDialog();
  emit(report('empty'));
  expect(workbench()).toHaveTextContent('规划报告');
  fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
  expect(workbench()).toBeNull();
  await waitFor(() => expect(button(/展开工作台/)).toHaveFocus());
});

it.each([900, 960])('AC7 preserves the same split view while visiting history at %ipx', async (size) => {
  resize(size);
  await mountDialog();
  emit(report('empty'));
  const view = workbench();
  expect(view).toHaveAttribute('data-layout', 'split');
  await act(async () => { fireEvent.click(button('展开会话列表')); });
  expect(navigation()).toBeVisible();
  expect(workbench()).toBe(view);
  fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
  expect(button('展开会话列表')).toHaveFocus();
  expect(workbench()).toBe(view);
  expect(view).toHaveTextContent('规划报告');
});

it('AC7 keeps the two drawers mutually exclusive below 900px and labels the compact trigger', async () => {
  resize(899);
  await mountDialog();
  emit(report('empty'));
  expect(workbench()).toHaveAttribute('data-layout', 'drawer');
  await act(async () => { fireEvent.click(button('展开会话列表')); });
  expect(navigation()).toBeVisible();
  expect(workbench()).toBeNull();
  resize(400);
  expect(button('展开工作台')).not.toHaveTextContent('工作台');
  fireEvent.click(button('展开工作台'));
  expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull();
  expect(workbench()).toHaveTextContent('规划报告');
});

it.each(['auto', 'off'])('AC7 waits for %s before consuming an early result', async (mode) => {
  const finishLoading = delayAgentContent();
  await mountDialog();
  emit(report('empty'));
  expectNoWorkbench();
  expect(useConversationWorkbenchStore.getState().sessions['empty']).toBeUndefined();
  await finishLoading(`---\nworkbench: ${mode}\n---`);
  if (mode === 'auto') {
    expect(workbench()).toHaveTextContent('规划报告');
  } else {
    expectNoWorkbench();
    expect(useConversationWorkbenchStore.getState().sessions['empty']).toBeUndefined();
  }
});

it('AC9 isolates the restored session’s validated receipts when settings arrive late', async () => {
  const finishLoading = delayAgentContent();
  mocks.restore.mockImplementationOnce(async ({ sessionId }) => restore(sessionId, [report('past')]));
  await mountDialog();
  emit(report('empty'));
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expectNoWorkbench();
  await finishLoading('');
  expect(mocks.content).toHaveBeenCalledTimes(1);
  expect(useConversationWorkbenchStore.getState().sessions['empty']?.views).toHaveLength(1);
  expect(workbench()).toBeNull();
  fireEvent.click(button('展开工作台'));
  expect(workbench()).toHaveTextContent('规划报告');
});

it.each([
  { scenario: 'plain chat', event: null },
  { scenario: 'an ordinary tool result', event: { ...report('empty'), result: { text: '已完成' } } },
  { scenario: 'a failed tool', event: { ...report('empty'), isError: true } },
  { scenario: 'another session’s receipt', event: report('past') },
  { scenario: 'a disallowed route', event: report('empty', '/untrusted') },
])('AC4 hides the workbench for $scenario', async ({ event }) => {
  await mountDialog();
  if (event) {
    emit(event);
  }
  expectNoWorkbench();
});

it('AC4 opens the current agent workspace in its own window and dismisses the session drawer', async () => {
  resize(960);
  await mountDialog();
  await act(async () => { fireEvent.click(button('展开会话列表')); });
  fireEvent.click(within(navigation()).getByRole('button', { name: '打开工作区' }));
  expect(mocks.openComponentWindow).toHaveBeenCalledWith(
    `workspace-agent-${agentId}`, `${agentName} 的工作区`, WorkspaceWindow,
    expect.objectContaining({ entryType: 'agent', entryId: agentId }),
    expect.objectContaining({ position: { width: 1200, height: 800 } }),
  );
  expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull();
  expect(button('展开会话列表')).toHaveFocus();
  expectNoWorkbench();
  expect(useConversationWorkbenchStore.getState().sessions['empty']).toBeUndefined();
});

it('AC5 opens a valid result, preserves it on collapse and keeps it out of another session', async () => {
  await mountDialog();
  emit(report('empty'));
  expect(workbench()).toHaveTextContent('规划报告');
  fireEvent.click(button(/收起工作台/));
  expect(workbench()).toBeNull();
  fireEvent.click(button(/展开工作台/));
  expect(workbench()).toHaveTextContent('规划报告');
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expectNoWorkbench();
});

it('AC5 validates a historical receipt and waits for a click before opening the result', async () => {
  await mountDialog();
  mocks.restore.mockImplementationOnce(async ({ sessionId }) => restore(sessionId, [report('past')]));
  fireEvent.click(pastSession());
  const open = await screen.findByRole('button', { name: /展开工作台/ });
  expect(workbench()).toBeNull();
  fireEvent.click(open);
  expect(workbench()).toHaveTextContent('规划报告');
});

it('AC5 does not offer replay for a historical receipt that fails navigation validation', async () => {
  await mountDialog();
  mocks.restore.mockImplementationOnce(async ({ sessionId }) => restore(sessionId, [report('past', '/untrusted')]));
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expectNoWorkbench();
});

it('AC6 guards the draft and session actions during restore, keeps the original session on failure and allows retry', async () => {
  let fail!: (error: Error) => void;
  mocks.restore.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await mountDialog();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留这份草稿' } });
  fireEvent.click(pastSession());
  expect(screen.getByRole('textbox')).toBeDisabled();
  expect(button('新建会话')).toBeEnabled();
  expect(button(/删除.*上次规划/)).toBeDisabled();
  fireEvent.click(pastSession());
  await waitFor(() => expect(mocks.restore).toHaveBeenCalledTimes(1));
  await act(async () => fail(new Error('恢复失败')));
  expect(screen.getByRole('textbox')).toBeEnabled();
  expect(screen.getByRole('textbox')).toHaveValue('保留这份草稿');
  expect(mocks.bind).toHaveBeenCalledTimes(1);
  expect(sessionButton('空白草稿').getAttribute('aria-current')).toMatch(/^(true|page)$/);
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expect(mocks.bind).toHaveBeenLastCalledWith({ sessionId: 'past', projectId: agentId });
});
