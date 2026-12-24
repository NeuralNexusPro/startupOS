import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatMessageList } from '../chat/ChatMessageList';
import { HistoryAttachments, SentAttachments } from '../chat/SentAttachments';

let serial = 0;
const createObjectURL = vi.fn((_blob: Blob) => `blob:local-${++serial}`);
const revokeObjectURL = vi.fn();

beforeEach(() => {
  serial = 0;
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type Attachment = React.ComponentProps<typeof SentAttachments>['files'][number];

function attachment(name: string, mimeType: string, size = 4): Attachment {
  const source = new File([new Uint8Array(size)], name, { type: mimeType });
  return { name, path: `uploads/${name}`, size: source.size, mimeType, source };
}

describe('sent attachments in the shared message list', () => {
  it('keeps the user slot above the text bubble, preserves raw text and ignores assistant slots', () => {
    const file = attachment('说明.pdf', 'application/pdf');
    const text = '  请核对\n第二页  ';
    const timestamp = new Date(2026, 11, 10, 13, 15).getTime();
    render(
      <ChatMessageList
        messages={[
          { role: 'user', content: '[附件: 保留用户原文]' },
          { role: 'user', content: text, timestamp, userAttachments: <SentAttachments files={[file]} /> },
          { role: 'assistant', content: '收到', userAttachments: <span>不应展示</span> },
        ]}
        isLoading={false}
        isThinking={false}
        showTimestamps
      />
    );
    expect(screen.queryByText('不应展示')).toBeNull();
    expect(screen.getByText('[附件: 保留用户原文]').closest('.bg-primary')).toBeTruthy();
    const group = screen.getByRole('list', { name: '已发送附件' });
    const body = screen.getByText(/请核对/);
    expect(body.textContent).toBe(text);
    expect(body.closest('.bg-primary')).toContainElement(screen.getByText('13:15'));
    expect(group.closest('.bg-primary')).toBeNull();
    expect(group.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows only the image and timestamp for a whitespace-only caption', () => {
    const file = attachment('截图.png', 'image/png');
    const { container } = render(
      <ChatMessageList
        messages={[
          {
            role: 'user',
            content: '  \n',
            timestamp: new Date(2026, 11, 10, 13, 16).getTime(),
            userAttachments: <SentAttachments files={[file]} />,
          },
        ]}
        isLoading={false}
        isThinking={false}
        showTimestamps
      />
    );
    expect(screen.getByRole('img', { name: file.name })).toHaveAttribute('src', 'blob:local-1');
    expect(screen.getByText('13:16')).toBeVisible();
    expect(container.querySelector('.bg-primary')).toBeNull();
  });

  it('follows late image growth at the tail without scrolling a reader away from history', () => {
    let frame: FrameRequestCallback;
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((callback: FrameRequestCallback) => {
        frame = callback;
        return 1;
      })
    );
    const file = attachment('图.png', 'image/png');
    const { container } = render(
      <ChatMessageList
        messages={[{ role: 'user', content: '', userAttachments: <SentAttachments files={[file]} /> }]}
        isLoading={false}
        isThinking={false}
      />
    );
    const scroll = container.querySelector('.overflow-y-auto') as HTMLDivElement;
    const scrollTo = vi.fn();
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 900, configurable: true },
      scrollTo: { value: scrollTo },
    });
    act(() => frame(0));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 900, behavior: 'auto' });
    Object.defineProperty(scroll, 'scrollHeight', { value: 1100 });
    fireEvent.load(screen.getByRole('img'));
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
    act(() => frame(0));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1100, behavior: 'auto' });

    fireEvent.scroll(scroll, { target: { scrollTop: 100 } });
    const requests = vi.mocked(requestAnimationFrame).mock.calls.length;
    fireEvent.load(screen.getByRole('img'));
    expect(requestAnimationFrame).toHaveBeenCalledTimes(requests);
  });

  it('keeps URLs stable across streaming updates and revokes them on replacement and unmount', () => {
    const file = attachment('快照.png', 'image/png');
    const conversation = (source: File, content: string): React.ReactElement => (
      <ChatMessageList
        messages={[
          {
            id: 'u1',
            role: 'user',
            content: '',
            userAttachments: <SentAttachments files={[{ ...file, source }]} />,
          },
          { id: 'a1', role: 'assistant', content, isStreaming: true },
        ]}
        isLoading={false}
        isThinking
      />
    );
    const { rerender, unmount } = render(conversation(file.source, '回'));
    rerender(conversation(file.source, '回复'));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    rerender(conversation(attachment(file.name, file.source.type).source, '新回复'));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:local-2');
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-2');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });
});

