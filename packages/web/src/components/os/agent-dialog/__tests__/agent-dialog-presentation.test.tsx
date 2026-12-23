import { useCallback, useState } from 'react';

import { getAgentContent } from '@originos/core/lib/integrations/electron/services/agent-session';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { WorkspaceWindow } from '@/components/os/workspace';

import AgentDialogContent from '../AgentDialogContent';

import type { SessionPresentationActionInput } from '@originos/core/lib/features/agent/presentation';
import type { ClientAgentEvent } from '@originos/core/lib/integrations/pi-agent/hooks';
import type {
  RestoreAgentSessionRequest, RestoreAgentSessionResult, RestoreToolExecution,
} from '@originos/core/lib/integrations/pi-agent/session-restore';

const agentId = 'planner';
const welcome = '欢迎一起规划下周的工作。';
const fallback = '你好，我是规划师 AI 助手，有什么可以帮你？';
const readAgent = vi.mocked(getAgentContent);
const openComponentWindow = vi.fn();
const scrollTo = vi.fn();
const listeners = new Set<(event: ClientAgentEvent) => void>();

type ContentResponse = Awaited<ReturnType<typeof getAgentContent>>;

function agentFile(content: string): ContentResponse {
  return { success: true, timestamp: new Date().toISOString(), data: { content, baseDir: '/test', outputDir: '/test/out' } };
}

function configured(mode: string, greeting = welcome): ContentResponse {
  return agentFile([
    '---', `workbench: ${mode}`, '---', '# 规划师', '', '内部身份说明', '',
    '## 欢迎语', '', greeting, '', '第二段内部规则', '', '## 执行规范', '仅供模型使用',
  ].join('\n'));
}

function report(sessionId: string): RestoreToolExecution {
  const tool = { toolName: 'render_report', toolCallId: 'call-1' };
  const presentationAction: SessionPresentationActionInput = {
    version: '1.0', target: 'originos-conversation-sidebar', action: 'open', actionId: 'show-report',
    source: { ...tool, sessionId },
    view: {
      viewId: 'report', kind: 'artifact', title: '进度报告', url: '/workspace',
      artifact: { artifactId: 'report-1', mediaType: 'text/html' },
    },
  };
  return { ...tool, isError: false, result: { presentationAction } };
}

function emitReport(): void {
  act(() => listeners.forEach((listener) => listener({ type: 'tool_execution_end', ...report('draft') })));
}

function seedWorkspace(): void {
  useConversationWorkbenchStore.getState().openWorkspace('draft', {
    viewId: 'files', title: '已有工作区', kind: 'workspace', workspace: { entryType: 'agent', entryId: agentId },
  });
}

const agent = {
  isRunning: false, isThinking: false, isRestoring: false, uiState: {},
  messages: [] as RestoreAgentSessionResult['messages'],
  sendMessageStream: vi.fn(async (_message: string) => {}),
  subscribe(listener: (event: ClientAgentEvent) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  async restoreSession({ sessionId, projectId }: RestoreAgentSessionRequest): Promise<RestoreAgentSessionResult> {
    agent.messages = [{ role: 'user', content: '上次提交的任务' }];
    return {
      sessionId, contractVersion: 1, projectContext: { projectId }, messages: agent.messages,
      runtime: { restored: true, resumable: true }, toolExecutions: [report(sessionId)],
    };
  },
};

// Match usePiAgent's rerender when initialization or restoration commits a session.
vi.mock('@originos/core/lib/integrations/pi-agent/hooks', () => ({
  usePiAgent(): typeof agent & {
    sessionId: string | null;
    isInitialized: boolean;
    initialize(id: string): Promise<void>;
  } {
    const [sessionId, setSessionId] = useState<string | null>(null);
    const initialize = useCallback(async (id: string): Promise<void> => { setSessionId(id); }, []);
    const restoreSession = useCallback(async (request: RestoreAgentSessionRequest): Promise<RestoreAgentSessionResult> => {
      const restored = await agent.restoreSession(request);
      setSessionId(restored.sessionId);
      return restored;
    }, []);
    return { ...agent, sessionId, isInitialized: sessionId !== null, initialize, restoreSession };
  },
}));
vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({
  getUserConfig: vi.fn(async () => ({ success: true, data: {} })),
  launchEntry: vi.fn(async () => ({
    success: true,
    data: { systemPrompt: '---\nworkbench: always\n---\n## 欢迎语\n\n拼装提示词中的问候' },
  })),
}));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: vi.fn(),
  bindAgentWindowSession: vi.fn(async () => ({ success: true })),
  listAgentSessions: vi.fn(async () => ({
    success: true,
    data: { sessions: [
      { sessionId: 'draft', summary: '草稿', messageCount: 0, createdAt: 2, updatedAt: 2 },
      { sessionId: 'past', summary: '历史计划', messageCount: 1, createdAt: 1, updatedAt: 1 },
    ] },
  })),
}));
vi.mock('../use-agent-task-runtime', () => ({
  supportsAgentTaskRuntime: (): boolean => false,
  useAgentTaskRuntime: (): { blocksChat: boolean } => ({ blocksChat: false }),
}));
vi.mock('@/services/AppWindowManager', () => ({
  AppWindowManager: { getInstance: vi.fn(() => ({ openComponentWindow })) },
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: (): null => null }));

