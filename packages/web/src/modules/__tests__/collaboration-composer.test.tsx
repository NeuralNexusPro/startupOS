import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MultiAgentLauncher } from '@originos/core/modules/collaboration-runtime/ui/MultiAgentLauncher';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { ChatComposerLayout, ChatComposerSpacer } from '@/components/ui/chat-composer-layout';
import { useFileUpload } from '@/lib/hooks/use-file-upload';
import { sendCollaborationMessage } from '@originos/core/lib/integrations/electron/services/collaboration';
import { uploadWorkspaceFiles } from '@originos/core/lib/integrations/electron/services/workspace';
vi.mock('@originos/core/modules/collaboration-runtime/ui/TopologyGraph', () => ({ TopologyGraph: () => null }));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({ subscribeCollaborationEvents: () => () => {}, sendCollaborationMessage: vi.fn(), getCollaborationTopology: vi.fn().mockResolvedValue({ success: false }), createCollaborationSession: vi.fn(), executeCollaborationSession: vi.fn() }));
vi.mock('@originos/core/lib/integrations/electron/services/workspace', () => ({ uploadWorkspaceFiles: vi.fn() }));
it('uses the session attachments root and forwards pure images as the sixth service argument', async () => {
  vi.mocked(uploadWorkspaceFiles).mockResolvedValue({ success: true, timestamp: '', data: { files: [{ name: 'a.png', path: 'a.png', size: 1 }] } });
  vi.mocked(sendCollaborationMessage).mockResolvedValue({ success: false, timestamp: '', error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } });
  const { container } = render(<MultiAgentLauncher projectId="p" projectName="项目" initialSessionId="s" conversationOnly uiDeps={{
    ChatInputBar, ChatComposerLayout, ChatComposerSpacer, useFileUpload, MarkdownContent: ({ content }) => <p>{content}</p>, AskUserQuestionComponent: () => null, parseAskUserQuestion: () => null, removeYamlBlock: text => text,
  }} />);
  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
  expect(screen.getByRole('textbox').closest('[data-chat-composer-overlay]')).toBe(container.querySelector('[data-chat-composer-overlay]'));
  expect(container.querySelector('[data-chat-composer-overlay]')).toHaveClass('bg-transparent', 'pointer-events-none');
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

it('keeps formal HITL controls in flow and preserves both decisions and text-only feedback', async () => {
  const onFormalHitlReply = vi.fn().mockResolvedValue(false);
  const { container } = render(<MultiAgentLauncher projectId="p" projectName="项目" initialSessionId="hitl-session" conversationOnly
    initialEvents={[{ id: 'formal-hitl:request', sessionId: 'hitl-session', seq: 1, type: 'HUMAN_REVIEW_REQUEST', source: 'worker', timestamp: '2026-12-10T00:00:00Z', payload: {
      question: '是否继续？', runId: 'run', requestId: 'request', attemptId: 'attempt', leaseEpoch: 1, options: ['approve', 'reject'],
    } }]}
    onFormalHitlReply={onFormalHitlReply}
    uiDeps={{ ChatInputBar, ChatComposerLayout, ChatComposerSpacer, useFileUpload, MarkdownContent: ({ content }) => <p>{content}</p>, AskUserQuestionComponent: () => null, parseAskUserQuestion: () => null, removeYamlBlock: text => text }}
  />);
  const approve = await screen.findByRole('button', { name: '批准并继续' });
  expect(approve.closest('[data-chat-composer-layout]')).toBeNull();
  expect(container.querySelector('[data-chat-composer-overlay]')).toBeEmptyDOMElement();
  expect(screen.getAllByRole('textbox')).toHaveLength(1);
  fireEvent.click(approve);
  await waitFor(() => expect(onFormalHitlReply).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'request' }), 'approve'));
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  await waitFor(() => expect(onFormalHitlReply).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'request' }), 'reject'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '先修改' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(onFormalHitlReply).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'request' }), '先修改'));
  expect(screen.getByRole('textbox')).toHaveValue('先修改');
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { files: [new File(['x'], 'test.png', { type: 'image/png' })] } });
  expect(await screen.findByText('当前输入不支持图片附件')).toBeInTheDocument();
});
