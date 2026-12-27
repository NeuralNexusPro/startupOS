import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SupervisorTaskBoardWindow } from '../SupervisorTaskBoardWindow';

const events = vi.hoisted(() => new Map<string, (data: string) => void>());
const create = vi.hoisted(() => vi.fn(async (_input: { projectId: string }): Promise<{ success: boolean; data: { id: string } }> => ({ success: true, data: { id: 'session-new' } })));
const execute = vi.hoisted(() => vi.fn(async (_id: string) => ({ success: true })));
const send = vi.hoisted(() => vi.fn(async (sessionId: string, message: string) => {
  events.get(sessionId)?.(JSON.stringify({ sessionId, id: message, seq: 1, type: 'USER_INPUT', source: 'user',
    payload: { message }, timestamp: new Date().toISOString() }));
  return { success: true };
}));
vi.mock('@originos/core/lib/integrations/electron/services/collaboration', () => ({
  createCollaborationSession: create,
  executeCollaborationSession: execute,
  getCollaborationTopology: async () => ({ success: true, data: { agents: {} } }),
  subscribeCollaborationEvents: (id: string, callback: (data: string) => void) => {
    events.set(id, callback); return () => events.delete(id);
  },
  sendCollaborationMessage: send,
}));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: () => null, ProjectWorkspace: () => null }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: () => undefined, loadFromServer: vi.fn() };
  return { useSettingsStore: (read: (value: typeof settings) => unknown) => read(settings) };
});

const published = [{ id: 'a', name: '写作', version: 1, deliveryCount: 2 }, { id: 'b', name: '编辑', version: 4, deliveryCount: 1 }];
const ref = { definitionId: 'a', runId: 'run1' };
const ledger = { data: { scope: { definitionId: 'a' }, definitionVersion: 1, runId: 'run1' } };
const task = {
  id: 'outline', runId: ref.runId, title: '提纲', description: '描写清晨', status: 'waiting_hitl', sessionId: ref.runId,
  source: 'standalone', standalone: { requestId: 'req', definitionId: 'a', criteria: ['短文'], upstream: [], downstream: ['正文'],
    artifactName: 'outline.md', runRevision: 5, workItemRevision: 3 },
  acceptance: { approverName: '用户', question: '提纲是否通过？' }, output: '**晨雾**', createdAt: '2026-12-03T00:00:00Z',
};
const retry = {
  ...ref, action: 'retryTask', workItemId: task.id, operationId: expect.any(String),
  expectedRunRevision: task.standalone.runRevision, expectedWorkItemRevision: task.standalone.workItemRevision,
};
const run = { ...ref, taskTitle: '清晨短文', requestId: 'req', name: '写作', createdAt: task.createdAt, definitionVersion: 1,
  status: 'running', message: '窗上的雾气', tasks: [task] };
const empty = { projects: [], taskCount: 0 };
const detail = { ...empty, taskCount: 1, standaloneRuns: [run] };
const projects = ['甲', '乙'].map(name => ({ projectId: name, projectName: name, source: 'supervisor', tasks: [],
  conversations: [{ sessionId: `session-${name}`, entries: [] }] }));
const reply = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const requests: Array<Record<string, unknown>> = [];
function mockBoard(board: unknown = empty, custom?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (typeof init?.body === 'string') {requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);}
    const override = custom?.(url, init);
    if (override) {return override;}
    if (init?.method === 'POST' && requests.at(-1)?.['action'] === 'retryTask') {return reply({ status: 'ordinary' });}
    if (init?.method === 'PATCH' && requests.at(-1)?.['action'] === 'execute') {
      return reply({ data: { ...ledger.data, workItems: [
        { id: task.id, status: 'completed', dependsOn: [] }, { id: 'draft', status: 'pending', dependsOn: [task.id] },
      ] } });
    }
    if (url.includes('view=launchable')) {return reply({ data: published });}
    if (url.includes('/runs')) {return reply(ledger);}
    if (url.includes('runId=')) {return reply(detail);}
    return reply(board);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const click = (name: string): void => {fireEvent.click(screen.getByRole('button', { name }));};
function sendProjectInstruction(): void {
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '普通项目对话' } });
  click('发送消息');
}
async function compose(message: string): Promise<HTMLElement> {
  click('发起任务');
  const input = await screen.findByLabelText('本次任务要求');
  fireEvent.change(input, { target: { value: message } });
  return input;
}

afterEach(() => {
  vi.unstubAllGlobals(); requests.length = 0; send.mockClear(); create.mockClear(); execute.mockClear(); window.dispatchEvent(new Event('beforeunload'));
});

describe('看板发起协作', () => {
  it('keeps drafts per release, restores keyboard focus and never writes on open or collapse', async () => {
    mockBoard(); render(<SupervisorTaskBoardWindow />);
    const input = await compose('草稿');
    expect(input).toHaveFocus();
    const choice = screen.getByLabelText('已发布协作');
    fireEvent.change(choice, { target: { value: 'b:4' } });
    expect(screen.getByLabelText('本次任务要求')).toHaveValue('');
    fireEvent.change(choice, { target: { value: 'a:1' } });
    fireEvent.keyDown(screen.getByLabelText('本次任务要求'), { key: 'Escape' });
    expect(screen.getByRole('button', { name: '发起任务' })).toHaveFocus();
    click('发起任务');
    expect(await screen.findByLabelText('本次任务要求')).toHaveValue('草稿');
    expect(requests).toEqual([]);
  });

  it('preselects a converted project’s published definition without opening a Supervisor', async () => {
    mockBoard({ projects: [{ projectId: 'old', source: 'standalone', projectName: '旧项目', standaloneRun: { ...run, definitionId: 'b' }, tasks: [] }] });
    render(<SupervisorTaskBoardWindow initialProjectId="old" />);
    await screen.findByRole('region', { name: '运行记录' });
    await compose('继续写作');
    expect(screen.getByLabelText('已发布协作')).toHaveValue('b:4');
    expect(screen.queryByLabelText('协作对话')).toBeNull();
    expect(requests).toEqual([]);
  });

  it('distinguishes read failure from no published targets and links back to the builder', async () => {
    let offline = true;
    mockBoard(empty, url => url.includes('launchable') ? reply({ data: [] }, offline ? 503 : 200) : undefined);
    const build = vi.fn(); render(<SupervisorTaskBoardWindow onBuild={build} />);
    click('发起任务'); await screen.findByText('无法读取已发布的协作。');
    offline = false; click('重新加载'); await screen.findByText('还没有已发布的协作');
    click('去构建协作'); expect(build).toHaveBeenCalledOnce(); expect(requests).toEqual([]);
  });

  it('ignores IME/Shift Enter and rejects whitespace and 4001 code points; sends 4000 once then advances', async () => {
    mockBoard(); render(<SupervisorTaskBoardWindow />);
    const input = await compose(' \n  ');
    expect(screen.getByText('发送')).toBeDisabled();
    const message = '雾🌁'.repeat(2000);
    fireEvent.change(input, { target: { value: `${message  }气` } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('发送')).toBeDisabled();
    fireEvent.change(input, { target: { value: ` ${  message  }\n` } });
    fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true }); expect(requests).toEqual([]);
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByText('正在发送…')).toBeVisible();
    await screen.findByText('查看证据');
    expect(requests).toEqual([{ action: 'launch', requestId: expect.any(String), definitionId: 'a', version: 1, message }, { action: 'advance', ...ref }]);
  });
});

