import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DeliverableFiles } from '../DeliverableFiles';

import type { StandaloneDeliverable } from '@originos/core/modules/collaboration-runtime/facade';

const query = { definitionId: 'flow', runId: 'run', workItemId: 'run:report' };
const hostile = String.raw`<!doctype html><html><head>
  <base href="https://forbidden.invalid/"><meta http-equiv="refresh" content="0;url=/escape">
  <link href="/leak" rel="preload" as="image">
  <style>@import "/leak"; h1{background:url(/leak)}p{color:teal}
  b{background-image:image-set("/leak" 1x)}div{cursor:u\72l(/leak),auto}</style></head>
  <body onload="parent.electron.invoke()"><h1>安全报告</h1><p>表格</p>
  <script>parent.alert(1)</script><svg><image href="/leak"/></svg>
  <a ping="/leak" href="javascript:alert(1)" target="_top">跳转</a>
  <form action="/leak"><input autofocus><button>发送</button></form><iframe src="/leak"></iframe>
  <img src="/leak" srcset="/leak 2x"><video poster="/leak"></video>
  <div style="background:url(/leak)" onclick="alert(1)">正文</div></body></html>`;
const web = vi.fn<[string, RequestInit], Promise<Response>>();
function prepare(text = hostile, display: StandaloneDeliverable['artifactDisplay'] = 'html'): {
  file: StandaloneDeliverable; list: { status: string; files: StandaloneDeliverable[] }; bytes: Uint8Array; view: React.ReactElement;
} {
  vi.stubGlobal('fetch', web);
  const bytes = new Uint8Array(new TextEncoder().encode(text));
  const expiresAt = Date.now() + 60_000;
  const file: StandaloneDeliverable = { ref: `delivery-${expiresAt}-${'e'.repeat(64)}`, expiresAt, state: 'accepted',
    artifactDisplay: display, revision: 2, displayName: display === 'html' ? '报告.html' : '报告.md',
    bytes: bytes.length, digest: 'c'.repeat(64) };
  const list = { status: 'available', files: [file] };
  return { file, bytes, list, view: <DeliverableFiles query={query} revision={2} state="accepted" display={display} /> };
}
const button = (name: RegExp): HTMLElement => screen.getByRole('button', { name });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ACB.10 受控文件工作台', () => {
  it.each(['default', 'html', 'markdown'] as const)('普通交付与逐项交付按同一配置显示操作 %s', async display => {
    const { file } = prepare('内容', display);
    const row = { ...file, state: 'candidate' };
    const read = vi.fn().mockResolvedValueOnce({ status: 'available', files: [file] })
      .mockResolvedValueOnce({ status: 'available', files: [row] });
    vi.stubGlobal('electron', { collaboration: { readStandaloneDeliverables: read } });
    const actions = { default: ['下载'], html: ['查看页面', '下载'], markdown: ['查看文档', '下载'] }[display];
    const labels = async (): Promise<(string | null)[]> => (await screen.findAllByRole('button')).map(node => node.textContent);
    const root = render(<DeliverableFiles query={query} revision={2} state="accepted" display={display} />);
    expect(await labels()).toEqual(actions);
    root.rerender(<DeliverableFiles query={{ ...query, itemId: 'item' }} revision={2} state="candidate" display={display} />);
    expect(await labels()).toEqual(actions);
    expect(read.mock.calls.map(([request]) => request.action)).toEqual(['list', 'list']);
  });

  it('C11 桌面只走专用桥，隔离 HTML 并清除脚本、表单、导航和资源引用', async () => {
    const { bytes, file, list, view } = prepare();
    const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ status: 'available', bytes, file });
    vi.stubGlobal('electron', { collaboration: { readStandaloneDeliverables: read } });
    render(view);
    fireEvent.click(await screen.findByRole('button', { name: '查看页面' }));
    const frame = await screen.findByTitle(file.displayName);
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame).not.toHaveAttribute('src');
    const content = frame.getAttribute('srcdoc');
    expect(content).toContain("default-src 'none'");
    expect(content).toContain('<h1>安全报告</h1>');
    expect(content).toContain('teal');
    expect(content).not.toMatch(/leak|<script|onload|onclick|iframe|<a\b|<form|<input|<svg|electron|@import|forbidden|<base|refresh|<img|<video/i);
    expect(read.mock.calls).toEqual([[{ action: 'list', query }],
      [{ action: 'file', query: { ...query, ref: file.ref, purpose: 'preview' } }]]);
    expect(web).not.toHaveBeenCalled();
  });

  it('C11 Markdown 保留标题和表格，不渲染链接、原始 HTML 或图片', async () => {
    const { bytes, list, view } = prepare('# 旧报告\n\n[链接](/leak) ![图](/leak)\n\n<img src="/leak">\n\n|输入|\n|---|\n|甲|', 'markdown');
    web.mockResolvedValueOnce(Response.json(list)).mockResolvedValueOnce(new Response(bytes, {
      headers: { 'content-type': 'application/octet-stream' },
    }));
    render(view);
    fireEvent.click(await screen.findByRole('button', { name: /查看文档/ }));
    await screen.findByRole('heading', { name: '旧报告' });
    expect(screen.getByRole('cell')).toHaveTextContent('甲');
    expect(document.querySelector('a,img,iframe')).toBeNull();
    expect(web.mock.calls[0]).toEqual(['/api/collaboration/task-board/deliverables',
      expect.objectContaining({ method: 'POST', mode: 'same-origin', credentials: 'same-origin', cache: 'no-store' })]);
  });

  it.each(['missing', 'throws', 'wrong-ref', 'wrong-version', 'review', 'expired', 'short'] as const)(
    'C10 拒绝失效的桌面文件或清单 %s，不回退 Web', async reason => {
      const { file, list, bytes, view } = prepare();
      const read = vi.fn().mockResolvedValueOnce({ ...list, files: [{ ...file,
        ...(reason === 'expired' && { expiresAt: Date.now() - 1 }),
        ...(reason === 'wrong-version' && { revision: 1 }),
        ...(reason === 'review' && { state: 'pending_hitl' }),
      }] });
      if (reason === 'throws') { read.mockRejectedValueOnce(new Error('PRIVATE')); }
      else { read.mockResolvedValueOnce({ status: 'available', bytes: reason === 'short' ? bytes.slice(1) : bytes,
        file: reason === 'wrong-ref' ? { ...file, ref: 'other' } : file }); }
      vi.stubGlobal('electron', reason === 'missing' ? {} : { collaboration: { readStandaloneDeliverables: read } });
      render(view);
      if (['throws', 'wrong-ref', 'short'].includes(reason)) {
        fireEvent.click(await screen.findByRole('button', { name: '查看页面' }));
      }
      await screen.findByText(/文件已失效/);
      expect(screen.queryByTitle(file.displayName)).toBeNull();
      expect(document.body).not.toHaveTextContent('PRIVATE');
      expect(web).not.toHaveBeenCalled();
    });

  it('C10 正文不轮询，撤权或到期时关闭当前预览', async () => {
    vi.useFakeTimers();
    const { file, list, bytes, view } = prepare();
    const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ status: 'available', file, bytes })
      .mockResolvedValue({ status: 'unavailable' });
    vi.stubGlobal('electron', { collaboration: { readStandaloneDeliverables: read } });
    await act(async () => { render(view); });
    await act(async () => { fireEvent.click(button(/查看页面/)); });
    expect(screen.getByTitle(file.displayName)).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(read.mock.calls.at(-1)).toEqual([{ action: 'list', query }]);
    expect(screen.queryByTitle(file.displayName)).toBeNull();
    expect(screen.getByText(/文件已失效/)).toBeVisible();
  });
});

