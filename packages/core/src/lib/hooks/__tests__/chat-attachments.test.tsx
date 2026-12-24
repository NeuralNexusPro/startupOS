import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { composeChatAttachments, relativeUploadPath, useChatAttachments } from '../use-file-upload';
import { uploadWorkspaceFiles } from '../../integrations/electron/services/workspace';
vi.mock('../../integrations/electron/services/workspace', () => ({ uploadWorkspaceFiles: vi.fn() }));
const upload = vi.mocked(uploadWorkspaceFiles);
function file(name = 'a.png', type = 'image/png') {
  const result = new File(['image'], name, { type });
  Object.defineProperty(result, 'arrayBuffer', { value: async () => new TextEncoder().encode('image').buffer });
  return result;
}
function receipt(name: string) {
  return { success: true, data: { files: [{ name, path: name, size: 5 }] }, timestamp: '' };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
beforeEach(() => { upload.mockReset(); });
describe('chat attachments', () => {
  it('accepts relative receipts and converts authorized absolute receipts, refusing traversal or sibling roots', () => {
    expect(relativeUploadPath('/work/session/a.png', '/work/session')).toBe('a.png');
    expect(relativeUploadPath('a.png', 'data/projects/p')).toBe('a.png');
    expect(relativeUploadPath('C:\\work\\a.png', 'C:\\work')).toBe('a.png');
    expect(() => relativeUploadPath('/work/session2/a.png', '/work/session')).toThrow();
    expect(() => relativeUploadPath('../a.png', '/work/session')).toThrow();
  });
  it('sends image-only content as typed refs and keeps documents as textual attachments', () => {
    const image = { name: 'a.png', path: 'a.png', size: 5, mimeType: 'image/png' };
    expect(composeChatAttachments('', [image])).toEqual({ content: '', images: [{ name: 'a.png', path: 'a.png', mimeType: 'image/png' }] });
    expect(composeChatAttachments('  # title\n  code', [image, { name: 'a.pdf', path: 'a.pdf', size: 5 }]).content).toBe('[附件: a.pdf (a.pdf)]\n  # title\n  code');
    expect(() => composeChatAttachments('', [{ ...image, mimeType: 'image/svg+xml' }])).toThrow('不支持');
    expect(() => composeChatAttachments('', [{ ...image, size: 11 * 1024 * 1024 }])).toThrow('10 MiB');
  });
  it('pairs renamed receipts with the original files in order without changing the composer or send payload', async () => {
    const first = file(), second = file(), pdf = file('notes.pdf', 'application/pdf');
    const receipts = [
      { name: 'a.png', path: 'a.png', size: 5, mimeType: 'image/png' },
      { name: 'a-1.png', path: 'a-1.png', size: 5, mimeType: 'image/png' },
      { name: 'notes.pdf', path: 'notes.pdf', size: 5, mimeType: 'application/pdf' },
    ];
    upload.mockResolvedValueOnce({ success: true, data: { files: receipts }, timestamp: '' });
    const { result } = renderHook(() => useChatAttachments('/work', 'a'));
    await act(() => result.current.handleUpload([first, second, pdf]));
    expect(result.current.uploadedFiles).toEqual(receipts);
    expect(result.current.sentFiles[0]?.source).toBe(first);
    expect(result.current.sentFiles[1]?.source).toBe(second);
    expect(result.current.sentFiles[2]?.source).toBe(pdf);
    act(() => result.current.onRemoveFile(0));
    const { sentFiles } = result.current;
    expect(sentFiles).toEqual([{ ...receipts[1], source: second }, { ...receipts[2], source: pdf }]);
    expect(sentFiles[0]?.source).toBe(second);
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await act(async () => { expect(await result.current.submit('read', send)).toBe(false); });
    expect(result.current.sentFiles).toEqual(sentFiles);
    await act(async () => { expect(await result.current.submit('read', send)).toBe(true); });
    expect(send).toHaveBeenCalledWith('[附件: notes.pdf (notes.pdf)]\nread', [{ name: 'a-1.png', path: 'a-1.png', mimeType: 'image/png' }]);
    expect(result.current.sentFiles).toEqual([]);
    expect(sentFiles).toHaveLength(2);
  });
  it('keeps metadata-only upload adapters working without inventing display files', async () => {
    const receipt = { name: 'notes.pdf', path: 'notes.pdf', size: 5 };
    const { result } = renderHook(() => useChatAttachments('/work', 'a', options => async () => {
      options.onUploaded?.([receipt]);
    }));
    await act(() => result.current.handleUpload());
    expect(result.current.uploadedFiles).toEqual([receipt]);
    expect(result.current.sentFiles).toEqual([]);
    const send = vi.fn();
    await act(async () => { await result.current.submit('read', send); });
    expect(send).toHaveBeenCalledWith('[附件: notes.pdf (notes.pdf)]\nread', []);
  });
  it('retains attachments on rejection and clears only the submitted files after acceptance', async () => {
    upload.mockImplementation(async request => receipt(request.files[0]!.name));
    const { result } = renderHook(() => useChatAttachments('/work', 'a'));
    await act(() => result.current.handleUpload([file()]));
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ files: [expect.objectContaining({ mimeType: 'image/png' })] }));
    const send = vi.fn().mockRejectedValue(new Error('当前模型不支持图片识别'));
    await act(async () => { await expect(result.current.submit('', send)).rejects.toThrow('当前模型不支持图片识别'); });
    expect(result.current.uploadedFiles).toHaveLength(1);
    expect(result.current.sentFiles).toHaveLength(1);
    const accepted = deferred<boolean>();
    send.mockReturnValue(accepted.promise);
    let submission!: Promise<boolean>;
    act(() => { submission = result.current.submit('', send); });
    await act(() => result.current.handleUpload([file('b.png')]));
    await act(async () => { accepted.resolve(true); await submission; });
    expect(result.current.uploadedFiles.map(f => f.name)).toEqual(['b.png']);
    expect(result.current.sentFiles.map(f => f.source.name)).toEqual(['b.png']);
    expect(send).toHaveBeenCalledWith('', [{ path: 'a.png', name: 'a.png', mimeType: 'image/png' }]);
  });
  it('keeps upload state busy until all concurrent operations settle', async () => {
    const a = deferred<ReturnType<typeof receipt>>(), b = deferred<ReturnType<typeof receipt>>();
    upload.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { result } = renderHook(() => useChatAttachments('/work', 'a'));
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => { first = result.current.handleUpload([file()]); second = result.current.handleUpload([file('b.png')]); });
    expect(result.current.uploading).toBe(true);
    await act(async () => { a.resolve(receipt('a.png')); await first; });
    expect(result.current.uploading).toBe(true);
    expect(await result.current.submit('', vi.fn())).toBe(false);
    await act(async () => { b.resolve(receipt('b.png')); await second; });
    expect(result.current.uploading).toBe(false);
    expect(result.current.uploadedFiles).toHaveLength(2);
  });
  it('preserves late uploads in their original draft and restores them on return', async () => {
    const a = deferred<ReturnType<typeof receipt>>(); upload.mockReturnValueOnce(a.promise);
    const { result, rerender } = renderHook(({ key }) => useChatAttachments('/work/' + key, key), { initialProps: { key: 'a' } });
    let pending!: Promise<void>;
    await act(async () => { pending = result.current.handleUpload([file()]); });
    rerender({ key: 'b' });
    await act(async () => { a.resolve(receipt('a.png')); await pending; });
    expect(result.current.uploadedFiles).toHaveLength(0);
    expect(result.current.sentFiles).toEqual([]);
    expect(result.current.uploading).toBe(false);
    rerender({ key: 'a' });
    expect(result.current.uploadedFiles).toHaveLength(1);
    expect(result.current.sentFiles[0]?.source.name).toBe('a.png');
    expect(result.current.uploading).toBe(false);
  });
  it('retains failed files for retry and blocks incomplete sends', async () => {
    upload.mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(receipt('a.png'));
    const { result } = renderHook(() => useChatAttachments('/work', 'a'));
    const source = file();
    await act(async () => { await expect(result.current.handleUpload([source])).rejects.toThrow('network down'); });
    expect(result.current.uploadedFiles).toHaveLength(1);
    expect(result.current.sentFiles).toEqual([]);
    expect(result.current.uploadError).toBe('network down');
    expect(await result.current.submit('text', vi.fn())).toBe(false);
    await act(() => result.current.handleUpload());
    expect(result.current.uploadedFiles).toEqual([{ name: 'a.png', path: 'a.png', size: 5, mimeType: 'image/png' }]);
    expect(result.current.sentFiles[0]?.source).toBe(source);
    expect(result.current.uploadError).toBeNull();
  });
});