describe('运行恢复与验收', () => {
  it('checks a lost response by request ID and only resends the same intent after a 404', async () => {
    const api = mockBoard(empty, (url, init) => {
      if (init?.method === 'POST' && requests.length === 1) {throw new Error('offline');}
      if (url.includes('?requestId=')) {return reply({}, 404);}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />); await compose('窗上的雾气'); click('发送');
    await screen.findByText('核对发送结果'); expect(screen.queryByText('发送')).toBeNull();
    click('核对发送结果'); await screen.findByText('重新发送');
    expect(api).toHaveBeenCalledWith(`/api/agent-collaborations/runs?requestId=${requests[0]?.['requestId']}`, { cache: 'no-store' });
    expect(requests).toHaveLength(1); click('重新发送'); await screen.findByText('查看证据');
    expect(requests[1]).toEqual(requests[0]); expect(requests[2]).toEqual({ action: 'advance', ...ref });
  });

  it('reads older history and restores original requirements and evidence without writing', async () => {
    mockBoard({ ...empty, nextCursor: 'next' }, url => url.endsWith('?cursor=next') ? reply(detail) : undefined);
    render(<SupervisorTaskBoardWindow />);
    fireEvent.click(await screen.findByText('加载更多运行')); await screen.findByText('提纲');
    choose('collaboration:a');
    fireEvent.change(screen.getByLabelText('历史运行'), { target: { value: JSON.stringify(['a', 'run1']) } });
    await screen.findByText(run.message); click('刷新'); fireEvent.click(await screen.findByText('查看证据'));
    expect(screen.getByText('晨雾')).toBeVisible(); expect(requests).toEqual([]);
  });

  it.each(['approve', 'reject', 'revise'])('submits %s at the viewed revisions; only approval advances', async decision => {
    mockBoard(); render(<SupervisorTaskBoardWindow initialRun={ref} />);
    fireEvent.click(await screen.findByText('查看证据'));
    if (decision === 'revise') {
      fireEvent.change(screen.getByLabelText('其他处理意见'), { target: { value: 'approve' } }); click('提交其他内容');
    } else {click(decision === 'approve' ? '同意并继续' : '拒绝');}
    await waitFor(() => expect(screen.queryByLabelText('任务详情')).toBeNull());
    expect(requests[0]).toMatchObject({ action: 'decide', ...ref, workItemId: 'outline', decision,
      expectedRunRevision: 5, expectedWorkItemRevision: 3, ...(decision === 'revise' ? { note: 'approve' } : {}) });
    expect(requests.slice(1)).toEqual(decision === 'approve' ? [{ action: 'advance', ...ref }] : []);
  });

  it('reports stale approval, refreshes and does not release downstream work', async () => {
    mockBoard(empty, (url, init) => {
      if (init?.method === 'PATCH') {return reply({ error: '验收已过期' }, 409);}
      if (url.includes('runId=') && requests.length) {return reply({ ...detail, standaloneRuns: [{ ...run, tasks: [{ ...task, status: 'completed' }] }] });}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow initialRun={ref} />); fireEvent.click(await screen.findByText('查看证据')); click('同意并继续');
    await screen.findByText('验收已过期'); click('关闭任务详情');
    await within(screen.getByLabelText('已完成任务')).findByText('提纲'); expect(requests).toHaveLength(1);
  });

  it('only executes a failed item on explicit retry and hides continue while a worker holds its lease', async () => {
    let active = false;
    mockBoard(empty, (url, init) => {
      if (init?.method === 'PATCH') {active = true;}
      if (url.includes('runId=')) {return reply({ ...detail, standaloneRuns: [{ ...run, tasks: [{ ...task, status: active ? 'running' : 'revision',
        standalone: { ...task.standalone, ...(active ? { leaseExpiresAt: '2099-12-15T00:00:00Z' } : { failureReason: '模型不可用' }) } }] }] });}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow initialRun={ref} />); await screen.findByText('模型不可用');
    fireEvent.click(screen.getByText('查看详情')); expect(requests).toEqual([]); click('重试此任务');
    await waitFor(() => expect(screen.queryByText('模型不可用')).toBeNull());
    expect(screen.queryByText('继续执行')).toBeNull();
    expect(requests).toEqual([retry, { ...ref, action: 'execute', workItemId: 'outline', operationId: requests[0]?.['operationId'] },
      { ...ref, action: 'advance' }]);
  });
});

describe('项目会话隔离', () => {
  it('keeps the real launcher subscribed across collapse and routes follow-ups to the chosen project', async () => {
    mockBoard({ projects, taskCount: 0 }); render(<SupervisorTaskBoardWindow />);
    await screen.findByText('甲'); fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '甲' } });
    await screen.findByLabelText('消息'); expect(events.has('session-甲')).toBe(true);
    sendProjectInstruction(); await screen.findByText('普通项目对话');
    click('收起协作对话'); click('展开协作对话'); sendProjectInstruction();
    fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '乙' } });
    await screen.findByLabelText('消息'); expect(events.has('session-乙')).toBe(true);
    expect(screen.queryByText('普通项目对话')).toBeNull(); sendProjectInstruction();
    await screen.findByText('普通项目对话');
    expect(send.mock.calls.map(([id]) => id)).toEqual(['session-甲', 'session-甲', 'session-乙']);
  });

  it('does not replace the selected project or reveal the previous message on late acceptance', async () => {
    let finish: (response: Response) => void = () => undefined;
    mockBoard({ projects, taskCount: 0 }, (_, init) => init?.method === 'POST' ? new Promise(resolve => { finish = resolve; }) : undefined);
    render(<SupervisorTaskBoardWindow />); await compose('上一条要求'); click('发送');
    fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '乙' } });
    await screen.findByLabelText('消息'); await act(async () => {finish(reply(ledger));});
    expect(screen.getByLabelText('筛选范围')).toHaveValue('乙'); expect(screen.queryByText('上一条要求')).toBeNull();
    click('任务已受理，查看运行'); await screen.findByText('查看证据');
  });
});


