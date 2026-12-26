import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { clearWorkbenchArtifactRenderers, registerWorkbenchArtifactRenderer } from '@/components/workbench';

import { WorkerSessionView } from '../WorkerSessionView';

import type { WorkerSessionEvent, WorkerSessionPreview, WorkerSessionSelection } from '@/services/agent-collaboration/board';

const forbidden = vi.hoisted(() => vi.fn());
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: forbidden }));
vi.mock('@/services/AppWindowManager', () => ({ AppWindowManager: { getInstance: forbidden } }));
vi.mock('@originos/core/lib/integrations/pi-agent/hooks', () => ({ usePiAgent: forbidden }));
vi.mock('../use-assistant-window', () => ({ useAssistantWindow: forbidden }));

const scope = { definitionId: 'plan', runId: 'run-a', workItemId: 'drawing', attemptId: 'try-2' };
const agent = { agentId: 'artist', agentType: 'assistant' } as const;
const sessionId = 'acb-12345678901234567890123456789012';
const selection = { ...scope, ...agent, expectedSessionId: sessionId };
const source = { sessionId, toolName: 'build_model', toolCallId: 'call-2' };
const url = `/api/sandbox/apps/agents/artist/viewer?project=house&build=v2&artifact=model&session=${sessionId}`;
const preview = {
  version: '1.0', target: 'originos-conversation-sidebar', actionId: 'model', action: 'open', source,
  view: { kind: 'artifact', viewId: 'viewer', title: '原模型', url,
    artifact: { mediaType: 'model/gltf-binary', projectId: 'house', buildId: 'v2', artifactId: 'model' } },
} satisfies WorkerSessionPreview;
const message = (sequence: number, content: string): WorkerSessionEvent => ({
  type: 'message', role: 'assistant', timestamp: 1000, sequence, content,
});
const tool = { type: 'tool', toolName: source.toolName, toolCallId: source.toolCallId, state: 'completed',
  presentation: preview, timestamp: 2000, sequence: 2 } as const;
const page = { status: 'available', scope, executionSession: { ...agent, sessionId, attemptId: scope.attemptId, status: 'available' },
  events: [message(1, '已读取图纸'), tool], nextCursor: 2, truncated: false };
const reply = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status });
const web = vi.fn<[string, RequestInit], Promise<Response>>();
const onBack = vi.fn();
const view = (input: WorkerSessionSelection = selection, title = '同名图纸 · 第二次'): JSX.Element =>
  <WorkerSessionView selection={input} title={title} onBack={onBack} />;
const tick = async (ms = 0): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const button = (name: string): HTMLElement => screen.getByRole('button', { name });
const frame = (): HTMLIFrameElement | null => document.querySelector('iframe');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10000);
  vi.stubGlobal('fetch', web);
  vi.stubGlobal('open', forbidden);
});

afterEach(() => {
  cleanup();
  clearWorkbenchArtifactRenderers();
  useConversationWorkbenchStore.getState().resetAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  expect(forbidden).not.toHaveBeenCalled();
  for (const [path, init] of web.mock.calls) {
    expect(path).toMatch(/^\/api\/collaboration\/task-board\/worker-session\?/);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  }
  vi.resetAllMocks();
});