describe('SentAttachments', () => {
  it('preserves mixed upload order, including clipboard images with no extension, and releases removed files', () => {
    const image = attachment('截图', 'image/png');
    const file = attachment('说明.pdf', 'application/pdf');
    const { rerender } = render(<SentAttachments files={[image, file]} />);
    const [thumbnail, document] = screen.getAllByRole('link');
    expect(thumbnail).toContainElement(screen.getByRole('img', { name: image.name }));
    expect(document).toHaveTextContent(file.name);
    rerender(<SentAttachments files={[file]} />);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    expect(screen.getByRole('link')).toHaveAttribute('href', 'blob:local-2');
    rerender(<SentAttachments files={[]} />);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-2');
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('opens the exact file via keyboard or click, reports desktop failure and allows retry', async () => {
    const user = userEvent.setup();
    const file = attachment(`${'季度报告'.repeat(40)}.xlsx`, '', 2048);
    const onOpenFile = vi.fn().mockRejectedValueOnce(new Error('private path')).mockResolvedValue(undefined);
    render(<SentAttachments files={[file]} onOpenFile={onOpenFile} />);
    const card = screen.getByRole('button', { name: `打开 ${file.name}` });
    expect(card).toHaveAttribute('title', file.name);
    expect(within(card).getByText(file.name)).toHaveClass('truncate');
    expect(card).toHaveTextContent('XLSX');
    expect(card).toHaveTextContent('2 KB');
    await user.tab();
    expect(card).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onOpenFile).toHaveBeenCalledWith(file);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法打开文件');
    expect(screen.queryByText('private path')).toBeNull();
    await user.click(card);
    expect(onOpenFile).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('renders only local raster thumbnails and falls back to an actionable card on decode error', () => {
    const files = [
      { ...attachment('截图.PNG', 'image/png'), path: 'https://example.invalid/not-an-image' },
      attachment('照片.jpg', 'image/jpeg'),
      attachment('动图.gif', 'image/gif'),
      attachment('插图.webp', 'image/webp'),
    ];
    const onOpenFile = vi.fn().mockResolvedValue(undefined);
    render(<SentAttachments files={files} onOpenFile={onOpenFile} />);
    expect(screen.getAllByRole('img')).toHaveLength(4);
    files.forEach((file, index) => {
      const img = screen.getByRole('img', { name: file.name });
      expect(img).toHaveAttribute('src', `blob:local-${index + 1}`);
      expect(img).toHaveClass('object-contain', 'max-w-full');
    });
    fireEvent.error(screen.getByRole('img', { name: '截图.PNG' }));
    expect(screen.getAllByRole('img')).toHaveLength(3);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    fireEvent.click(screen.getByText('截图.PNG'));
    expect(onOpenFile).toHaveBeenCalledWith(files[0]);
  });

  it.each([
    ['报告.pdf', 'application/pdf', 'application/pdf'],
    ['日志.txt', 'text/plain;charset=utf-8', 'text/plain;charset=utf-8'],
    ['说明.md', 'text/markdown', 'text/plain;charset=utf-8'],
  ])('opens %s with a fixed preview MIME and no opener', (name, mime, expected) => {
    const file = attachment(name, mime);
    render(<SentAttachments files={[file]} />);
    const link = screen.getByRole('link', { name: `打开 ${name}` });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('href', 'blob:local-1');
    expect(link).not.toHaveAttribute('download');
    expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({ type: expected, size: file.size });
  });

  it.each([
    ['网页.html', 'text/html', 'text/html'],
    ['矢量.svg', 'image/svg+xml', 'image/svg+xml'],
    ['脚本.js', 'text/plain', 'text/plain'],
    ['压缩包.zip', 'application/zip', 'application/zip'],
    ['伪装.png', 'image/svg+xml', 'image/png'],
    ['伪装.pdf', 'application/pdf', 'text/html'],
    ['错配.webp', 'image/png', 'image/webp'],
  ])('forces a binary download for %s', (name, localType, mimeType) => {
    const file = { ...attachment(name, localType), mimeType };
    render(<SentAttachments files={[file]} />);
    const link = screen.getByRole('link', { name: `下载 ${name}` });
    expect(link).toHaveAttribute('download', name);
    expect(link).toHaveAttribute('href', 'blob:local-1');
    expect(link).not.toHaveAttribute('target');
    expect(screen.queryByRole('img')).toBeNull();
    expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({
      type: 'application/octet-stream',
      size: file.size,
    });
  });

  it('downgrades a broken web image to a download and releases both URLs', () => {
    const file = attachment('图.jpeg', 'image/jpeg');
    const { unmount } = render(<SentAttachments files={[file]} />);
    fireEvent.error(screen.getByRole('img'));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    expect(screen.getByRole('link')).toHaveAttribute('download', file.name);
    expect(createObjectURL.mock.calls[1]?.[0].type).toBe('application/octet-stream');
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-2');
  });

  it('keeps an unavailable web file local and provides readable feedback', () => {
    createObjectURL.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    render(<SentAttachments files={[attachment('文档.pdf', 'application/pdf')]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('无法读取附件');
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('HistoryAttachments', () => {
  const image = { name: '截图.png', path: 'https://example.invalid/raw', mimeType: 'image/png' };
  const pdf = { name: '报告.pdf', path: '报告.pdf' };
  const api = (index: number): string => `/api/attachments?index=${index}`;

  it('checks documents once and shares one Web image read between preview and link across renders', async () => {
    const files = [pdf, image, { name: '笔记.md', path: '笔记.md' }, { name: '模型.glb', path: '模型.glb' }, pdf];
    const stat = vi.fn(async (index: number) => Object.freeze({ size: index * 1024 }));
    const getUrl = vi.fn(api);
    const read = vi.fn().mockResolvedValue(new Blob(['png']));
    const view = (): React.ReactElement => (
      <HistoryAttachments
        files={files.map((file) => ({ ...file }))}
        scopeKey="a:1"
        statFile={(index) => stat(index)}
        getUrl={(index) => getUrl(index)}
        readImage={(index) => read(index)}
      />
    );
    const { rerender } = render(view());
    expect(screen.queryByRole('link', { name: '打开 报告.pdf' })).toBeNull();
    rerender(view());
    await screen.findByRole('link', { name: '下载 模型.glb' });
    rerender(view());
    expect(stat.mock.calls.flat()).toEqual([0, 2, 3, 4]);
    expect(getUrl.mock.calls.flat()).toEqual([0, 2, 3, 4]);
    expect(read.mock.calls).toEqual([[1]]);
    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([api(0), 'blob:local-1', api(2), api(3), api(4)]);
    expect(links[0]).toHaveTextContent('0 B');
    expect(links[4]).toHaveTextContent('4 KB');
    expect(screen.getByRole('img', { name: image.name })).toHaveAttribute('src', 'blob:local-1');
    for (const index of [0, 1, 2, 4]) {
      expect(links[index]).toHaveAttribute('target', '_blank');
      expect(links[index]).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(links[3]).toHaveAttribute('download', '模型.glb');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it('keeps missing, broken and unsafe entries non-interactive without losing their names or neighbors', async () => {
    const files = [{ ...pdf, size: 123 }, image, { ...pdf, name: '越界.pdf' }, { ...pdf, name: '正常.pdf' }];
    const statFile = vi.fn().mockRejectedValueOnce(new Error('private path')).mockResolvedValue({ size: 2 });
    render(
      <HistoryAttachments
        scopeKey="a:1"
        files={files}
        statFile={statFile}
        getUrl={(index) => index === 2 ? 'https://example.invalid/api/foreign' : api(index)}
        readImage={vi.fn().mockResolvedValue(new Blob(['png']))}
      />
    );
    await screen.findByRole('link', { name: '打开 正常.pdf' });
    fireEvent.error(screen.getByRole('img', { name: image.name }));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    for (const file of files.slice(0, 3)) {
      const row = screen.getByText(file.name).closest('li')!;
      expect(within(row).getByRole('alert')).toHaveTextContent('文件不可用');
      expect(within(row).queryByRole('link')).toBeNull();
    }
    expect(screen.getByRole('link')).toHaveAttribute('href', api(3));
    expect(screen.queryByText(/private path/)).toBeNull();
  });

  it('defers desktop images until visible, opens by index and disables only the failed entry', async () => {
    let notify: (entries: { isIntersecting: boolean }[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', vi.fn((callback: typeof notify) => {
      notify = callback;
      return { observe: vi.fn(), disconnect };
    }));
    const readImage = vi.fn().mockResolvedValue(new Blob(['png']));
    const onOpenFile = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('gone'));
    render(
      <HistoryAttachments
        scopeKey="a:1"
        files={[pdf, image]}
        statFile={vi.fn().mockResolvedValue({ size: 1024 })}
        readImage={readImage}
        onOpenFile={onOpenFile}
      />
    );
    const card = await screen.findByRole('button', { name: '打开 报告.pdf' });
    expect(readImage).not.toHaveBeenCalled();
    await act(async () => notify([{ isIntersecting: true }]));
    expect(disconnect).toHaveBeenCalled();
    expect(readImage).toHaveBeenCalledWith(1);
    const thumbnail = screen.getByRole('img');
    expect(thumbnail).toHaveAttribute('src', 'blob:local-1');
    fireEvent.click(thumbnail);
    fireEvent.click(card);
    expect(onOpenFile.mock.calls.flat()).toEqual([1, 0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('文件不可用');
    expect(screen.getByRole('button')).toContainElement(thumbnail);
    fireEvent.error(thumbnail);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(image.name)).toBeVisible();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
  });

  it('ignores late image reads across sessions and releases the URL on path change and unmount', async () => {
    let finish: (blob: Blob) => void;
    const late = new Promise<Blob>((resolve) => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(late).mockResolvedValue(new Blob(['new']));
    const view = (scopeKey: string, path = '截图.png'): React.ReactElement => (
      <HistoryAttachments
        scopeKey={scopeKey}
        files={[{ ...image, path }]}
        statFile={vi.fn()}
        readImage={(index) => read(index)}
        onOpenFile={vi.fn()}
      />
    );
    const { rerender, unmount } = render(view('a:1'));
    rerender(view('b:1'));
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:local-1');
    rerender(view('b:1'));
    await act(async () => finish(new Blob(['old'])));
    expect(read).toHaveBeenCalledTimes(2);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    rerender(view('b:1', '新截图.png'));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    expect(await screen.findByRole('img')).toHaveAttribute('src', 'blob:local-2');
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-2');
  });
});
