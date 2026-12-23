import { act, cleanup, fireEvent, render, screen, waitFor, within, type RenderResult } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { WorkspaceWindow } from '@/components/os/workspace';

import AgentDialogContent from '../AgentDialogContent';

import type { SessionPresentationActionInput } from '@originos/core/lib/features/agent/presentation';
import type { ClientAgentEvent, UseClientPiAgentState } from '@originos/core/lib/integrations/pi-agent/hooks';
import type {
  RestoreAgentSessionRequest, RestoreAgentSessionResult, RestoreToolExecution,
} from '@originos/core/lib/integrations/pi-agent/session-restore';

const agentId = 'planning-agent';
const agentName = '产品规划与跨团队交付进度跟踪助手';
const listeners = new Set<(event: ClientAgentEvent) => void>();
const subscribe: UseClientPiAgentState['subscribe'] = (listener) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const mocks = vi.hoisted(() => ({
  content: vi.fn(),
  openComponentWindow: vi.fn(),
  restore: vi.fn<[RestoreAgentSessionRequest], Promise<RestoreAgentSessionResult | null>>(),
  bind: vi.fn(),
  list: vi.fn(),
  remove: vi.fn(),
}));

const agent = {
  initialize: vi.fn(), restoreSession: mocks.restore, subscribe,
  messages: [] as RestoreAgentSessionResult['messages'],
  isInitialized: true, isRunning: false, isThinking: false, isRestoring: false, uiState: {},
};
vi.mock('@originos/core/lib/integrations/pi-agent/hooks', () => ({ usePiAgent: (): typeof agent => agent }));
vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({
  getUserConfig: vi.fn(async () => ({ success: true, data: {} })),
  launchEntry: vi.fn(async () => ({ success: true, data: { baseDir: '/test/agent' } })),
}));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: mocks.content,
  listAgentSessions: mocks.list, bindAgentWindowSession: mocks.bind, deleteAgentSession: mocks.remove,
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
  act(() => listeners.forEach((listener) => listener({ type: 'tool_execution_end', ...tool })));
}

function delayAgentContent(): (content: string) => Promise<void> {
  let resolve!: (value: { success: boolean; data: { content: string } }) => void;
  mocks.content.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  return async (content) => {
    await act(async () => resolve({ success: true, data: { content } }));
  };
}

function restore(sessionId: string, toolExecutions: RestoreToolExecution[] = []): RestoreAgentSessionResult {
  agent.messages = sessionId === 'empty' ? [] : [{ role: 'user', content: '制定计划' }];
  return {
    sessionId, contractVersion: 1, projectContext: { projectId: agentId }, messages: agent.messages,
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
  vi.stubGlobal('electron', { isElectron: true });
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
  agent.messages = [];
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12).getTime();
  let sessions = [
    { sessionId: 'empty', summary: '空白草稿', messageCount: 0, createdAt: today.getTime(), updatedAt: today.getTime() },
    { sessionId: 'past', summary: '上次规划', messageCount: 2, createdAt: yesterday, updatedAt: yesterday },
  ];
  mocks.content.mockClear().mockResolvedValue({ success: true, data: { content: '' } });
  mocks.bind.mockResolvedValue({ success: true });
  mocks.list.mockImplementation(async () => ({ success: true, data: { sessions } }));
  mocks.remove.mockImplementation(async (id: string) => {
    sessions = sessions.filter((session) => session.sessionId !== id);
    return { success: true };
  });
  mocks.restore.mockImplementation(async ({ sessionId }) => restore(sessionId));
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
  await waitFor(() => expect(mocks.bind).toHaveBeenLastCalledWith({ sessionId: 'empty', projectId: agentId }));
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
  await waitFor(() => expect(agent.initialize).toHaveBeenCalledTimes(2));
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

it('AC9 keeps only the restored session’s validated receipts when settings arrive late', async () => {
  const finishLoading = delayAgentContent();
  mocks.restore.mockImplementationOnce(async ({ sessionId }) => restore(sessionId, [report('past')]));
  await mountDialog();
  emit(report('empty'));
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expectNoWorkbench();
  await finishLoading('');
  expect(mocks.content).toHaveBeenCalledTimes(1);
  expect(useConversationWorkbenchStore.getState().sessions['empty']).toBeUndefined();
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
  expect(button('新建会话')).toBeDisabled();
  expect(button(/删除.*上次规划/)).toBeDisabled();
  fireEvent.click(pastSession());
  expect(mocks.restore).toHaveBeenCalledTimes(1);
  vi.spyOn(console, 'error').mockImplementationOnce(() => {});
  await act(async () => fail(new Error('恢复失败')));
  expect(screen.getByRole('textbox')).toBeEnabled();
  expect(screen.getByRole('textbox')).toHaveValue('保留这份草稿');
  expect(mocks.bind).toHaveBeenCalledTimes(1);
  expect(sessionButton('空白草稿').getAttribute('aria-current')).toMatch(/^(true|page)$/);
  fireEvent.click(pastSession());
  await waitFor(expectPastSelected);
  expect(mocks.bind).toHaveBeenLastCalledWith({ sessionId: 'past', projectId: agentId });
});