beforeEach(() => {
  vi.stubGlobal('innerWidth', 1350);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, window.innerWidth, 800));
  // jsdom lacks the scrolling API used by the real message list.
  if (!Element.prototype.scrollTo) {
    Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, value: scrollTo });
  }
  agent.messages = [];
  readAgent.mockReset();
});

afterEach(() => {
  cleanup();
  useConversationWorkbenchStore.getState().resetAll();
  localStorage.clear();
  if (Element.prototype.scrollTo === scrollTo) {
    Reflect.deleteProperty(Element.prototype, 'scrollTo');
  }
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(agentType = 'agent', initialMessage?: string): Promise<void> {
  await act(async () => {
    render(<AgentDialogContent agentId={agentId} agentName="规划师" agentType={agentType} initialMessage={initialMessage} />);
  });
}

const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const workbench = (): HTMLElement | null => screen.queryByRole('complementary', { name: '会话工作台' });

function expectNoWorkbench(): void {
  expect(workbench()).toBeNull();
  expect(screen.queryByRole('button', { name: /展开工作台|收起工作台/ })).toBeNull();
}

it('AC7 auto 在有效结果到达后才展示工作台，960 px 下按 Esc 只关闭临时会话列表', async () => {
  vi.stubGlobal('innerWidth', 960);
  readAgent.mockResolvedValue(configured('auto'));
  await mount();
  expectNoWorkbench();
  emitReport();
  expect(workbench()).toHaveTextContent('进度报告');
  await act(async () => { fireEvent.click(button('展开会话列表')); });
  expect(screen.getByRole('navigation', { name: '会话列表' })).toBeVisible();
  fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' });
  expect(screen.queryByRole('navigation', { name: '会话列表' })).toBeNull();
  expect(workbench()).toHaveTextContent('进度报告');
});

it('AC7 always 仅常驻入口，空会话能手动展开，收起后新结果仍会打开', async () => {
  readAgent.mockResolvedValue(configured('always'));
  await mount();
  expect(workbench()).toBeNull();
  fireEvent.click(button('展开工作台'));
  expect(workbench()).toBeVisible();
  fireEvent.click(button('收起工作台'));
  expect(workbench()).toBeNull();
  expect(button('展开工作台')).toBeEnabled();
  emitReport();
  expect(workbench()).toHaveTextContent('进度报告');
});

it('AC7 off 忽略有效展示事件，不打开工作台或新增视图', async () => {
  readAgent.mockResolvedValue(configured('off'));
  await mount();
  expectNoWorkbench();
  emitReport();
  expectNoWorkbench();
  expect(useConversationWorkbenchStore.getState().sessions['draft']?.views ?? []).toEqual([]);
});

it('AC7 off 仍可聊天并从左栏打开独立工作区', async () => {
  readAgent.mockResolvedValue(configured('off'));
  await mount();
  expect(screen.getByRole('textbox')).toBeEnabled();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '继续规划' } });
  fireEvent.click(button('发送消息'));
  await waitFor(() => expect(agent.sendMessageStream).toHaveBeenCalledTimes(1));
  expect(agent.sendMessageStream.mock.calls[0]?.[0]).toBe('继续规划');
  fireEvent.click(button('打开工作区'));
  expect(openComponentWindow).toHaveBeenCalledTimes(1);
  expect(openComponentWindow.mock.calls[0]).toEqual(expect.arrayContaining([
    WorkspaceWindow, expect.objectContaining({ entryType: 'agent', entryId: agentId }),
  ]));
  expectNoWorkbench();
});

it('AC7 auto 可重新展开已有视图', async () => {
  seedWorkspace();
  useConversationWorkbenchStore.getState().close('draft');
  readAgent.mockResolvedValue(configured('auto'));
  await mount();
  expect(workbench()).toBeNull();
  fireEvent.click(button('展开工作台'));
  expect(workbench()).toHaveTextContent('已有工作区');
});

it('AC7–9 读取期间隐藏已有视图并暂缓角色介绍，off 到达后仅展示静态欢迎语', async () => {
  seedWorkspace();
  const pending = Promise.withResolvers<ContentResponse>();
  readAgent.mockReturnValue(pending.promise);
  await mount('role-agent');
  expectNoWorkbench();
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
  emitReport();
  await act(async () => pending.resolve(configured('off')));
  expect(screen.getByText(welcome)).toBeVisible();
  expectNoWorkbench();
  expect(useConversationWorkbenchStore.getState().sessions['draft']?.views ?? []).not.toContainEqual(
    expect.objectContaining({ viewId: 'report' }),
  );
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
});

