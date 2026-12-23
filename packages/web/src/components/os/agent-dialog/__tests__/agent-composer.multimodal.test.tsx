import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ send: vi.fn(), restore: vi.fn(), initialize: vi.fn(), subscribe: vi.fn(() => () => {}), setStatus: vi.fn(), upload: vi.fn() }));
vi.mock('@originos/core/lib/integrations/pi-agent/hooks', () => ({ usePiAgent: () => ({
  initialize: mocks.initialize, sendMessageStream: mocks.send, isInitialized: true, isRunning: false, isThinking: false, isRestoring: false,
  workingDirectory: '/actual/agent', modelCapability: { provider: 'openai-compatible', model: 'vision', supportsVision: true },
  uiState: {}, messages: [], abort: vi.fn(), subscribe: mocks.subscribe, restoreSession: mocks.restore,
}) }));
vi.mock('@/store/agentRegistry', () => ({ useAgentRegistryStore: (selector: (state: object) => unknown) => selector({ agents: {}, setAgentStatus: mocks.setStatus }) }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: () => ({}), loadFromServer: async () => true };
  return {
    useSessionVision: () => true,
    useSettingsStore: (selector: (state: typeof settings) => unknown) => selector(settings),
  };
});
vi.mock('@originos/core/lib/integrations/pi-agent/client', () => ({ normalizeRuntimeLLMConfig: () => ({}) }));
vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({ launchEntry: async () => ({ success: true, data: { baseDir: '/actual/agent' } }) }));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: vi.fn().mockResolvedValue({ success: true, data: { content: '' } }),
  bindAgentWindowSession: vi.fn().mockResolvedValue({ success: true }),
  deleteAgentSession: vi.fn(),
  listAgentSessions: async () => ({ success: true, data: { sessions: [{ sessionId: 's', messageCount: 0 }] } }),
}));
vi.mock('@originos/core/lib/integrations/electron/services/workspace', () => ({ uploadWorkspaceFiles: mocks.upload }));
vi.mock('../MessageList', () => ({ default: () => null }));
vi.mock('../StatusIndicator', () => ({ default: () => null }));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: () => null }));
vi.mock('@/components/os/EntryExportButton', () => ({ EntryExportButton: () => null }));
vi.mock('@/services/AppWindowManager', () => ({ AppWindowManager: {} }));
vi.mock('../use-agent-task-runtime', () => ({ supportsAgentTaskRuntime: () => false, useAgentTaskRuntime: () => ({ blocksChat: false, hasActiveTask: false }) }));
const { default: AgentDialogContent } = await import('../AgentDialogContent');
beforeEach(() => { mocks.send.mockReset().mockResolvedValue(undefined); mocks.upload.mockResolvedValue({ success: true, data: { files: [{ name: 'a.png', path: '/actual/agent/a.png', size: 1 }] } }); });
it('uses the actual agent working directory, submits pure images and retains attachments on failure', async () => {
  render(<AgentDialogContent agentId="agent" agentType="agent" />);
  await waitFor(() => expect(mocks.initialize).toHaveBeenCalled());
  const file = new File(['x'], 'a.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1]).buffer });
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled());
  mocks.send.mockRejectedValueOnce(new Error('当前模型不支持图片识别'));
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByText('当前模型不支持图片识别')).toBeInTheDocument();
  expect(screen.getByText('a.png')).toBeInTheDocument();
  expect(mocks.upload).toHaveBeenCalledWith(expect.objectContaining({ basePath: '/actual/agent' }));
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(screen.queryByText('a.png')).toBeNull());
  expect(mocks.send).toHaveBeenLastCalledWith('', [{ path: 'a.png', name: 'a.png', mimeType: 'image/png' }]);
});
