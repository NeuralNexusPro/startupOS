import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { useChatAttachments } from '@/lib/hooks/use-file-upload';

import { ChatInputBar } from '../chat-input-bar';

const image = { name: 'screenshot.png', size: 123, mimeType: 'image/png' };
const textbox = (): HTMLTextAreaElement => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '消息' });
const send = () => screen.getByRole('button', { name: '发送消息' });
const typeDraft = (value: string) =>
  fireEvent.change(textbox(), { target: { value } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clipboard(
  files: File[],
  text = '',
  includeItems = true
): DataTransfer {
  return {
    items: includeItems
      ? files.map((file) => ({
          kind: 'file',
          type: file.type,
          getAsFile: () => file,
        }))
      : [],
    files,
    getData: (type: string) =>
      type === 'text/plain' || type === 'text' ? text : '',
    types: ['text/plain', 'Files'],
  } as unknown as DataTransfer;
}

const png = () => new File(['png'], 'image.png', { type: 'image/png' });

describe('ChatInputBar', () => {
  it('keeps upload clickable when the conversation is locked and renders stop instead of send', () => {
    const onUpload = vi.fn();
    const onStop = vi.fn();
    render(
      <ChatInputBar
        onSubmit={vi.fn()}
        disabled
        isGenerating
        onUpload={onUpload}
        onStop={onStop}
      />
    );
    fireEvent.click(screen.getByTitle('上传文件'));
    fireEvent.click(screen.getByRole('button', { name: '停止生成' }));
    expect(onUpload).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(textbox()).toBeDisabled();
    expect(
      screen.queryByRole('button', { name: '发送消息' })
    ).not.toBeInTheDocument();
  });

  it('opens the native file picker from the shared attachment button', () => {
    function Composer() {
      const attachments = useChatAttachments('/work', 'session');
      return <ChatInputBar onSubmit={vi.fn()} onUpload={attachments.handleUpload} />;
    }
    const click = vi.spyOn(HTMLInputElement.prototype, 'click');
    try {
      render(<Composer />);
      fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
      expect(click).toHaveBeenCalledTimes(1);
      expect(click.mock.instances[0]).toBe(document.querySelector('input[type="file"][multiple]'));
    } finally {
      click.mockRestore();
    }
  });

  it('shows the reason when the file picker cannot open', async () => {
    const onUpload = vi.fn().mockRejectedValue(new Error('会话工作目录尚未就绪'));
    render(<ChatInputBar onSubmit={vi.fn()} onUpload={onUpload} />);
    fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
    expect(await screen.findByText('会话工作目录尚未就绪')).toBeInTheDocument();
  });

  it('disables upload and send while an external upload is in progress', () => {
    const onUpload = vi.fn();
    render(
      <ChatInputBar
        onSubmit={vi.fn()}
        onUpload={onUpload}
        uploading
        uploadedFiles={[image]}
      />
    );
    typeDraft('hello');
    fireEvent.click(screen.getByTitle('上传文件'));
    expect(onUpload).not.toHaveBeenCalled();
    expect(send()).toBeDisabled();
    expect(screen.getByText('上传中...')).toBeInTheDocument();
  });

  it('renders the optional task action with an accessible tooltip', () => {
    const onCreateTask = vi.fn();
    const { rerender } = render(
      <ChatInputBar onSubmit={vi.fn()} onCreateTask={onCreateTask} />
    );
    fireEvent.click(screen.getByRole('button', { name: '创建任务' }));
    expect(onCreateTask).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tooltip')).toHaveTextContent('创建任务');
    rerender(
      <ChatInputBar onSubmit={vi.fn()} onCreateTask={onCreateTask} disabled />
    );
    expect(screen.getByRole('button', { name: '创建任务' })).toBeDisabled();
  });

  it('offers only applicable actions without command, voice or model controls', () => {
    render(<ChatInputBar onSubmit={vi.fn()} />);
    expect(
      screen
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'))
    ).toEqual(['Markdown 预览', '发送消息']);
    expect(textbox()).toHaveAttribute('placeholder', '输入消息...');
  });

  it.each([false, true])(
    'uses a bounded two-line editor and theme-aware glass card (light=%s)',
    (lightBg) => {
      const { container } = render(
        <ChatInputBar onSubmit={vi.fn()} lightBg={lightBg} />
      );
      expect(textbox()).toHaveAttribute('rows', '2');
      expect(textbox()).toHaveFocus();
      expect(textbox()).toHaveClass('max-h-60', 'overflow-y-auto', 'min-w-0');
      expect(textbox()).toHaveClass(
        lightBg ? 'text-foreground' : 'text-text-primary'
      );
      expect(container.querySelector('.backdrop-blur-3xl')).toHaveClass(
        'rounded-3xl',
        'border',
        'shadow-lg',
        lightBg ? 'supports-[backdrop-filter:blur(0)]:bg-card/85' : 'supports-[backdrop-filter:blur(0)]:bg-inputDark/85'
      );
      expect(container.querySelector('[style]')).toBeNull();
    }
  );

  it('grows for wrapped content, caps native rows and shrinks back to two lines', () => {
    render(<ChatInputBar onSubmit={vi.fn()} />);
    const element = textbox();
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      value: 120,
    });
    typeDraft('wrapped content');
    expect(element).toHaveAttribute('rows', '5');
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      value: 1200,
    });
    typeDraft('long wrapped content');
    expect(element).toHaveAttribute('rows', '10');
    Object.defineProperty(element, 'scrollHeight', {
      configurable: true,
      get: () => element.rows * 24,
    });
    typeDraft('');
    expect(element).toHaveAttribute('rows', '2');
  });

  it('inserts Shift+Enter and sends raw Markdown including indentation and trailing whitespace', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<ChatInputBar onSubmit={onSubmit} />);
    typeDraft('  first');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(textbox()).toHaveValue('  first\n');
    expect(onSubmit).not.toHaveBeenCalled();
    const raw = '  first\n\n```ts\n    const x = 1;\n```\n  ';
    typeDraft(raw);
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(raw);
    expect(textbox()).toHaveValue('');
  });

  it('leaves controlled draft ownership with the caller and counts only trimmed code points', async () => {
    const onSubmit = vi.fn();
    const onValueChange = vi.fn();
    const props = { inputLabel: '任务说明', submitLabel: '发送', onSubmit, onValueChange, maxCharacters: 2 };
    const { rerender } = render(<ChatInputBar {...props} value="中文图" />);
    const input = screen.getByRole('textbox', { name: '任务说明' });
    const button = screen.getByRole('button', { name: '发送' });
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(button).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    const value = ' 雾🌁 ';
    fireEvent.change(input, { target: { value } });
    expect(onValueChange).toHaveBeenCalledWith(value);
    rerender(<ChatInputBar {...props} value={value} />);
    expect(screen.getByText('2 / 2')).toBeVisible();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeEnabled());
    expect(onSubmit).toHaveBeenCalledWith(value);
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue(value);
  });

  it('does not send IME candidate confirmations, including native composing and keyCode 229', async () => {
    const onSubmit = vi.fn();
    render(<ChatInputBar onSubmit={onSubmit} />);
    typeDraft('中文');
    fireEvent.compositionStart(textbox());
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    fireEvent.compositionEnd(textbox());
    fireEvent.keyDown(textbox(), { key: 'Enter', isComposing: true });
    fireEvent.keyDown(textbox(), { key: 'Enter', keyCode: 229 });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(textbox()).toHaveValue(''));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('中文');
  });

  it('rejects whitespace-only drafts and document-only drafts but accepts uploaded image-only messages', async () => {
    const onSubmit = vi.fn();
    const { rerender } = render(
      <ChatInputBar
        onSubmit={onSubmit}
        uploadedFiles={[{ name: 'notes.txt', size: 10 }]}
      />
    );
    typeDraft('  \n');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    expect(send()).toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();
    typeDraft('');
    rerender(
      <ChatInputBar
        onSubmit={onSubmit}
        uploadedFiles={[image]}
        supportsVision
      />
    );
    fireEvent.click(send());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(''));
  });

  it('allows document-only sends on opt-in after upload and still checks mixed messages for vision support', async () => {
    const onSubmit = vi.fn();
    const doc = { name: 'part.step', path: 'part.step', size: 10 };
    const props = { onSubmit, allowFileOnly: true, supportsVision: false, uploadedFiles: [doc] };
    const { rerender } = render(<ChatInputBar {...props} uploadedFiles={[]} />);
    expect(send()).toBeDisabled();
    rerender(<ChatInputBar {...props} uploading />);
    expect(send()).toBeDisabled();
    rerender(<ChatInputBar {...props} uploadError="上传失败" />);
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    expect(send()).toBeDisabled();
    rerender(<ChatInputBar {...props} uploadedFiles={[doc, image]} />);
    fireEvent.click(send());
    expect(screen.getByText('当前模型不支持图片识别')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(<ChatInputBar {...props} />);
    fireEvent.click(send());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(''));
  });

  it('blocks image messages when capability is explicitly false, preserves attachments, and rechecks changes', async () => {
    const onSubmit = vi.fn();
    const onRemoveFile = vi.fn();
    const { rerender } = render(
      <ChatInputBar
        onSubmit={onSubmit}
        uploadedFiles={[image]}
        supportsVision={false}
        onRemoveFile={onRemoveFile}
      />
    );
    typeDraft('看图');
    fireEvent.click(send());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('当前模型不支持图片识别')).toBeInTheDocument();
    expect(textbox()).toHaveValue('看图');
    expect(screen.getByText(image.name)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: `移除附件 ${image.name}` })
    );
    expect(onRemoveFile).toHaveBeenCalledWith(0);
    rerender(
      <ChatInputBar
        onSubmit={onSubmit}
        uploadedFiles={[image]}
        supportsVision
      />
    );
    fireEvent.click(send());
    await waitFor(() => expect(textbox()).toHaveValue(''));
    expect(onSubmit).toHaveBeenCalledWith('看图');
  });

  it('detects legacy image names without MIME but does not gate ordinary text and documents', async () => {
    const onSubmit = vi.fn();
    const { rerender } = render(
      <ChatInputBar
        onSubmit={onSubmit}
        supportsVision={false}
        uploadedFiles={[{ name: 'IMAGE.PNG', size: 10 }]}
      />
    );
    fireEvent.click(send());
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(
      <ChatInputBar
        onSubmit={onSubmit}
        supportsVision={false}
        uploadedFiles={[
          { name: 'notes.txt', size: 10, mimeType: 'text/plain' },
        ]}
      />
    );
    typeDraft('read document');
    fireEvent.click(send());
    await waitFor(() => expect(textbox()).toHaveValue(''));
    expect(onSubmit).toHaveBeenCalledWith('read document');
  });

  it.each(['false', 'throw', 'reject'] as const)(
    'retains draft after submission %s',
    async (failure) => {
      const onSubmit = vi.fn(() => {
        if (failure === 'false') {
          return false;
        }
        if (failure === 'throw') {
          throw new Error('failure');
        }
        return Promise.reject(new Error('failure'));
      });
      render(<ChatInputBar onSubmit={onSubmit} />);
      typeDraft('preserve me');
      fireEvent.click(send());
      await waitFor(() => expect(send()).toBeEnabled());
      expect(textbox()).toHaveValue('preserve me');
      expect(screen.getByText(failure === 'false' ? /请重试/ : 'failure')).toBeInTheDocument();
    }
  );

  it('submits once while pending and preserves draft edits even when they return to the same text', async () => {
    const pending = deferred<boolean>();
    const onSubmit = vi.fn(() => pending.promise);
    render(<ChatInputBar onSubmit={onSubmit} />);
    typeDraft('first');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    expect(send()).toBeDisabled();
    expect(textbox()).toBeEnabled();
    typeDraft('new content');
    typeDraft('first');
    await act(async () => {
      pending.resolve(true);
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(textbox()).toHaveValue('first');
  });

  it('clears an unchanged draft only after successful asynchronous acceptance', async () => {
    const pending = deferred<void>();
    render(<ChatInputBar onSubmit={() => pending.promise} />);
    typeDraft('pending');
    fireEvent.click(send());
    expect(textbox()).toHaveValue('pending');
    await act(async () => {
      pending.resolve();
    });
    expect(textbox()).toHaveValue('');
  });

  it('isolates old submit and paste completions after A -> B -> A draft switches', async () => {
    const submit = deferred<boolean>();
    const paste = deferred<void>();
    const props = {
      onSubmit: () => submit.promise,
      onPasteFiles: () => paste.promise,
    };
    const { rerender } = render(<ChatInputBar {...props} draftKey="A" />);
    typeDraft('old');
    fireEvent.click(send());
    fireEvent.paste(textbox(), { clipboardData: clipboard([png()]) });
    rerender(<ChatInputBar {...props} draftKey="B" />);
    expect(textbox()).toHaveValue('');
    rerender(<ChatInputBar {...props} draftKey="A" />);
    typeDraft('new A');
    await act(async () => {
      submit.resolve(true);
      paste.reject(new Error('old upload'));
    });
    expect(textbox()).toHaveValue('new A');
    expect(send()).toBeEnabled();
    expect(screen.queryByText(/上传失败/)).not.toBeInTheDocument();
  });

  it('previews Markdown safely and returns to the unchanged raw source', () => {
    const raw =
      '# Title\n\n- one\n- two\n\n```js\n  const x = 1;\n```\n\n<script>alert(1)</script>\n\n<img src="https://tracker.test/a" onerror="alert(1)">\n\n[bad](javascript:alert%281%29) [safe](https://example.com)\n\n![remote](https://tracker.test/b.png)';
    const { container } = render(<ChatInputBar onSubmit={vi.fn()} />);
    typeDraft(raw);
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(container.querySelector('pre code')).toHaveTextContent(
      'const x = 1;'
    );
    expect(container.querySelector('script, img, iframe')).toBeNull();
    expect(screen.queryByRole('link', { name: 'bad' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'safe' })).toHaveAttribute(
      'rel',
      'noopener noreferrer'
    );
    expect(screen.getByText('[图片：remote，预览不加载]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '返回编辑' }));
    expect(textbox()).toHaveValue(raw);
  });

  it('keeps native mixed-text insertion and uploads each image once despite duplicate clipboard representations', async () => {
    const user = userEvent.setup();
    const onPasteFiles = vi.fn();
    const first = png();
    const second = png(); // Same name does not mean the same clipboard image.
    render(<ChatInputBar onSubmit={vi.fn()} onPasteFiles={onPasteFiles} />);
    await user.paste(clipboard([first, second], '  pasted\ntext'));
    expect(textbox()).toHaveValue('  pasted\ntext');
    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    expect(onPasteFiles).toHaveBeenCalledWith([first, second]);
  });

  it('preserves plain text paste, and reports unsupported image paste without dropping accompanying text', async () => {
    const user = userEvent.setup();
    render(<ChatInputBar onSubmit={vi.fn()} />);
    await user.paste('plain');
    expect(textbox()).toHaveValue('plain');
    await user.paste(clipboard([png()], ' mixed'));
    expect(textbox()).toHaveValue('plain mixed');
    expect(screen.getByText('当前输入不支持图片附件')).toBeInTheDocument();
  });

  it('supports the clipboard files fallback and waits for all concurrent paste uploads', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const onPasteFiles = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const onSubmit = vi.fn();
    render(<ChatInputBar onSubmit={onSubmit} onPasteFiles={onPasteFiles} />);
    typeDraft('hello');
    fireEvent.paste(textbox(), {
      clipboardData: clipboard([png()], '', false),
    });
    fireEvent.paste(textbox(), { clipboardData: clipboard([png()]) });
    expect(send()).toBeDisabled();
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      first.resolve();
    });
    expect(send()).toBeDisabled();
    await act(async () => {
      second.reject(new Error('upload failed'));
    });
    expect(send()).toBeEnabled();
    expect(textbox()).toHaveValue('hello');
    expect(screen.getByText('图片上传失败，请重试')).toBeInTheDocument();
  });

  it('can submit from preview and retains the preview on rejection', async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    render(<ChatInputBar onSubmit={onSubmit} />);
    typeDraft('# Keep this');
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    fireEvent.click(send());
    await waitFor(() => expect(send()).toBeEnabled());
    expect(
      screen.getByRole('heading', { name: 'Keep this' })
    ).toBeInTheDocument();
    fireEvent.click(send());
    await waitFor(() => expect(textbox()).toHaveValue(''));
    expect(onSubmit.mock.calls).toEqual([['# Keep this'], ['# Keep this']]);
  });

  it('announces caller upload errors in a live region without losing the draft', () => {
    const { rerender } = render(<ChatInputBar onSubmit={vi.fn()} />);
    typeDraft('still here');
    rerender(
      <ChatInputBar onSubmit={vi.fn()} uploadError="文件超过大小限制" />
    );
    expect(
      screen.getByText('文件超过大小限制').closest('[aria-live]')
    ).toHaveAttribute('aria-live', 'polite');
    expect(textbox()).toHaveValue('still here');
  });
});