describe('新项目会话准备', () => {
  it('can start a conversation in an empty project and return to all tasks without losing runs', async () => {
    mockBoard({ ...detail, projects: [{ ...projects[0], conversations: [] }] });
    render(<SupervisorTaskBoardWindow />);
    await screen.findByText('提纲');
    choose('甲');
    await screen.findByLabelText('消息');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: '甲' }));
    expect(screen.queryByText('提纲')).toBeNull();
    expect(screen.getAllByText('暂无任务')).toHaveLength(4);
    sendProjectInstruction();
    await screen.findByText('普通项目对话');
    expect(send.mock.calls.map(([id, message]) => [id, message])).toEqual([['session-new', '普通项目对话']]);
    choose('all');
    expect(screen.queryByText('普通项目对话')).toBeNull();
    expect(screen.getByText('提纲')).toBeInTheDocument();
  });

  it('subscribes before starting a fresh session and ignores creation completing after switching projects', async () => {
    let complete: (result: { success: boolean; data: { id: string } }) => void = () => undefined;
    create.mockImplementationOnce(() => new Promise<{ success: boolean; data: { id: string } }>(resolve => {complete = resolve;}));
    execute.mockImplementation(async (id: string) => {
      expect(events.has(id)).toBe(true);
      return { success: true };
    });
    mockBoard({ projects: [{ ...projects[0], conversations: [] }, projects[1]], taskCount: 0 });
    render(<SupervisorTaskBoardWindow />); await screen.findByText('甲'); fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '甲' } });
    await screen.findByText('正在准备项目会话…');
    fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '乙' } });
    await screen.findByLabelText('消息');
    await act(async () => {complete({ success: true, data: { id: 'session-late' } });});
    expect(events.has('session-late')).toBe(false); expect(execute).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '甲' } });
    await waitFor(() => expect(execute).toHaveBeenCalledWith('session-new'));
    expect(events.has('session-new')).toBe(true);
  });
});


it('preserves the original target when recovering a request after changing contexts', async () => {
  let body: unknown;
  mockBoard({ projects, taskCount: 0 }, (url, init) => {
    if (init?.method === 'POST') {body = ledger; throw new Error('response lost');}
    if (url.includes('?requestId=')) {return reply(body);}
    return undefined;
  });
  render(<SupervisorTaskBoardWindow />); await compose('保留请求归属'); click('发送');
  await screen.findByText('核对发送结果');
  fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: '乙' } });
  await screen.findByLabelText('消息');
  fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value: 'all' } });
  click('发起任务'); click('核对发送结果');
  await screen.findByText('任务已受理，查看运行');
  expect(screen.queryByText('查看证据')).toBeNull();
  expect(screen.getByLabelText('筛选范围')).toHaveValue('all');
});