describe('ACB.10 交付物换版和失败', () => {
  it('C10 切换运行后，原运行迟到的正文不能显示', async () => {
    const { list, bytes, view } = prepare();
    const delayed = Promise.withResolvers<Response>();
    web.mockResolvedValueOnce(Response.json(list)).mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(Response.json({ status: 'unavailable' }, { status: 404 }));
    const { rerender } = render(view);
    fireEvent.click(await screen.findByRole('button', { name: '查看页面' }));
    rerender(<DeliverableFiles query={{ ...query, runId: 'new', workItemId: 'new:report' }}
      revision={2} display="html" state="accepted" />);
    await screen.findByText(/文件已失效/);
    await act(async () => delayed.resolve(new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })));
    expect(document.querySelector('iframe')).toBeNull();
    expect(web.mock.calls[1]?.[1].signal?.aborted).toBe(true);
  });

  it.each(['unsupported', 'too_large'])('C7 无法预览 %s 时仍可重新核权下载', async status => {
    const { list, view } = prepare();
    web.mockResolvedValueOnce(Response.json(list)).mockResolvedValueOnce(Response.json({ status }));
    render(view);
    fireEvent.click(await screen.findByRole('button', { name: '查看页面' }));
    await screen.findByText(/无法.*预览/);
    expect(button(/下载/)).toBeEnabled();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('C10 引用到期后移除已打开的报告并允许重新核对', async () => {
    vi.useFakeTimers();
    const { file, list, bytes, view } = prepare();
    const read = vi.fn().mockResolvedValueOnce(list).mockResolvedValueOnce({ status: 'available', file, bytes })
      .mockResolvedValue(list);
    vi.stubGlobal('electron', { collaboration: { readStandaloneDeliverables: read } });
    await act(async () => { render(view); });
    await act(async () => { fireEvent.click(button(/查看页面/)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60001); });
    expect(screen.queryByTitle(file.displayName)).toBeNull();
    expect(button(/重新核对文件/)).toHaveFocus();
    expect(read.mock.calls.filter(([command]) => command.action === 'file')).toHaveLength(1);
  });
});
