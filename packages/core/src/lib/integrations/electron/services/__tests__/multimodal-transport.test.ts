import { beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadWorkspaceFiles } from '../workspace';
import { sendProjectAgentMessage } from '../agent-project';
import { sendCollaborationMessage } from '../collaboration';
const ipc = vi.hoisted(() => ({ electron: false, invoke: vi.fn(), on: vi.fn(), unsubscribe: vi.fn() }));
vi.mock('../../env', () => ({ isElectron: () => ipc.electron, getIpcRenderer: () => ({ invoke: ipc.invoke, on: ipc.on }) }));
beforeEach(() => { ipc.electron = false; vi.stubGlobal('fetch', vi.fn()); });
const images = [{ path: 'a.png', name: 'a.png', mimeType: 'image/png' as const }];
describe('multimodal HTTP transport', () => {
  it('decodes IPC base64 into actual binary multipart data and keeps MIME for Web uploads', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: { files: [] } }) } as Response);
    await uploadWorkspaceFiles({ basePath: '/work', files: [{ name: 'a.png', content: 'iVBORw0KGgo=', encoding: 'base64', mimeType: 'image/png' }] });
    const body = vi.mocked(fetch).mock.calls[0]![1]!.body as FormData;
    const image = body.get('files') as File;
    expect(image.type).toBe('image/png');
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = reject; reader.readAsArrayBuffer(image);
    });
    expect([...new Uint8Array(bytes)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });
  it('forwards pure-image project payloads and preserves server rejection text', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({ error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } }) } as Response);
    await expect(sendProjectAgentMessage({ projectId: 'p', content: '', images })).rejects.toThrow('当前模型不支持图片识别');
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toMatchObject({ content: '', images });
  });
  it('forwards collaboration sixth-argument images and keeps the exact structured error', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({ error: { message: '当前模型不支持图片识别' } }) } as Response);
    await expect(sendCollaborationMessage('s', '', undefined, undefined, undefined, images)).rejects.toThrow(/^当前模型不支持图片识别$/);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]!.body))).toMatchObject({ message: '', images });
  });
});

it('releases the project IPC subscription when image acceptance is rejected', async () => {
  ipc.electron = true;
  ipc.on.mockReturnValue(ipc.unsubscribe);
  ipc.invoke.mockResolvedValue({ success: false, error: { code: 'VISION_NOT_SUPPORTED', message: '当前模型不支持图片识别' } });
  const result = await sendProjectAgentMessage({ projectId: 'p', content: '', images });
  expect(result.success).toBe(false);
  expect(ipc.unsubscribe).toHaveBeenCalled();
  expect(ipc.invoke).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ content: '', images }));
});