it('uses a closable overlay when the window is narrow', async () => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void { this.callback([{ target, contentRect: { width: 400 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
    disconnect(): void {}
  });
  mockBoard(); render(<SupervisorTaskBoardWindow />);
  const input = await compose('窄屏任务');
  expect(screen.getByLabelText('任务会话').parentElement).toHaveClass('absolute', 'inset-0');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByLabelText('任务会话')).toBeNull();
  expect(screen.getByText('发起任务')).toHaveFocus();
});

describe('重新进入看板', () => {
  it('recovers an unresolved send after unmount, ignores a late response and clears storage on confirmation', async () => {
    let finish: (result: Response) => void = () => undefined;
    const api = mockBoard(empty, (_, init) => init?.method === 'POST' ? new Promise(resolve => {finish = resolve;}) : undefined);
    const original = render(<SupervisorTaskBoardWindow />);
    await compose('确认原消息'); click('发送'); original.unmount();
    const restored = render(<SupervisorTaskBoardWindow />); click('发起任务');
    expect(await screen.findByText('确认原消息')).toBeVisible();
    await act(async () => {finish(reply(ledger));});
    expect(requests).toHaveLength(1);
    click('核对发送结果'); await screen.findByText('查看证据');
    expect(api).toHaveBeenCalledWith(`/api/agent-collaborations/runs?requestId=${requests[0]?.['requestId']}`, { cache: 'no-store' });
    expect(requests[1]).toEqual({ action: 'advance', ...ref });
    restored.unmount();
    render(<SupervisorTaskBoardWindow />); click('发起任务');
    expect(await screen.findByLabelText('本次任务要求')).toHaveValue('');
  });

  it('keeps the same request ID when a lost launch was not accepted before remount', async () => {
    mockBoard(empty, (url, init) => {
      if (init?.method === 'POST' && requests.length === 1) {throw new Error('offline');}
      if (url.includes('?requestId=')) {return reply({}, 404);}
      return undefined;
    });
    const first = render(<SupervisorTaskBoardWindow />); await compose('旧任务重发'); click('发送');
    await screen.findByText('核对发送结果'); first.unmount();
    render(<SupervisorTaskBoardWindow />); click('发起任务');
    fireEvent.click(await screen.findByText('核对发送结果')); fireEvent.click(await screen.findByText('重新发送'));
    await screen.findByText('查看证据');
    expect(requests[1]).toEqual(requests[0]);
    expect(requests).toHaveLength(3);
  });

  it('任务超时但宿主未允许重试时只显示执行状态', async () => {
    const overdue = { ...task, status: 'running', standalone: {
      ...task.standalone, canRetry: false, leaseExpiresAt: '2000-01-01T00:00:00Z',
    } };
    mockBoard(empty, url => url.includes('runId=') ? reply({ ...detail, standaloneRuns: [{ ...run, tasks: [overdue] }] }) : undefined);
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await screen.findByText('执行状态待确认');
    fireEvent.click(screen.getByText('查看详情'));
    expect(await screen.findByText(/尚未确认执行是否结束/)).toBeVisible();
    expect(screen.queryByLabelText('任务重试')).toBeNull();
    expect(requests).toEqual([]);
  });

  it('requires explicit execution for an expired task instead of advancing or reclaiming it on read', async () => {
    const overdue = { ...task, status: 'running', standalone: { ...task.standalone, leaseExpiresAt: '2000-01-01T00:00:00Z' } };
    mockBoard(empty, url => url.includes('runId=') ? reply({ ...detail, standaloneRuns: [{ ...run, tasks: [overdue] }] }) : undefined);
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    await screen.findByText('执行超时'); expect(screen.queryByText('继续执行')).toBeNull(); click('刷新');
    fireEvent.click(await screen.findByText('查看并重试')); expect(requests).toEqual([]);
    click('重试此任务');
    await waitFor(() => expect(requests).toEqual([
      retry, { ...ref, action: 'execute', workItemId: 'outline', operationId: requests[0]?.['operationId'] }, { ...ref, action: 'advance' },
    ]));
  });
});

const lane = (name: string): ReturnType<typeof within> => within(screen.getByLabelText(`${name}任务`));
const choose = (value: string): void => {fireEvent.change(screen.getByLabelText('筛选范围'), { target: { value } });};
const nextTask = { ...task, id: 'body', title: '按提纲写正文', status: 'planned' };

describe('统一交付看板', () => {
  it('T15: keeps four columns on empty results; unifies projects and runs, deduplicating conversions', async () => {
    const converted = { ...run, runId: 'converted' };
    mockBoard({ projects: [
      { ...projects[0], tasks: [{ id: 'normal', title: '分配采购', source: 'supervisor', projectId: '甲', sessionId: 'old', status: 'running' }] },
      { source: 'standalone', standaloneRun: converted, projectId: 'converted', projectName: '已转项目',
        tasks: [{ ...task, projectId: 'converted', runId: 'converted', title: '转项目交付', status: 'completed' }] },
    ], standaloneRuns: [converted, { ...run, tasks: [task, nextTask] }], taskCount: 4 });
    render(<SupervisorTaskBoardWindow />);
    await screen.findByText('清晨短文');
    const board = within(screen.getByLabelText('交付看板'));
    expect(screen.getByRole('option', { name: '全部任务 · 3' })).toBeInTheDocument();
    expect(lane('进行中').getByRole('button', { name: /甲.*分配采购/ })).toBeVisible();
    expect(lane('待执行').getByText('暂无任务')).toBeVisible();
    expect(lane('待验收').getByText('子任务 0/2')).toBeVisible();
    expect(lane('待验收').getByText('提纲')).toBeVisible();
    expect(lane('已完成').getByRole('button', { name: /已转项目.*转项目交付/ })).toBeVisible();
    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: '采购' } });
    expect(board.getAllByRole('button')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: '不存在' } });
    expect(board.queryAllByRole('button')).toHaveLength(0);
    expect(board.getAllByText('无匹配任务')).toHaveLength(4);
    expect(screen.getByText('发起任务')).toBeEnabled();
  });

  it('T16: shows the same columns after launch, releases the downstream item then completes both', async () => {
    let approvals = 0;
    mockBoard(empty, (url, init) => {
      if (init?.method === 'PATCH' && requests.at(-1)?.['action'] === 'decide') {approvals++;}
      if (!url.includes('runId=')) {return undefined;}
      return reply({ ...detail, standaloneRuns: [{ ...run, status: approvals === 2 ? 'completed' : 'running', tasks: [
        { ...task, status: approvals ? 'completed' : 'waiting_hitl' },
        { ...nextTask, status: ['planned', 'waiting_hitl', 'completed'][approvals] },
      ] }] });
    });
    render(<SupervisorTaskBoardWindow />); await compose(run.message); click('发送');
    await lane('待验收').findByText('提纲'); expect(lane('待执行').getByText('按提纲写正文')).toBeVisible();
    fireEvent.click(lane('待验收').getByText('提纲')); click('同意并继续');
    await lane('待验收').findByText('按提纲写正文');
    expect(lane('已完成').getByText('提纲')).toBeVisible();
    fireEvent.click(lane('待验收').getByText('按提纲写正文')); click('同意并继续');
    await lane('已完成').findByText('按提纲写正文');
    expect(lane('已完成').getAllByRole('button')).toHaveLength(2);
    expect(screen.getByLabelText('运行记录')).toHaveTextContent('已完成 · 子任务 2/2');
    expect(requests.filter(value => value['action'] === 'decide').map(value => value['workItemId'])).toEqual(['outline', 'body']);
  });

  it('T17: loads evidence for the exact run on a later page, and refreshes it after approval', async () => {
    let finish: (result: Response) => void = () => undefined;
    const otherTask = { ...task, runId: 'run2', sessionId: 'run2', output: undefined };
    const otherRun = { ...run, taskTitle: '午后短文', runId: 'run2', tasks: [otherTask] };
    let approved = false;
    mockBoard({ ...detail, nextCursor: 'older' }, (url, init) => {
      if (url.includes('cursor=older')) {return reply({ ...empty, standaloneRuns: [{ ...otherRun,
        tasks: [{ ...otherTask, status: approved ? 'completed' : 'waiting_hitl' }] }] });}
      if (url.includes('runId=run2')) {return new Promise(resolve => {finish = resolve;});}
      if (init?.method === 'PATCH') {approved = true;}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />); fireEvent.click(await screen.findByText('加载更多运行'));
    const target = await lane('待验收').findByRole('button', { name: /查看子任务：提纲.*午后短文/ });
    fireEvent.click(target);
    expect(screen.getByText('正在读取交付证据…')).toBeVisible();
    expect(screen.queryByText('同意并继续')).toBeNull();
    await act(async () => {finish(reply({ ...empty, standaloneRuns: [{ ...otherRun, tasks: [{ ...otherTask, output: '另一份证据',
      standalone: { ...task.standalone, runRevision: 9, workItemRevision: 6 } }] }] }));});
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('另一份证据');
    expect(screen.getByLabelText('筛选范围')).toHaveValue('all');
    click('同意并继续');
    await lane('已完成').findByRole('button', { name: /午后短文.*子任务 1\/1/ });
    expect(lane('待验收').getByRole('button', { name: /查看子任务：提纲.*清晨短文/ })).toBeEnabled();
    expect(requests[0]).toMatchObject({ action: 'decide', runId: 'run2', expectedRunRevision: 9, expectedWorkItemRevision: 6 });
  });

  it('T17–18: never applies late evidence to the next drawer, returns focus and opens a run read-only', async () => {
    let finish: (result: Response) => void = () => undefined;
    const other = { ...run, taskTitle: '午后短文', runId: 'run2', tasks: [{ ...task, runId: 'run2' }] };
    mockBoard({ ...detail, standaloneRuns: [run, other] }, url => url.includes('runId=run2') ? new Promise(resolve => {finish = resolve;}) : undefined);
    render(<SupervisorTaskBoardWindow />);
    const late = await lane('待验收').findByRole('button', { name: /查看子任务：提纲.*午后短文/ });
    fireEvent.click(late); fireEvent.keyDown(screen.getByLabelText('任务详情'), { key: 'Escape' });
    expect(late).toHaveFocus();
    const first = lane('待验收').getByRole('button', { name: /查看子任务：提纲.*清晨短文/ });
    fireEvent.click(first); await screen.findByText('晨雾');
    await act(async () => {finish(reply({ ...detail, standaloneRuns: [other] }));});
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('run1');
    click('关闭任务详情'); expect(first).toHaveFocus();
    fireEvent.click(screen.getByText('清晨短文')); await screen.findByText(run.message);
    expect(lane('待验收').getAllByRole('button')).toHaveLength(1);
    click('返回全部任务'); expect(lane('待验收').getAllByRole('article')).toHaveLength(2);
    expect(requests).toEqual([]);
  });
});


