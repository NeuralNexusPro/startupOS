import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { batchViewerRoute } from '@/services/conversation-workbench';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

import { WorkbenchSidebar } from '@/components/workbench/WorkbenchSidebar';

import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

import type { BoardRun, BoardTask } from '@/services/agent-collaboration/board';
import type { StandaloneDeliverable } from '@originos/core/modules/collaboration-runtime/facade';

const launch = vi.hoisted(() => vi.fn());
vi.mock('@/services/AppWindowManager', () => ({
  AppWindowManager: { getInstance: (): { openComponentWindow: typeof launch } => ({ openComponentWindow: launch }) },
}));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({
  createCollaborationSession: launch, executeCollaborationSession: launch,
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: (): null => null, ProjectWorkspace: (): null => null }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: (): undefined => undefined, loadFromServer: vi.fn() };
  return { useSettingsStore: (read: (value: typeof settings) => unknown): unknown => read(settings) };
});

const ref = { definitionId: 'flow', runId: 'run' };
const query = { ...ref, workItemId: 'parent', observerWorkItemId: 'observer' };
const items = Array.from({ length: 20 }, (_, index) => ({
  itemId: `item-${  String(index + 1).padStart(64, '0')}`, ordinal: index + 1, displayName: '输入',
  revision: 0, status: 'pending' as const, reviewState: 'not_ready', artifactRefs: [], artifacts: [],
}));
const standalone = { definitionId: ref.definitionId, runRevision: 4, workItemRevision: 1, artifactName: '结果', criteria: [], upstream: [], downstream: [] };
const task: BoardTask = {
  source: 'standalone', id: query.observerWorkItemId, status: 'planned', title: '整理结果', description: '核对',
  sessionId: ref.runId, runId: ref.runId, projectName: '批量任务', assignedTo: 'reporter', createdAt: '2026-12-24',
  dependsOn: [query.workItemId], artifacts: [], dataChanges: [], standalone,
};
const parent: BoardTask = {
  ...task, id: query.workItemId, status: 'running', title: '逐项处理', assignedTo: 'author', dependsOn: [],
  standalone: { ...standalone, items: items.map(item => ({ ...item, digest: 'a'.repeat(64) })) },
};
const first = {
  ...query, status: 'available', mode: 'full', revision: 4, batchKey: 'b'.repeat(64), pageId: 'test-report', agentId: task.assignedTo, items,
  counts: { total: 20, pending: 20, submitted: 0, failed: 0, needs_input: 0, running: 0, unknown: 0, canceled: 0 },
};
const artifacts = ['a', 'b'].map(id => ({ ref: `file-${  id.repeat(64)}`, displayName: `${id  }.bin`, digest: id.repeat(64), bytes: 3 }));
const second = {
  ...items[1]!, revision: 1, status: 'submitted', attemptId: 'attempt', reviewState: 'candidate',
  artifactRefs: artifacts.map(item => item.ref), artifacts,
};
const change = { ...first, revision: 5, baseRevision: 4, mode: 'delta', items: [second], counts: { ...first.counts, pending: 19, submitted: 1 } };
const file = { itemId: second.itemId, itemRevision: second.revision, attemptId: second.attemptId, ref: second.artifactRefs[0] };
const entry = /打开批次工作台/;
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const tick = async (ms = 0): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const progress = vi.fn<[unknown, RequestInit], Promise<Response>>();
const files = vi.fn<[unknown, RequestInit], Promise<Response>>();
const back = vi.fn();
const board = vi.fn<[string, RequestInit], Promise<Response>>();
async function detail(observer = task, upstream = parent): Promise<BoardRun> {
  const run: BoardRun = { ...ref, definitionVersion: 1, revision: 4, status: 'running', createdAt: task.createdAt,
    name: '批量任务', goal: '处理清单', tasks: [upstream, observer] };
  board.mockImplementation(async () => Response.json({ projects: [], standaloneRuns: [run], taskCount: 2 }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/batch-progress')) { return progress(JSON.parse(String(init.body)), init); }
    if (url.endsWith('/deliverables')) { return files(JSON.parse(String(init.body)), init); }
    return board(url, init);
  });
  vi.useFakeTimers();
  render(<SupervisorTaskBoardWindow initialRun={ref} />);
  await tick();
  fireEvent.click(button(/整理结果/));
  expect(progress).not.toHaveBeenCalled();
  return run;
}
async function open(): Promise<HTMLIFrameElement> {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => url.endsWith('/batch-progress')
    ? progress(JSON.parse(String(init.body)), init) : board(url, init));
  const mounted = render(<WorkbenchSidebar batch={{ agentId: 'reporter', query }} title="逐项处理"
    onBack={() => { back(); mounted.unmount(); }} />);
  await tick();
  const frame = screen.getByTitle('批次进度') as HTMLIFrameElement;
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-same-origin');
  expect(frame).toHaveAttribute('src', '/api/sandbox/apps/agents/reporter/viewer');
  return frame;
}
function subscribe(frame: HTMLIFrameElement): {
  post: MockInstance<Parameters<Window['postMessage']>, void>;
  send: (type: string, fields?: object, sender?: Window, origin?: string) => void;
  scope: Record<string, string>;
} {
  const source = frame.contentWindow!;
  const post = vi.spyOn(source, 'postMessage').mockImplementation(() => undefined);
  fireEvent.load(frame);
  const ready = post.mock.calls[0]![0] as { type: string; scope: Record<string, string> };
  expect(ready).toMatchObject({ type: 'batch:ready', scope: { ...query, pageId: first.pageId, batchKey: first.batchKey } });
  const send = (type: string, fields: object = {}, sender = source, origin = location.origin): void => {
    fireEvent(window, new MessageEvent('message', { origin, source: sender, data: { type, scope: ready.scope, ...fields } }));
  };
  send('batch:subscribe');
  return { post, send, scope: ready.scope };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('ACB.10 任务看板只读观察工作台', () => {
  it('C1/C2/C6 无会话时按需订阅 20 行，只推送第 2 行的两个候选，校验页面来源、窗口和运行', async () => {
    progress.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(change))
      .mockResolvedValueOnce(Response.json({ status: 'available', ticket: 'private-ticket', expiresAt: Date.now() + 60000 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } }));
    const frame = await open();
    expect(button('返回任务详情')).toHaveFocus();
    const { post, send, scope } = subscribe(frame);
    expect(post).toHaveBeenLastCalledWith({ type: 'batch:progress', scope, progress: first }, location.origin);
    await tick(3000);
    expect(post).toHaveBeenLastCalledWith({ type: 'batch:progress', scope, progress: change }, location.origin);
    expect(screen.getByTitle('批次进度')).toBe(frame);
    const fields = { requestId: 'one', file };
    send('batch:read', fields, window);
    send('batch:read', fields, frame.contentWindow!, 'https://invalid.example');
    for (const patch of [{ runId: 'other' }, { pageId: 'other' }, { channelId: 'old' }, { workItemId: 'other' }]) {
      send('batch:read', { ...fields, scope: { ...scope, ...patch } });
    }
    send('batch:read', { ...fields, file: { ...file, path: '/forbidden' } });
    send('batch:read', { ...fields, url: '/other' });
    send('batch:read', { ...fields, file: { ...file, attemptId: 'stale' } });
    await tick();
    expect(post).toHaveBeenLastCalledWith({ type: 'batch:file', scope, requestId: 'one', status: 'unavailable' }, location.origin);
    expect(progress).toHaveBeenCalledTimes(2);
    send('batch:read', fields);
    await tick();
    expect(post).toHaveBeenLastCalledWith({
      type: 'batch:file', scope, requestId: 'one', status: 'available', bytes: new Uint8Array([1, 2, 3]),
    }, location.origin);
    expect(JSON.stringify(post.mock.calls)).not.toContain('private-ticket');
    expect(progress.mock.calls.map(([command]) => command)).toEqual([
      { action: 'progress', query }, { action: 'progress', query: { ...query, cursor: { batchKey: first.batchKey, revision: 4 } } },
      { action: 'grant', query: { ...query, batchKey: first.batchKey, ...file } }, { action: 'file', ticket: 'private-ticket' },
    ]);
    fireEvent.keyDown(button('返回任务详情'), { key: 'Escape' });
    expect(back).toHaveBeenCalledOnce();
    send('batch:read', fields);
    await tick(30000);
    expect(progress).toHaveBeenCalledTimes(4);
    expect(launch).not.toHaveBeenCalled();
    expect(board.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(useConversationWorkbenchStore.getState().sessions).toEqual({});
  });

  it('C2/C6 取消增量只更新对应行，其他已提交候选仍可读取', async () => {
    const running = { ...items[0], revision: 1, attemptId: 'stopped', status: 'running' };
    const before = {
      ...first, revision: 5, counts: { ...change.counts, pending: 18, running: 1 },
      items: [running, second, ...items.slice(2)],
    };
    const canceled = { ...running, revision: 2, status: 'canceled' };
    const update = {
      ...before, mode: 'delta', baseRevision: 5, revision: 6, items: [canceled],
      counts: { ...before.counts, running: 0, canceled: 1 },
    };
    progress.mockResolvedValueOnce(Response.json(before)).mockResolvedValueOnce(Response.json(update))
      .mockResolvedValueOnce(Response.json({ status: 'available', ticket: 'valid', expiresAt: Date.now() + 60000 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } }));
    const { post, send, scope } = subscribe(await open());
    await tick(3000);
    expect(post).toHaveBeenLastCalledWith({ type: 'batch:progress', scope, progress: update }, location.origin);
    send('batch:read', { requestId: 'stopped', file: {
      ...file, itemId: canceled.itemId, itemRevision: canceled.revision, attemptId: canceled.attemptId,
    } });
    await tick();
    expect(post).toHaveBeenLastCalledWith({ type: 'batch:file', scope, requestId: 'stopped', status: 'unavailable' }, location.origin);
    expect(progress).toHaveBeenCalledTimes(2);
    send('batch:read', { requestId: 'valid', file });
    await tick();
    expect(post).toHaveBeenLastCalledWith({
      type: 'batch:file', scope, requestId: 'valid', status: 'available', bytes: new Uint8Array([1, 2, 3]),
    }, location.origin);
  });

  it('C3/C7 断线保留最后更新时间，重连取全量，撤权立即卸载，刷新和关闭隔离迟到回应', async () => {
    const pending = Promise.withResolvers<Response>();
    progress.mockResolvedValueOnce(Response.json(first)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ ...first, revision: 6 })).mockResolvedValueOnce(Response.json({ status: 'unavailable' }))
      .mockReturnValueOnce(pending.promise);
    const frame = await open();
    const { post } = subscribe(frame);
    await tick(3000);
    expect(screen.getByText(/正在重新连接.*上次更新/)).toBeVisible();
    expect(screen.getByTitle('批次进度')).toBe(frame);
    await tick(3000);
    expect(progress.mock.calls[2]![0]).toEqual({ action: 'progress', query });
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ progress: { ...first, revision: 6 } }), location.origin);
    await tick(3000);
    expect(screen.queryByTitle('批次进度')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('批次工作台不可用');
    fireEvent.click(button('刷新批次工作台'));
    await tick();
    fireEvent.click(button('返回任务详情'));
    expect(progress.mock.calls.at(-1)?.[1].signal?.aborted).toBe(true);
    pending.resolve(Response.json(first));
    await tick(30000);
    expect(screen.queryByTitle('批次进度')).toBeNull();
    expect(progress).toHaveBeenCalledTimes(5);
    expect(back).toHaveBeenCalledOnce();
  });

  it('C6/C7 显式授权的工作台页面缺失时可返回，不回退其他地址', async () => {
    for (const agent of ['.', '..', 'a/b', 'agent?url', 'https://example.invalid', 'a%2fb']) {
      expect(batchViewerRoute(agent)).toBeUndefined();
    }
    progress.mockResolvedValueOnce(Response.json(first));
    const frame = await open();
    Object.defineProperty(frame.contentDocument!, 'title', { value: '暂无应用' });
    fireEvent.load(frame);
    expect(screen.queryByTitle('批次进度')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('批次工作台不可用');
    fireEvent.click(button('返回任务详情'));
    expect(back).toHaveBeenCalledOnce();
  });

  it('C6 更换批次时销毁原文档及在途授权，旧窗口不能再读取，焦点在内嵌页面也可按 Esc 返回', async () => {
    const grant = Promise.withResolvers<Response>();
    const candidate = { ...first, counts: change.counts, items: items.map(item => item.ordinal === 2 ? second : item) };
    progress.mockResolvedValueOnce(Response.json(candidate)).mockReturnValueOnce(grant.promise)
      .mockResolvedValueOnce(Response.json({ ...first, pageId: 'new-page', batchKey: 'c'.repeat(64) }));
    const original = await open();
    const { send, post } = subscribe(original);
    send('batch:read', { requestId: 'one', file });
    await tick(3000);
    const frame = screen.getByTitle('批次进度') as HTMLIFrameElement;
    expect(frame).not.toBe(original);
    expect(progress.mock.calls[1]![1].signal?.aborted).toBe(true);
    grant.resolve(Response.json({ status: 'available', ticket: 'old', expiresAt: Date.now() + 1000 }));
    send('batch:read', { requestId: 'two', file });
    await tick();
    expect(progress).toHaveBeenCalledTimes(3);
    expect(post).toHaveBeenCalledTimes(2);
    fireEvent.load(frame);
    fireEvent.keyDown(frame.contentDocument!, { key: 'Escape' });
    expect(back).toHaveBeenCalledOnce();
  });

  it.each([{ dependsOn: [parent.id] }, { dependsOn: [] }, { dependsOn: ['unrelated'] }])('C1 不从上游连线推断工作台 %o', async patch => {
    await detail({ ...task, ...patch });
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('等待上游');
    expect(files).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
  });

  it('C8 审批证据在打开时冻结，更新时保留意见', async () => {
    const run = await detail({ ...task, status: 'waiting_hitl', output: '证据甲', acceptance: {
      mode: 'user', question: '人工核对', approverRole: 'user', approverName: '审批人',
      requestId: 'approval', attemptId: 'attempt-1', leaseEpoch: 1, options: ['approve', 'reject', 'edit'],
    } });
    const text = screen.getByLabelText('其他处理意见');
    fireEvent.change(text, { target: { value: '保留这条意见' } });
    run.tasks[1] = { ...run.tasks[1]!, output: '证据乙', dependsOn: [], standalone: { ...standalone, workItemRevision: 2 } };
    await tick(3000);
    expect(screen.queryByTitle('批次进度')).toBeNull();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('证据甲');
    expect(screen.getByLabelText('任务详情')).not.toHaveTextContent('证据乙');
    expect(screen.getByText(/结果已更新/)).toBeVisible();
    expect(text).toHaveValue('保留这条意见');
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  });
});