it('ACB.6-C1 shows progress before delivery without a composer, actionable Markdown or a session launch', async () => {
  const working = { ...tool, state: 'working', presentation: undefined, args: 'hidden inputs' };
  web.mockResolvedValueOnce(reply({ ...page, events: [page.events[0], working] }))
    .mockResolvedValueOnce(reply({ ...page, events: [
      message(3, '<think>private</think>![图](img) [打开](/other) www.invalid.test'),
      { ...tool, sequence: 4, toolName: 'ask_user_question', presentation: undefined, state: 'failed' },
    ], nextCursor: 4, truncated: true }));
  const root = render(view());
  expect(screen.getByText('正在读取执行记录…')).toBeVisible();
  await tick();
  expect(screen.getByText('只读')).toBeVisible();
  expect(screen.getByText('已读取图纸')).toBeVisible();
  expect(screen.getByText('build_model')).toBeVisible();
  expect(screen.getByText('执行中')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('build_model 执行中');
  expect(frame()).toBeNull();
  root.rerender(view({ ...selection }));
  expect(web).toHaveBeenCalledOnce();
  await tick(3000);
  expect(screen.getByText(/较早的内容已裁剪/)).toBeVisible();
  expect(screen.getByText(/www.invalid.test/)).toBeVisible();
  expect(screen.getByText('执行失败')).toBeVisible();
  expect(document.body.textContent).not.toMatch(/private|hidden inputs/);
  expect(document.querySelector('form,input,textarea,[contenteditable],img,a,iframe')).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([button('返回')]);
  fireEvent.click(button('返回'));
  expect(onBack).toHaveBeenCalledOnce();
  root.unmount();
  await tick(30000);
  expect(web).toHaveBeenCalledTimes(2);
});

it('ACB.6-C2 reopens the original build twice through dedicated desktop reads without touching an ordinary workspace', async () => {
  const read = vi.fn().mockResolvedValue(page);
  vi.stubGlobal('electron', { collaboration: { readStandaloneWorkerSession: read },
    ipcRenderer: { invoke: forbidden, send: forbidden }, assistantWindow: { invoke: forbidden } });
  registerWorkbenchArtifactRenderer('model/gltf-binary', () => {
    forbidden();
    return { url: '/workspace' };
  });
  useConversationWorkbenchStore.getState().openWorkspace(sessionId, {
    kind: 'workspace', viewId: 'unrelated', title: '个人文件', workspace: { entryId: 'artist', entryType: 'agent' },
  });
  const initial = useConversationWorkbenchStore.getState();
  for (let i = 0; i < 2; i++) {
    const root = render(view());
    await tick();
    expect(screen.getByText('已读取图纸')).toBeVisible();
    expect(screen.getByRole('complementary', { name: '会话工作台' })).toBeVisible();
    expect(frame()).toHaveAttribute('src', url);
    fireEvent.load(screen.getByTitle('原模型'));
    expect(frame()).toHaveAttribute('src', url);
    expect(screen.queryByText('个人文件')).toBeNull();
    expect(screen.queryByRole('button', { name: /文件|独立窗口|审批|发送|重发|停止/ })).toBeNull();
    root.unmount();
    expect(frame()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  }
  expect(read.mock.calls).toEqual([[{ ...scope, after: 0 }], [{ ...scope, after: 0 }]]);
  expect(useConversationWorkbenchStore.getState()).toBe(initial);
  expect(web).not.toHaveBeenCalled();
});

it('opens an Agent page for the selected run without fetching any attachment', async () => {
  const viewer = `/api/sandbox/apps/agents/artist/viewer?runId=${scope.runId}`;
  const presentation = { ...preview, view: { kind: 'page', viewId: 'report', title: '执行报告', url: viewer } };
  web.mockResolvedValueOnce(reply({ ...page, events: [page.events[0], { ...tool, presentation }] }));
  render(view());
  await tick();
  expect(screen.getByText('工作台 · 执行报告')).toBeVisible();
  expect(screen.getByTitle('执行报告')).toHaveAttribute('src', viewer);
  expect(screen.getByText('已读取图纸')).toBeVisible();
  expect(web).toHaveBeenCalledOnce();
});

it.each(['当前唯一文件', '多个同类型文件', '提交状态不符'] as const)('已提交图片只按当前授权读取和刷新 · %s', async scenario => {
  vi.setSystemTime(1800000000000);
  const itemId = `item-${'1'.repeat(64)}`;
  const buildId = 'edition-2';
  const artifact = { mediaType: 'image/png', artifactId: 'cover', projectId: 'catalog', buildId };
  const viewer = `/api/sandbox/apps/agents/artist/viewer?project=${artifact.projectId}&build=${buildId}&artifact=${artifact.artifactId}&session=${sessionId}`;
  const presentation = { ...preview, view: { ...preview.view, url: viewer, artifact } };
  const read = vi.fn().mockResolvedValue({ ...page, scope: { ...scope, itemId },
    executionSession: { ...page.executionSession, itemId }, events: [{ ...tool, presentation }] });
  const expiresAt = Date.now() + 60000;
  const file = { displayName: 'cover.png', ref: `delivery-${expiresAt}-${'a'.repeat(64)}`, expiresAt,
    bytes: 4, digest: 'd'.repeat(64), state: 'candidate', revision: 2, artifactDisplay: 'default' };
  const other = { ...file, displayName: 'other.png', ref: `delivery-${expiresAt}-${'b'.repeat(64)}` };
  const inventory = {
    当前唯一文件: [file, { ...other, displayName: 'note.txt' }],
    多个同类型文件: [file, other],
    提交状态不符: [{ ...file, state: 'accepted' }],
  }[scenario];
  const files = vi.fn(async ({ action }) => action === 'list' ? { status: 'available', files: inventory }
    : { status: 'available', file, bytes: new Uint8Array([137, 80, 78, 71]) });
  vi.stubGlobal('electron', { collaboration: { readStandaloneWorkerSession: read, readStandaloneDeliverables: files } });
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = vi.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
    static override revokeObjectURL = revoke;
  });
  render(<WorkerSessionView selection={{ ...selection, itemId }} title="历史图片" item={{ name: '原图', status: 'submitted' }} onBack={onBack} />);
  await tick();
  const query = { definitionId: scope.definitionId, runId: scope.runId, workItemId: scope.workItemId,
    itemId, workerBuild: { attemptId: scope.attemptId, buildId } };
  if (scenario !== '当前唯一文件') {
    expect(files.mock.calls).toEqual([[{ action: 'list', query }]]);
    expect(frame()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('无法核对工件');
    return;
  }
  expect(files.mock.calls).toEqual([[{ action: 'list', query }], [{ action: 'file', query: { ...query, ref: file.ref, purpose: 'preview' } }]]);
  expect(frame()).toHaveAttribute('src', viewer);
  expect(frame()).toHaveAttribute('data-worker-artifact', 'blob:first');
  fireEvent.click(button('刷新当前视图'));
  await tick();
  expect(revoke).toHaveBeenCalledWith('blob:first');
  expect(frame()).toHaveAttribute('data-worker-artifact', 'blob:second');
  files.mockRejectedValueOnce(new Error('revoked'));
  await tick(3000);
  expect(frame()).toBeNull();
  expect(revoke).toHaveBeenCalledWith('blob:second');
  expect(screen.getByRole('alert')).toHaveTextContent('无法核对工件');
});

it('ACB.6-C2 uses the 400 × 300 host width, opening the viewer first and releasing it on return', async () => {
  vi.useRealTimers();
  const user = userEvent.setup();
  const disconnect = vi.fn();
  let resize: (width: number) => void = () => undefined;
  vi.stubGlobal('ResizeObserver', class {
    constructor(notify: (entries: { contentRect: { width: number; height: number } }[]) => void) {
      resize = (width): void => notify([{ contentRect: { width, height: 300 } }]);
    }
    observe(): void { resize(400); }
    disconnect = disconnect;
  });
  web.mockResolvedValueOnce(reply(page));
  const root = render(view());
  await screen.findByTitle('原模型');
  expect(button('工作台')).toHaveAttribute('aria-pressed', 'true');
  await user.click(button('会话'));
  expect(frame()).toBeNull();
  expect(button('会话')).toHaveAttribute('aria-pressed', 'true');
  button('工作台').focus();
  await user.keyboard('{Enter}');
  expect(button('工作台')).toHaveFocus();
  expect(frame()).toHaveAttribute('src', url);
  expect(screen.queryByText('已读取图纸')).toBeNull();
  button('会话').focus();
  await user.keyboard(' ');
  expect(frame()).toBeNull();
  expect(screen.getByText('已读取图纸')).toBeVisible();
  act(() => resize(1000));
  expect(screen.queryByRole('button', { name: '会话' })).toBeNull();
  expect(frame()).toHaveAttribute('src', url);
  expect(web).toHaveBeenCalledOnce();
  root.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});

it('ACB.6-C3 clears a selected attempt synchronously and rejects late replies, even for identical titles', async () => {
  const late = Promise.withResolvers<Response>();
  const pending = Promise.withResolvers<Response>();
  const other = { ...scope, attemptId: 'try-1' };
  const priorId = 'acb-11111111111111111111111111111111';
  const priorUrl = url.replace('v2', 'v1').replace(sessionId, priorId);
  const prior = { ...preview, source: { ...source, sessionId: priorId }, view: { ...preview.view, url: priorUrl,
    title: '旧模型', artifact: { ...preview.view.artifact, buildId: 'v1' } } };
  web.mockResolvedValueOnce(reply(page)).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(reply({ ...page, scope: other, events: [message(1, '首次失败'), { ...tool, presentation: prior }],
      executionSession: { ...page.executionSession, sessionId: priorId, attemptId: other.attemptId } }))
    .mockReturnValueOnce(pending.promise);
  const root = render(view());
  await tick(3000);
  expect(frame()).toHaveAttribute('src', url);
  root.rerender(view({ ...other, ...agent }, '同名图纸 · 第一次'));
  expect(screen.queryByText('已读取图纸')).toBeNull();
  expect(frame()).toBeNull();
  expect(web.mock.calls[1]?.[1].signal?.aborted).toBe(true);
  await tick();
  late.resolve(reply(page));
  await tick(3000);
  expect(screen.getByText('同名图纸 · 第一次')).toBeVisible();
  expect(screen.getByText('首次失败')).toBeVisible();
  expect(frame()).toHaveAttribute('src', priorUrl);
  expect(screen.queryByText('已读取图纸')).toBeNull();
  root.unmount();
  expect(web.mock.calls[3]?.[1].signal?.aborted).toBe(true);
  pending.resolve(reply(page));
  await tick(30000);
  expect(web).toHaveBeenCalledTimes(4);
});

it('ACB.6-C5 preserves the offline snapshot and reconnects by cursor, then clears all records on a refusal', async () => {
  web.mockResolvedValueOnce(reply(page)).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(reply({ ...page, nextCursor: 3, events: [message(3, '模型完成')] }))
    .mockResolvedValueOnce(reply(page, 403));
  render(view());
  await tick(3000);
  const original = frame();
  expect(original).toHaveAttribute('src', url);
  expect(screen.getByText(/断开连接/)).toHaveTextContent(new Date(13000).toLocaleTimeString('zh-CN'));
  expect(screen.getByText(/记录更新于/)).toHaveTextContent(new Date(10000).toLocaleTimeString('zh-CN'));
  fireEvent.click(button('重新连接'));
  await tick();
  expect(web.mock.calls[2]?.[0]).toContain('after=2');
  expect(screen.getByText('模型完成')).toBeVisible();
  expect(screen.queryByText(/断开连接/)).toBeNull();
  expect(frame()).toBe(original);
  await tick(3000);
  expect(screen.getByRole('alert')).toHaveTextContent('本次执行记录不可用');
  expect(screen.queryByText(/模型完成|已读取图纸|原模型/)).toBeNull();
  expect(frame()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ['different session', { ...preview, source: { ...source, sessionId: 'foreign' } }],
  ['different tool', { ...preview, source: { ...source, toolCallId: 'other' } }],
  ['other host', { ...preview, view: { ...preview.view, url: 'https://example.org/foreign' } }],
  ['another agent', { ...preview, view: { ...preview.view, url: url.replace('artist', 'other') } }],
  ['replaced build', { ...preview, view: { ...preview.view, url: url.replace('v2', 'other') } }],
  ['missing viewer URL', { ...preview, view: { ...preview.view, url: undefined } }],
  ['unexpected parameter', { ...preview, view: { ...preview.view, url: url + '&other=secret' } }],
  ['malformed media type', { ...preview, view: { ...preview.view, artifact: { ...preview.view.artifact, mediaType: 'invalid' } } }],
  ['different run', { ...preview, view: { kind: 'page', title: '页面', viewId: 'page',
    url: '/api/sandbox/apps/agents/artist/viewer?runId=other' } }],
] as const)('ACB.6-C5 keeps the authorized transcript without opening a %s', async (_scenario, presentation) => {
  web.mockResolvedValueOnce(reply({ ...page, events: [page.events[0], { ...tool, presentation }] }));
  render(view());
  await tick();
  expect(screen.queryByRole('complementary', { name: '会话工作台' })).toBeNull();
  expect(screen.getByText('已读取图纸')).toBeVisible();
  expect(screen.getByText('已完成')).toBeVisible();
  expect(frame()).toBeNull();
  expect(web).toHaveBeenCalledOnce();
});

it.each(['timeout', 'error', 'missing sandbox app', 'redirect'])('ACB.6-C2/C5 handles %s and refreshes only the current model', async reason => {
  web.mockResolvedValueOnce(reply(page)).mockImplementation(async () => reply({ ...page, events: [] }));
  render(view());
  await tick();
  const original = frame()!;
  if (reason === 'timeout') {
    await tick(10001);
  } else if (reason === 'error') {
    fireEvent.error(original);
  } else {
    const doc = original.contentDocument!;
    if (reason === 'missing sandbox app') {
      Object.defineProperty(doc, 'title', { value: '暂无应用' });
    } else {
      Object.defineProperty(doc, 'URL', { value: 'https://example.org/foreign' });
    }
    fireEvent.load(original);
  }
  expect(screen.getByRole('alert')).toHaveTextContent('视图暂时不可用');
  expect(screen.getByText('已读取图纸')).toBeVisible();
  expect(frame()).toBeNull();
  const count = web.mock.calls.length;
  fireEvent.click(button('刷新当前视图'));
  expect(frame()).toHaveAttribute('src', url);
  expect(web).toHaveBeenCalledTimes(count);
  fireEvent.load(frame()!);
  await tick(11000);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(frame()).toHaveAttribute('src', url);
});

it('ACB.6-C3/C5 removes the old build when the bounded history no longer contains the receipt', async () => {
  web.mockResolvedValueOnce(reply(page)).mockResolvedValueOnce(reply({
    ...page, nextCursor: 202, truncated: true,
    events: Array.from({ length: 200 }, (_, i) => message(i + 3, `第 ${i} 条`)),
  }));
  render(view());
  await tick();
  expect(frame()).toHaveAttribute('src', url);
  await tick(3000);
  expect(frame()).toBeNull();
  expect(screen.queryByText('已读取图纸')).toBeNull();
  expect(screen.getByText('第 199 条')).toBeVisible();
});

it('ACB.6-C3 replaces a pending frame with the next build and ignores the original load timeout', async () => {
  const newer = url.replace('v2', 'v3');
  const presentation = { ...preview, view: { ...preview.view, url: newer,
    artifact: { ...preview.view.artifact, buildId: 'v3' } } };
  web.mockResolvedValueOnce(reply(page))
    .mockResolvedValueOnce(reply({ ...page, events: [{ ...tool, presentation, sequence: 3 }], nextCursor: 3 }))
    .mockImplementation(async () => reply({ ...page, events: [], nextCursor: 3 }));
  render(view());
  await tick();
  const first = frame()!;
  expect(first).toHaveAttribute('src', url);
  await tick(3000);
  expect(first.isConnected).toBe(false);
  expect(frame()).toHaveAttribute('src', newer);
  fireEvent.error(first);
  await tick(7100);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(frame()).toHaveAttribute('src', newer);
});

it('ACB.6-C5 drops already visible content when the session changes behind the same attempt', async () => {
  web.mockResolvedValueOnce(reply(page))
    .mockResolvedValueOnce(reply({ ...page, executionSession: { ...page.executionSession, sessionId: 'different' } }));
  render(view());
  await tick();
  expect(frame()).toHaveAttribute('src', url);
  await tick(3000);
  expect(screen.getByRole('alert')).toHaveTextContent('记录与所选执行不匹配');
  expect(screen.queryByText('已读取图纸')).toBeNull();
  expect(frame()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('renders the Agent chat frame, task, public steps and outcome in order without mounting a live Agent', async () => {
  const action = { ...tool, toolName: 'engine3d_review_cad', presentation: undefined };
  const events = [
    { ...action, sequence: 1, state: 'started' }, message(2, '已读取图纸，正在核对尺寸。'),
    { ...action, sequence: 3 }, { ...action, sequence: 4, toolName: 'build_model_item', toolCallId: 'outer' },
  ];
  web.mockResolvedValueOnce(reply({ ...page, events, nextCursor: 4 }));
  const name = 'AJL240111-121-01 ABS聚合排凝罐(20250318)Rev.4.dwg';
  const root = render(<WorkerSessionView selection={selection} title={`第 2 项 · ${name} · 第 1 次执行`}
    taskTitle="按图纸并发建模" item={{ name, status: 'failed', reason: '未取得完整模型和质量回执。' }} onBack={onBack} />);
  await tick();
  const list = screen.getByRole('region', { name: '公开执行记录' });
  expect(list).toHaveTextContent(/按图纸并发建模.*engine3d_review_cad.*已读取图纸.*engine3d_review_cad.*已完成.*本次执行失败.*未取得完整模型/);
  expect(list.querySelector('.animate-spin')).toBeNull();
  expect(screen.getByText('只读')).toHaveClass('text-secondary-foreground');
  expect(screen.getByRole('banner')).toHaveClass('bg-card', 'text-card-foreground');
  expect(screen.getByText(name)).toBeVisible();
  expect(root.container.querySelector('form,input,textarea,[contenteditable],iframe')).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([button('返回')]);
});

it('keeps the task visible when a legacy item has only a single started event', async () => {
  const started = { ...tool, toolName: 'build_model_item', state: 'started', presentation: undefined, sequence: 1 };
  web.mockResolvedValueOnce(reply({ ...page, events: [started], nextCursor: 1 }));
  render(<WorkerSessionView selection={selection} title="第 2 项 · 示例.dwg · 第 1 次执行" taskTitle="按图纸并发建模"
    item={{ name: '示例.dwg', status: 'running' }} onBack={onBack} />);
  await tick();
  expect(screen.getByText('示例.dwg')).toBeVisible();
  expect(screen.getByText('build_model_item')).toBeVisible();
  expect(screen.getByText(/正在等待下一条进度/)).toBeVisible();
  expect(screen.queryByText(/已完成|已提交/)).toBeNull();
});