describe('协作目录和主任务', () => {
  it('groups versions by definition, keeps runs as distinct parents, and opens children with their frozen version', async () => {
    const older = { ...run, taskTitle: '上周的要求', runId: 'old', name: '旧名称', definitionVersion: 2,
      tasks: [{ ...task, runId: 'old' }, { ...nextTask, runId: 'old' }] };
    mockBoard({ ...empty, standaloneRuns: [run, older] }, url => url.includes('runId=old')
      ? reply({ ...empty, standaloneRuns: [older] }) : undefined);
    render(<SupervisorTaskBoardWindow />);
    await screen.findByText('上周的要求');
    const scope = within(screen.getByLabelText('筛选范围'));
    expect(scope.getAllByRole('option').map(item => item.textContent)).toEqual(['全部任务 · 2', '写作', '编辑']);
    choose('collaboration:a');
    expect(lane('待验收').getAllByRole('article')).toHaveLength(2);
    expect(within(screen.getByLabelText('历史运行')).getAllByRole('option')).toHaveLength(3);
    fireEvent.change(screen.getByLabelText('搜索任务'), { target: { value: '按提纲写正文' } });
    expect(lane('待验收').getAllByRole('article')).toHaveLength(1);
    fireEvent.click(screen.getByText('上周的要求'));
    await lane('待执行').findByText('按提纲写正文');
    fireEvent.click(lane('待验收').getByText('提纲'));
    expect(screen.getByLabelText('任务详情')).toHaveTextContent('协作版本v2');
    click('关闭任务详情'); click('返回主任务');
    expect(screen.getByLabelText('筛选范围')).toHaveValue('collaboration:a');
    expect(lane('待验收').getAllByRole('article')).toHaveLength(2);
    expect(requests).toEqual([]);
  });

  it('opens a published flow without runs and launches against its version, without a project session', async () => {
    const selected = { ...run, definitionId: 'b', definitionVersion: 4, runId: 'new', name: '编辑' };
    mockBoard(detail, (url, init) => {
      if (init?.method === 'POST') {return reply({ data: { scope: { definitionId: 'b' }, definitionVersion: 4, runId: 'new' } });}
      if (url.includes('runId=new')) {return reply({ ...empty, standaloneRuns: [selected] });}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />);
    await screen.findByRole('option', { name: '编辑' }); choose('collaboration:b');
    expect(screen.getAllByText('暂无任务')).toHaveLength(4);
    await compose('编辑新稿'); expect(screen.getByLabelText('已发布协作')).toHaveValue('b:4');
    click('发送'); await screen.findByLabelText('运行记录');
    expect(requests[0]).toMatchObject({ definitionId: 'b', version: 4, message: '编辑新稿' });
    expect(create).not.toHaveBeenCalled();
  });

  it('fetches older runs only for the selected flow and ignores late scope results', async () => {
    let finish: (response: Response) => void = () => undefined;
    const api = mockBoard({ ...empty, nextCursor: 'later' }, url => {
      if (url.includes('collaborationId=a')) {return new Promise(resolve => {finish = resolve;});}
      if (url.includes('collaborationId=b')) {return reply(empty);}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />);
    await screen.findByText('加载更多运行'); await screen.findByRole('option', { name: '编辑' });
    choose('collaboration:a');
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/collaboration/task-board?collaborationId=a', { cache: 'no-store' }));
    choose('collaboration:b');
    await act(async () => {finish(reply(detail));});
    expect(screen.queryByText('清晨短文')).toBeNull();
    expect(screen.getByLabelText('筛选范围')).toHaveValue('collaboration:b');
  });

  it('keeps two requests in one project session separate and drills down without mixing their children', async () => {
    const child = (id: string, title: string, parent: string, status: string) => ({ id, title, status, source: 'contract',
      sessionId: 'same', projectId: '甲', createdAt: task.createdAt, parentTask: { id: parent, title: parent, createdAt: task.createdAt } });
    mockBoard({ ...detail, projects: [{ ...projects[0], tasks: [child('a', '评估价格', '采购建议', 'completed'),
      child('b', '核对供应商', '采购建议', 'waiting_hitl'), child('c', '校对材料', '准备报告', 'failed')] }] });
    render(<SupervisorTaskBoardWindow />); await screen.findByText('采购建议');
    await act(async () => { choose('甲'); });
    expect(lane('待验收').getByText('子任务 1/2')).toBeVisible();
    expect(lane('需处理').getByText('准备报告')).toBeVisible();
    fireEvent.click(screen.getByText('采购建议'));
    expect(lane('已完成').getByText('评估价格')).toBeVisible();
    expect(lane('待验收').getByText('核对供应商')).toBeVisible();
    expect(screen.queryByText('校对材料')).toBeNull();
    click('返回主任务'); expect(screen.getByLabelText('筛选范围')).toHaveValue('甲');
    expect(screen.getByText('准备报告')).toBeVisible();
  });
});

describe('ACB.9 后台批次', () => {
  const batch = { data: { ...ledger.data, scope: { ...ledger.data.scope, kind: 'agent-collaboration' },
    workItems: [{ id: 'run1:model', dependsOn: [], execution: { mode: 'forEach', maxConcurrency: 4 } }] } };
  const accepted = { status: 'accepted', ...ref, definitionVersion: 1 };
  const host = window as Window & { electron?: unknown };
  type Command = { action: string };
  const bridge = (dispatch: (command: Command) => Promise<typeof accepted>): {
    collaboration: { dispatchStandaloneBatch(command: Command): Promise<unknown> };
  } => ({
    collaboration: {
      dispatchStandaloneBatch: (command: Command): Promise<unknown> => command.action === 'launchable'
        ? Promise.resolve({ status: 'launchable', data: published.map(item => ({ ...item, publishedAt: task.createdAt })) })
        : dispatch(command),
    },
  });
  afterEach(() => { delete host.electron; vi.useRealTimers(); });

  it('桌面仍经同源上传，专用 IPC 仅收到文件回执，受理后只核对运行', async () => {
    const file = drawing('xyz');
    const receipt = fileReceipt(file);
    const dispatch = vi.fn(async (_command: Command) => accepted);
    host.electron = bridge(dispatch);
    mockBoard(empty, url => {
      if (url === attachmentUrl) {return reply({ data: receipt });}
      if (url.includes('?requestId=')) {return reply(batch);}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />);
    await compose('逐项制图'); pickFiles(file);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    click('发送'); await screen.findByText('查看证据');
    expect(dispatch.mock.calls).toEqual([[
      { action: 'launch', definitionId: 'a', version: 1, requestId: expect.any(String), message: '逐项制图', attachments: [receipt] },
    ]]);
    expect(requests).toEqual([]);
  });

  it.each(['Web', '桌面'])('ACB.10-C7 %s 重试只提交打开详情时的版本，受理后只读刷新', async mode => {
    const failed = { ...task, id: 'run1:report', status: 'revision', acceptance: undefined, dependsOn: ['run1:model'],
      standalone: { ...task.standalone, canRetry: true } };
    const dispatch = vi.fn(async () => accepted);
    if (mode === '桌面') {host.electron = bridge(dispatch);}
    let updated = false;
    const api = mockBoard(empty, (url, init) => {
      if (init?.method === 'POST') {return reply(accepted);}
      if (url.includes('/runs?')) {
        return reply({ data: { ...batch.data, revision: 11, workItems: [...batch.data.workItems, { id: failed.id, revision: 9, status: 'completed', dependsOn: failed.dependsOn }] } });
      }
      if (url.includes('runId=')) {
        const live = updated ? { ...failed, title: '新版汇总',
          standalone: { ...failed.standalone, runRevision: 8, workItemRevision: 6 } } : failed;
        return reply({ ...detail, standaloneRuns: [{ ...run, tasks: [live] }] });
      }
      return undefined;
    });
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    fireEvent.click(await screen.findByText('查看详情'));
    updated = true;
    click('刷新');
    await screen.findByText('新版汇总');
    click('重试此任务');
    await waitFor(() => expect(screen.queryByLabelText('任务详情')).toBeNull());
    const expected = { ...retry, workItemId: failed.id };
    expect(dispatch.mock.calls).toEqual(mode === '桌面' ? [[expected]] : []);
    expect(requests).toEqual(mode === 'Web' ? [expected] : []);
    expect(api).toHaveBeenCalledWith('/api/agent-collaborations/runs?definitionId=a&runId=run1', { cache: 'no-store' });
  });

  it.each(['Web', '桌面'])('%s 批量后的普通中间节点重试通过，继续调度后继节点', async mode => {
    const failed = { ...task, id: 'run1:convert', status: 'revision', acceptance: undefined,
      standalone: { ...task.standalone, canRetry: true } };
    const dispatch = vi.fn(async (_command: Command) => accepted);
    if (mode === '桌面') {host.electron = bridge(dispatch);}
    const data = { ...batch.data, revision: 11, workItems: [
      ...batch.data.workItems, { id: failed.id, revision: 9, status: 'completed', dependsOn: ['run1:model'] },
      { id: 'run1:publish', status: 'pending', dependsOn: [failed.id] },
    ] };
    mockBoard(empty, (url, init) => {
      if (init?.method === 'POST') {return reply(accepted);}
      if (url.includes('/runs')) {return reply({ data });}
      if (url.includes('runId=')) {return reply({ ...detail, standaloneRuns: [{ ...run, tasks: [failed] }] });}
      return undefined;
    });
    render(<SupervisorTaskBoardWindow initialRun={ref} />);
    fireEvent.click(await screen.findByText('查看详情'));
    click('重试此任务');
    const commands = [{ ...retry, workItemId: failed.id }, { action: 'advance', ...ref }];
    await waitFor(() => expect(mode === '桌面' ? dispatch.mock.calls.map(call => call[0]) : requests).toEqual(commands));
    if (mode === '桌面') {expect(requests).toEqual([]);}
  });

  it('Web 受理后不重复推进，手动继续仍可发送命令', async () => {
    const pending = { ...run, tasks: [{ ...task, status: 'pending' }] };
    mockBoard(empty, (url, init) => {
      if (init?.method === 'POST') { return reply(batch); }
      if (url.includes('runId=')) { return reply({ ...detail, standaloneRuns: [pending] }); }
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />); await compose('逐项制图'); click('发送');
    await screen.findByText('继续执行');
    expect(requests).toHaveLength(1);
    click('继续执行');
    await waitFor(() => expect(requests[1]).toEqual({ action: 'advance', ...ref }));
  });

  it('首屏早于后台认领时只刷新投影，不定时发命令', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let prepared = true;
    const waiting = { ...run, status: 'prepared', tasks: [{ ...task, status: 'pending' }] };
    mockBoard(empty, (url, init) => {
      if (init?.method === 'POST') { return reply(batch); }
      if (url.includes('runId=')) { return reply({ ...detail, standaloneRuns: [prepared ? waiting : run] }); }
      return undefined;
    });
    render(<SupervisorTaskBoardWindow />); await compose('核对进度'); click('发送');
    await screen.findByText('继续执行');
    prepared = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.getByText('查看证据')).toBeVisible();
    expect(requests).toHaveLength(1);
  });

  it('桌面已受理后，核对时遇到 404 仍保留原请求，重开核对不发送第二条命令', async () => {
    const dispatch = vi.fn(async () => accepted);
    host.electron = bridge(dispatch);
    let readable = false;
    mockBoard(empty, url => url.includes('?requestId=') ? reply(batch, readable ? 200 : 404) : undefined);
    const first = render(<SupervisorTaskBoardWindow />);
    await compose('保留原请求'); click('发送');
    await screen.findByText('核对发送结果');
    first.unmount();
    render(<SupervisorTaskBoardWindow />); click('发起任务');
    fireEvent.click(await screen.findByText('核对发送结果'));
    await screen.findByText('暂时无法确认是否已发送，请先核对结果。');
    expect(screen.queryByText('重新发送')).toBeNull();
    readable = true;
    click('核对发送结果');
    await screen.findByText('查看证据');
    expect(dispatch).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });
});

const attachmentUrl = '/api/agent-collaborations/attachments';
function pickFiles(...files: File[]): void {
  const input = screen.getByLabelText('任务会话').querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
  const picker = vi.spyOn(input, 'click');
  click('上传文件');
  expect(picker).toHaveBeenCalledOnce();
  picker.mockRestore();
  fireEvent.change(input, { target: { files } });
}

const drawing = (bytes: string, name = '图纸.pdf'): File => new File([bytes], name, { type: 'application/pdf' });
const fileReceipt = (file: File): { id: string; name: string; size: number; sha256: string } => ({ id: crypto.randomUUID(), name: file.name, size: file.size, sha256: 'a'.repeat(64) });
const sendButton = (): HTMLElement => screen.getByRole('button', { name: '发送' });

describe('ACB5-T2 看板任务附件', () => {
  it('逐份上传中文同名文件，移除中间一份后按原顺序仅发送一次纯附件任务', async () => {
    const files = [drawing('A'), drawing('AB'), drawing('ABC')];
    const receipts = files.map(fileReceipt);
    const uploads: FormData[] = [];
    const first = Promise.withResolvers<Response>();
    mockBoard(empty, (url, init) => {
      if (url !== attachmentUrl) {return;}
      expect(init).toMatchObject({ method: 'POST', mode: 'same-origin', redirect: 'error' });
      uploads.push(init?.body as FormData);
      return uploads.length === 1 ? first.promise : reply({ data: receipts[uploads.length - 1] });
    });
    render(<SupervisorTaskBoardWindow />);
    const input = await compose('  ');
    pickFiles(...files);
    expect(uploads).toHaveLength(1);
    expect(screen.getByText('上传中...')).toBeVisible();
    expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(requests).toEqual([]);
    await act(async () => { first.resolve(reply({ data: receipts[0] })); });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(uploads).toHaveLength(3);
    uploads.forEach((form, i) => {
      expect([...form.keys()]).toEqual(['definitionId', 'version', 'file']);
      expect(form.get('definitionId')).toBe('a');
      expect(form.get('version')).toBe('1');
      expect(form.get('file')).toBe(files[i]);
    });
    expect(screen.getAllByText('图纸.pdf')).toHaveLength(3);
    fireEvent.click(screen.getAllByRole('button', { name: '移除附件 图纸.pdf' })[1]!);
    expect(screen.queryByText('2 B')).toBeNull();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(sendButton());
    fireEvent.compositionEnd(input);
    expect(requests).toEqual([]);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('查看证据');
    expect(requests).toEqual([{
      action: 'launch', requestId: expect.any(String), definitionId: 'a', version: 1,
      message: '请处理所附的 2 个文件。', attachments: [receipts[0], receipts[2]],
    }, { action: 'advance', ...ref }]);
    click('发起新任务');
    expect(await screen.findByLabelText('本次任务要求')).toHaveValue('');
    expect(sendButton()).toBeDisabled();
    expect(screen.queryByText('图纸.pdf')).toBeNull();
  });

  it('切换版本、收起后迟到的上传只属于原稿，失败只重试该份并保持顺序', async () => {
    const first = drawing('x', '第一份.pdf');
    const last = drawing('yz', '另一份.pdf');
    const receipts = [fileReceipt(first), fileReceipt(last)];
    const delayed = Promise.withResolvers<Response>();
    const uploads: File[] = [];
    mockBoard(empty, (url, init) => {
      if (url.includes('launchable')) {return reply({ data: [published[0], { ...published[0], version: 2 }] });}
      if (url !== attachmentUrl) {return;}
      uploads.push((init?.body as FormData).get('file') as File);
      return uploads.length === 1 ? delayed.promise : reply({ data: receipts[uploads.length === 2 ? 1 : 0] });
    });
    render(<SupervisorTaskBoardWindow />);
    await compose('  比较图纸  '); pickFiles(first, last);
    const select = (version: number): boolean => fireEvent.change(screen.getByLabelText('已发布协作'), { target: { value: `a:${version}` } });
    select(2);
    expect(screen.getByLabelText('本次任务要求')).toHaveValue('');
    expect(sendButton()).toBeDisabled();
    expect(screen.queryByText('第一份.pdf')).toBeNull();
    click('收起任务会话');
    await act(async () => { delayed.resolve(reply({ error: '稍后再试' }, 500)); });
    click('发起任务'); await screen.findByLabelText('本次任务要求');
    expect(screen.queryByText('上传失败')).toBeNull();
    select(1);
    expect(screen.getByLabelText('本次任务要求')).toHaveValue('  比较图纸  ');
    expect(screen.getByText('上传失败')).toBeVisible();
    expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('本次任务要求'), { key: 'Enter' });
    expect(requests).toEqual([]);
    click('重试上传');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(uploads).toEqual([first, last, first]);
    click('发送'); await screen.findByText('查看证据');
    expect(requests[0]).toMatchObject({ message: '比较图纸', version: 1, attachments: receipts });
  });

  it('拒绝整批超量、空文件、超限文件和异常回执，移除失败项后恢复文字发送', async () => {
    const file = drawing('a');
    const large = drawing('b', '过大.pdf');
    Object.defineProperty(large, 'size', { value: 32 * 1024 * 1024 + 1 });
    const api = mockBoard(empty, url => url === attachmentUrl ? reply({ data: { ...fileReceipt(file), path: '/private' } }) : undefined);
    render(<SupervisorTaskBoardWindow />);
    await compose('保留文字');
    pickFiles(...Array<File>(101).fill(file));
    expect(screen.getByText(/最多选择 100/)).toBeVisible();
    expect(sendButton()).toBeDisabled();
    click('放弃本次选择');
    pickFiles(drawing('', '空.pdf'), large, file);
    await waitFor(() => expect(screen.getAllByText('上传失败')).toHaveLength(3));
    expect(api.mock.calls.filter(([url]) => url === attachmentUrl)).toHaveLength(1);
    expect(sendButton()).toBeDisabled();
    for (const name of ['空.pdf', '过大.pdf', '图纸.pdf']) {click(`移除附件 ${name}`);}
    expect(sendButton()).toBeEnabled();
    click('发送'); await screen.findByText('查看证据');
    expect(requests[0]).toEqual({ action: 'launch', requestId: expect.any(String), definitionId: 'a', version: 1, message: '保留文字' });
  });

  it('移除尚未完成的文件后忽略迟到回执，再次选择同名文件只提交新回执', async () => {
    const file = drawing('原稿');
    const replacement = drawing('新稿');
    const receipt = fileReceipt(replacement);
    const delayed = Promise.withResolvers<Response>();
    let uploaded = 0;
    mockBoard(empty, url => {
      if (url !== attachmentUrl) {return;}
      return ++uploaded === 1 ? delayed.promise : reply({ data: receipt });
    });
    render(<SupervisorTaskBoardWindow />);
    await compose(''); pickFiles(file);
    click('移除附件 图纸.pdf');
    expect(sendButton()).toBeDisabled();
    pickFiles(replacement);
    await act(async () => { delayed.resolve(reply({ data: fileReceipt(file) })); });
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(screen.getAllByText('图纸.pdf')).toHaveLength(1);
    click('发送'); await screen.findByText('查看证据');
    expect(requests[0]?.['attachments']).toEqual([receipt]);
  });

  it('重开后先核对再按原号重发，保留原回执且不重复上传', async () => {
    const file = drawing('abc');
    const receipt = fileReceipt(file);
    const api = mockBoard(empty, (url, init) => {
      if (url === attachmentUrl) {return reply({ data: receipt });}
      if (init?.method === 'POST' && requests.length === 1) {throw new Error('lost');}
      if (url.includes('?requestId=')) {return reply({}, 404);}
      return undefined;
    });
    const original = render(<SupervisorTaskBoardWindow />);
    await compose(''); pickFiles(file);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    click('发送'); await screen.findByText('核对发送结果');
    original.unmount();
    render(<SupervisorTaskBoardWindow />); click('发起任务');
    fireEvent.click(await screen.findByText('核对发送结果'));
    await screen.findByText('重新发送');
    expect(screen.getByText('图纸.pdf')).toBeVisible();
    expect(screen.getByLabelText('本次任务要求')).toHaveValue('');
    expect(requests).toHaveLength(1);
    expect(api).toHaveBeenCalledWith(`/api/agent-collaborations/runs?requestId=${requests[0]?.['requestId']}`, { cache: 'no-store' });
    click('重新发送'); await screen.findByText('查看证据');
    expect(requests[0]).toMatchObject({ attachments: [receipt], message: '请处理所附的 1 个文件。' });
    expect(requests[1]).toEqual(requests[0]);
    expect(api.mock.calls.filter(([url]) => url === attachmentUrl)).toHaveLength(1);
  });
});