it.each(['agent', 'assistant', 'role-agent'])('AC8 %s 只展示 Agent.md 指定的首段，重绘不重复问候或发送', async (agentType) => {
  readAgent.mockResolvedValue(configured('auto'));
  await mount(agentType);
  fireEvent.click(button('收起会话列表'));
  expect(screen.getByText(welcome)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/内部身份说明|第二段内部规则|执行规范|仅供模型使用|拼装提示词中的问候/);
  expect(screen.queryByText(fallback)).toBeNull();
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
  expect(agent.messages).toEqual([]);
  expect(readAgent).toHaveBeenCalledWith(agentId);
  expect(readAgent).toHaveBeenCalledTimes(1);
});

it.each(['auto', 'off'])('AC7–9 %s 恢复历史后以真实消息为准，只有 auto 可手动重放结果', async (mode) => {
  readAgent.mockResolvedValue(configured(mode));
  await mount();
  expect(screen.getByText(welcome)).toBeVisible();
  await act(async () => { fireEvent.click(button('历史计划')); });
  expect(screen.getByText('上次提交的任务')).toBeVisible();
  expect(screen.queryByText(welcome)).toBeNull();
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
  expect(readAgent).toHaveBeenCalledTimes(1);
  expect(workbench()).toBeNull();
  if (mode === 'auto') {
    fireEvent.click(button('展开工作台'));
    expect(workbench()).toHaveTextContent('进度报告');
  } else {
    expectNoWorkbench();
  }
});

it.each(['agent', 'role-agent'])('AC9 %s 只发送一次初始任务，不追加欢迎语', async (agentType) => {
  readAgent.mockResolvedValue(configured('auto'));
  await mount(agentType, '生成本周计划');
  expect(agent.sendMessageStream).toHaveBeenCalledTimes(1);
  expect(agent.sendMessageStream.mock.calls[0]?.[0]).toBe('生成本周计划');
  expect(screen.queryByText(welcome)).toBeNull();
  expect(screen.queryByText(fallback)).toBeNull();
});

it.each([
  ['缺少设置', '# 规划师\n\n内部身份说明'],
  ['非法模式且欢迎语为空', '---\nworkbench: invalid\n---\n## 欢迎语\n\n## 执行规范\n仅供模型使用'],
  ['仅有嵌套配置和正文', '---\nmeta:\n  workbench: always\n---\n\nworkbench: off'],
  ['读取失败', null],
  ['读取抛错', new Error('读取异常')],
] as const)('AC9 %s 时普通助手沿用默认问候和按需工作台', async (_, source) => {
  if (source instanceof Error) {
    readAgent.mockRejectedValue(source);
  } else {
    readAgent.mockResolvedValue(source === null
      ? { success: false, timestamp: new Date().toISOString() }
      : agentFile(source));
  }
  await mount();
  expect(screen.getByText(fallback)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/内部身份说明|仅供模型使用|拼装提示词中的问候/);
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
  expectNoWorkbench();
  emitReport();
  expect(workbench()).toHaveTextContent('进度报告');
});

it.each(['没有欢迎语', '读取异常'])('AC9 %s 时角色等待读取结束，只发起一次原有自我介绍', async (scenario) => {
  const pending = Promise.withResolvers<ContentResponse>();
  readAgent.mockReturnValue(pending.promise);
  await mount('role-agent');
  expect(agent.sendMessageStream).not.toHaveBeenCalled();
  expect(readAgent).toHaveBeenCalledWith(agentId);
  await act(async () => {
    if (scenario === '读取异常') {
      pending.reject(new Error('读取异常'));
    } else {
      pending.resolve(agentFile('# 规划师\n\n内部身份说明'));
    }
  });
  fireEvent.click(button('收起会话列表'));
  expect(agent.sendMessageStream).toHaveBeenCalledTimes(1);
  expect(agent.sendMessageStream.mock.calls[0]?.[0]).toContain('自我介绍');
});

it('AC9 切换 Agent 后迟到的配置不能覆盖当前欢迎语和工作台模式', async () => {
  const pending = Promise.withResolvers<ContentResponse>();
  readAgent.mockReturnValueOnce(pending.promise).mockResolvedValue(configured('off', '当前助手问候'));
  const dialog = render(<AgentDialogContent agentId={agentId} />);
  await act(async () => { dialog.rerender(<AgentDialogContent agentId="writer" />); });
  expect(readAgent).toHaveBeenCalledWith(agentId);
  expect(screen.getByText('当前助手问候')).toBeVisible();
  expect(readAgent).toHaveBeenCalledWith('writer');
  await act(async () => pending.resolve(configured('always', '旧助手问候')));
  expect(screen.getByText('当前助手问候')).toBeVisible();
  expect(screen.queryByText('旧助手问候')).toBeNull();
  expectNoWorkbench();
});
