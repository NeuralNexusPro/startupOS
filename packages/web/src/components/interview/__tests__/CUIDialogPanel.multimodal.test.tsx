import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CUIDialogPanel } from '../CUIDialogPanel';
import { uploadWorkspaceFiles } from '@originos/core/lib/integrations/electron/services/workspace';
vi.mock('@/components/ui/chat', () => ({ ChatMessageList: () => null }));
vi.mock('@originos/core/lib/integrations/electron/services/workspace', () => ({ uploadWorkspaceFiles: vi.fn() }));
beforeEach(() => { vi.mocked(uploadWorkspaceFiles).mockResolvedValue({ success: true, timestamp: '', data: { files: [{ name: 'a.png', path: 'a.png', size: 1, mimeType: 'image/png' }] } }); });
async function paste() {
  const file = new File(['x'], 'a.png', { type: 'image/png' });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1]).buffer });
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }], files: [file] } });
  await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled());
}
it('passes pure-image refs through the shared interview/solution panel and retains failed drafts', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('当前模型不支持图片识别')).mockResolvedValue(undefined);
  render(<CUIDialogPanel sessionId="s" messages={[]} isLoading={false} uploadBasePath="/work" onSendMessage={send} />);
  await paste();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '# 原文\n  内容' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByText('当前模型不支持图片识别')).toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('# 原文\n  内容');
  expect(screen.getByText('a.png')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(screen.queryByText('a.png')).toBeNull());
  expect(send).toHaveBeenLastCalledWith('', [{ name: 'a.png', path: 'a.png', mimeType: 'image/png' }]);
});
it('blocks disabled vision locally while keeping the image', async () => {
  const send = vi.fn();
  render(<CUIDialogPanel sessionId="s" messages={[]} isLoading={false} uploadBasePath="/work" supportsVision={false} onSendMessage={send} />);
  await paste();
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByText('当前模型不支持图片识别')).toBeInTheDocument();
  expect(send).not.toHaveBeenCalled(); expect(screen.getByText('a.png')).toBeInTheDocument();
});