const report = (total: number): string => `<!doctype html><html><head><style>h1{color:teal}</style></head>
  <body><h1>已交付 ${total} 项</h1><table><tr><td>助手生成的报告</td></tr></table></body></html>`;
const delivery = { ...standalone, hasFileDelivery: true, artifactDisplay: 'html' } as const;
const submitted: BoardTask = { ...task, standalone: delivery, status: 'completed', output: '交付说明' };
const queryFile = { ...ref, workItemId: task.id };
function metadata(
  body: string, state: StandaloneDeliverable['state'] = 'accepted', artifactDisplay: StandaloneDeliverable['artifactDisplay'] = 'html',
): StandaloneDeliverable {
  const expiresAt = Date.now() + 60_000;
  const file = { expiresAt, ref: `delivery-${expiresAt}-${'a'.repeat(64)}`, displayName: 'report.html',
    revision: 1, state, artifactDisplay, bytes: new TextEncoder().encode(body).length, digest: 'b'.repeat(64) };
  return file;
}
const binary = (text: string): Response => new Response(new TextEncoder().encode(text), {
  headers: { 'content-type': 'application/octet-stream' },
});

describe('ACB.10 交付任务', () => {
  it('C4/C8 人工验收优先于行汇总，不给逐项父任务生成额外文件入口', async () => {
    await detail(task, { ...parent, status: 'waiting_hitl', standalone: { ...delivery,
      items: parent.standalone!.items!.map(row => ({ ...row, status: 'submitted' })) } });
    fireEvent.click(button('关闭任务详情'));
    const card = button(/逐项处理/);
    expect(card).toHaveTextContent('已生成，待验收');
    fireEvent.click(card);
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('已生成，待验收');
    expect(files).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it('C3 断线保留进度，重连后过期版本不能覆盖最新计数', async () => {
    const run = await detail();
    fireEvent.click(button('关闭任务详情'));
    board.mockRejectedValueOnce(new Error('offline'));
    await tick(3000);
    expect(screen.getByText(/正在重新连接.*上次更新/)).toBeVisible();
    expect(button(/逐项处理/)).toHaveTextContent('排队 20');
    const updated = { ...run, revision: 6, tasks: [{ ...parent, standalone: { ...parent.standalone!,
      items: parent.standalone!.items!.map(row => ({ ...row, status: 'submitted' })) } }, task] };
    board.mockResolvedValueOnce(Response.json({ projects: [], standaloneRuns: [updated], taskCount: 2 }));
    await tick(3000);
    expect(button(/逐项处理/)).toHaveTextContent('已交付 20');
    await tick(3000);
    expect(button(/逐项处理/)).toHaveTextContent('已交付 20');
    expect(launch).not.toHaveBeenCalled();
  });

  it('C1/C9 等待上游时不查询、不创建会话或工作台，真实交付到达才提供入口', async () => {
    const file = metadata(report(20));
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }));
    const run = await detail({ ...task, standalone: delivery });
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('等待交付');
    expect(screen.queryByRole('button', { name: entry })).toBeNull();
    expect(files).not.toHaveBeenCalled();
    run.tasks[1] = submitted;
    await tick(3000);
    expect(button('查看页面')).toBeVisible();
    expect(files).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([1, 20])('C9 单次及汇总报告按需查看、返回并重新授权下载，交付项数 %i', async total => {
    const html = report(total);
    const file = metadata(html);
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }))
      .mockResolvedValueOnce(binary(html)).mockResolvedValueOnce(binary(html));
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL = vi.fn(() => 'blob:authorized');
      static override revokeObjectURL = vi.fn();
    });
    await detail({ ...submitted, dependsOn: total === 1 ? [] : [parent.id] });
    await tick(9000);
    const section = within(screen.getByLabelText('交付物'));
    const show = section.getByRole('button', { name: '查看页面' });
    expect(files.mock.calls.map(([command]) => command)).toEqual([{ action: 'list', query: queryFile }]);
    expect(screen.queryByTitle('report.html')).toBeNull();
    fireEvent.click(show);
    await tick();
    expect(screen.getByTitle('report.html')).toHaveAttribute('sandbox', '');
    expect(screen.getByTitle('report.html').getAttribute('srcdoc')).toContain(`已交付 ${total} 项`);
    expect(button('返回任务详情')).toHaveFocus();
    fireEvent.keyDown(button('返回任务详情'), { key: 'Escape' });
    expect(show).toHaveFocus();
    fireEvent.click(section.getByRole('button', { name: /下载/ }));
    await tick();
    expect(save).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:authorized');
    expect(files.mock.calls.slice(1).map(([command]) => command)).toEqual(['preview', 'download'].map(purpose =>
      ({ action: 'file', query: { ...queryFile, ref: file.ref, purpose } })));
    expect(progress).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });

  it('C8/C10 待审报告须显式标记，换版后保留原说明并关闭报告，不能打开新版本', async () => {
    const html = report(20);
    const file = metadata(html, 'pending_hitl');
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] })).mockResolvedValueOnce(binary(html));
    const run = await detail({ ...submitted, status: 'waiting_hitl', acceptance: {
      mode: 'user', question: '人工核对', approverRole: 'user', approverName: '审批人',
      requestId: 'approval', attemptId: 'attempt-1', leaseEpoch: 1, options: ['approve', 'reject', 'edit'],
    } });
    await tick();
    expect(screen.getByLabelText('交付物')).toHaveTextContent('待验收');
    fireEvent.click(button('查看页面'));
    await tick();
    expect(screen.getByRole('dialog')).toHaveTextContent('待验收');
    run.tasks[1] = { ...run.tasks[1]!, output: '新版说明', standalone: { ...delivery, workItemRevision: 2 } };
    await tick(3000);
    expect(screen.queryByTitle('report.html')).toBeNull();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('交付说明');
    expect(screen.getByLabelText('任务详情')).not.toHaveTextContent('新版说明');
    expect(screen.queryByRole('button', { name: '查看页面' })).toBeNull();
    expect(files.mock.calls.slice(2).every(([command]) => (command as { action: string }).action === 'list')).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it('C9 不按后缀猜测展示方式，旧文件只允许下载，非文件任务不查清单', async () => {
    const file = { ...metadata('旧版', 'accepted', 'default'), displayName: '报告.md' };
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] }));
    await detail({ ...submitted, standalone: { ...delivery, artifactDisplay: undefined } });
    await tick();
    expect(button(/下载/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /查看页面|查看文档|预览/ })).toBeNull();
    expect(files).toHaveBeenCalledOnce();
  });

  it('C9 只有展示配置但不是正式文件交付时不申请文件权限', async () => {
    await detail({ ...submitted, standalone: { ...standalone, artifactDisplay: 'html' } });
    await tick();
    expect(files).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '查看页面' })).toBeNull();
  });

  it('C11 文件任务的说明不得加载远程资源或直接解释网页源码', async () => {
    const output = '交付说明 ![图](https://blocked.invalid/leak.png) [查看](https://blocked.invalid)';
    files.mockResolvedValueOnce(Response.json({ status: 'unavailable' }));
    await detail({ ...submitted, output });
    await tick();
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('交付说明');
    expect(screen.getByLabelText('任务详情').querySelector('img,iframe,a')).toBeNull();
  });

  it('C10 详情关闭时放弃迟到的下载结果', async () => {
    const late = Promise.withResolvers<Response>();
    const file = metadata(report(1));
    files.mockResolvedValueOnce(Response.json({ status: 'available', files: [file] })).mockReturnValueOnce(late.promise);
    const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await detail(submitted);
    await tick();
    fireEvent.click(button(/下载/));
    fireEvent.click(button('关闭任务详情'));
    expect(files.mock.calls[1]?.[1].signal?.aborted).toBe(true);
    late.resolve(binary(report(1)));
    await tick();
    expect(save).not.toHaveBeenCalled();
  });
});
