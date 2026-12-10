import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MultiAgentLauncher } from '@originos/core/modules/collaboration-runtime/ui/MultiAgentLauncher';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { useFileUpload } from '@/lib/hooks/use-file-upload';
import { sendCollaborationMessage } from '@originos/core/lib/integrations/electron/services/collaboration';
import { uploadWorkspaceFiles } from '@originos/core/lib/integrations/electron/services/workspace';
vi.mock('@originos/core/modules/collaboration-runtime/ui/TopologyGraph', () => ({ TopologyGraph: () => null }));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({ subscribeCollaborationEvents: () => () => {}, sendCollaborationMessage: vi.fn(), getCollaborationTopology: vi.fn().mockResolvedValue({ success: false }), createCollaborationSession: vi.fn(), executeCollaborationSession: vi.fn() }));
vi.mock('@originos/core/lib/integrations/electron/services/workspace', () => ({ uploadWorkspaceFiles: vi.fn() }));
it('uses the session attachments root and forwards pure images as the sixth service argument', async () => {
  vi.mocked(uploadWorkspaceFiles).mockResolvedValue({ success: true, timestamp: '', data: { files: [{ name: 'a.png', path: 'a.png', size: 1 }] } });
  vi.mocked(sendCollaborationMessage).mockResolvedValue({ success: false, timestamp: '', error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } });
  render(<MultiAgentLauncher projectId="p" projectName="项目" initialSessionId="s" conversationOnly uiDeps={{
    ChatInputBar, useFileUpload, MarkdownContent: ({ content }) => <p>{content}</p>, AskUserQuestionComponent: () => null, parseAskUserQuestion: () => null, removeYamlBlock: text => text,
  }} />);
  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
  const file = new File(['x'], 'a.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1]).buffer });
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(sendCollaborationMessage).toHaveBeenCalledWith('s', '', undefined, undefined, undefined, [{ name: 'a.png', path: 'a.png', mimeType: 'image/png' }]));
  expect(uploadWorkspaceFiles).toHaveBeenCalledWith(expect.objectContaining({ basePath: 'data/projects/p/collaboration-sessions/s/attachments' }));
  expect(await screen.findAllByText('当前模型不支持图片识别')).not.toHaveLength(0);
  expect(screen.getByText('a.png')).toBeInTheDocument();
});
