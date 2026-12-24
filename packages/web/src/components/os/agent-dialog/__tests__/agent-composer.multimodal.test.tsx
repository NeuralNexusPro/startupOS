import { assistantWindowFailure } from '@originos/core/lib/integrations/electron';
import { getElectronBridge } from '@originos/core/lib/integrations/electron/env';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { assistantHost, historyItem, receipt as turnReceipt } from './assistant-window-host';

import type { UseClientPiAgentState } from '@originos/core/lib/integrations/pi-agent/hooks';

const mocks = vi.hoisted(() => ({
  send: vi.fn<Parameters<UseClientPiAgentState['sendMessageStream']>, Promise<void>>(),
  messages: [] as NonNullable<UseClientPiAgentState['messages']>,
  sessionId: null as string | null,
  restore: vi.fn(), initialize: vi.fn(), subscribe: vi.fn(() => () => {}), setStatus: vi.fn(), upload: vi.fn(),
}));
vi.mock('@originos/core/lib/integrations/pi-agent/hooks', async (original) => ({
  ...await original<typeof import('@originos/core/lib/integrations/pi-agent/hooks')>(),
  usePiAgent: () => ({
    initialize: mocks.initialize, sendMessageStream: mocks.send, isInitialized: true, isRunning: false, isThinking: false, isRestoring: false,
    workingDirectory: '/actual/agent', modelCapability: { provider: 'openai-compatible', model: 'vision', supportsVision: true },
    uiState: {}, messages: mocks.messages, sessionId: mocks.sessionId, abort: vi.fn(), subscribe: mocks.subscribe, restoreSession: mocks.restore,
  }),
}));
vi.mock('@/store/agentRegistry', () => ({ useAgentRegistryStore: (selector: (state: object) => unknown) => selector({ agents: {}, setAgentStatus: mocks.setStatus }) }));
vi.mock('@/store/settingsStore', () => {
  const settings = { getEffectiveConfig: () => ({}), loadFromServer: async () => true };
  return {
    useSessionVision: () => true,
    useSettingsStore: (selector: (state: typeof settings) => unknown) => selector(settings),
  };
});
vi.mock('@originos/core/lib/integrations/pi-agent/client', () => ({ normalizeRuntimeLLMConfig: () => ({}) }));
vi.mock('@originos/core/lib/integrations/electron/services/misc', () => ({ launchEntry: async () => ({ success: true, data: { baseDir: '/actual/agent' } }) }));
vi.mock('@originos/core/lib/integrations/electron/services/agent-session', () => ({
  getAgentContent: vi.fn().mockResolvedValue({ success: true, data: { content: '## 欢迎语\n\n准备好了' } }),
  bindAgentWindowSession: vi.fn().mockResolvedValue({ success: true }),
  deleteAgentSession: vi.fn(),
  listAgentSessions: async () => ({ success: true, data: { sessions: [
    { sessionId: 's', messageCount: 0 }, { sessionId: 'past', messageCount: 2, summary: '历史对话' },
  ] } }),
}));
vi.mock('@originos/core/lib/integrations/electron/services/workspace', async (importOriginal) => ({
  ...await importOriginal<typeof import('@originos/core/lib/integrations/electron/services/workspace')>(),
  uploadWorkspaceFiles: mocks.upload,
}));
vi.mock('../StatusIndicator', () => ({ default: () => null }));
vi.mock('@/components/os/workspace', () => ({ WorkspaceWindow: () => null }));
vi.mock('@/components/os/EntryExportButton', () => ({ EntryExportButton: () => null }));
vi.mock('@/services/AppWindowManager', () => ({ AppWindowManager: {} }));
vi.mock('../use-agent-task-runtime', () => ({ supportsAgentTaskRuntime: () => false, useAgentTaskRuntime: () => ({ blocksChat: false, hasActiveTask: false }) }));
const { default: AgentDialogContent } = await import('../AgentDialogContent');

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:preview', revokeObjectURL: vi.fn() }));
  mocks.messages = [];
  mocks.sessionId = null;
  mocks.send.mockImplementation(async (content, images, display) => {
    mocks.messages.push({ role: 'user', content, images, display });
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function openAssistant(): Promise<void> {
  render(<AgentDialogContent agentId="agent" agentType="agent" />);
  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
}

async function openRoleDialog(): Promise<void> {
  render(<AgentDialogContent agentId="agent" agentType="role-agent" />);
  await waitFor(() => expect(mocks.initialize).toHaveBeenCalled());
}

function localFile(name: string, type: string): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new Uint8Array([1]).buffer });
  return file;
}

async function selectFiles(files: File[]): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: '上传文件' }));
  fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, { target: { files } });
  await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled());
}

it('uses the actual agent working directory, submits pure images and retains attachments on failure', async () => {
  const host = assistantHost([historyItem('s')]);
  host.hooks.set('send', request => {
    if (request.op !== 'send') {
      return;
    }
    return host.requests('send').length === 1 ? assistantWindowFailure('VISION_NOT_SUPPORTED')
      : host.result(request, turnReceipt(request, 'accepted', false));
  });
  await openAssistant();
  const file = localFile('a.png', 'image/png');
  mocks.upload.mockResolvedValueOnce({ success: true, data: { files: [{ name: 'a.png', path: '/actual/agent/a.png', size: 1 }] } });
  fireEvent.paste(screen.getByRole('textbox'), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] } });
  await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByText('当前模型不支持图片识别')).toBeInTheDocument();
  expect(screen.getByText('a.png')).toBeInTheDocument();
  expect(mocks.upload).toHaveBeenCalledWith(expect.objectContaining({ basePath: '/actual/agent' }));
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByRole('img', { name: 'a.png' })).toHaveAttribute('src', 'blob:preview');
  expect(screen.queryByText(/\[图片:/)).toBeNull();
  expect(screen.queryByRole('button', { name: '移除附件 a.png' })).toBeNull();
  const reference = { path: 'a.png', name: 'a.png', mimeType: 'image/png' };
  const request = host.requests('send').at(-1)!;
  expect(request).toMatchObject({ sessionId: 's', content: '', images: [reference] });
  expect(request.chatFiles).toStrictEqual([{ ...reference, size: 1 }]);
  expect(request).not.toHaveProperty('display');
});

it('sends a document alone and opens its renamed receipt in Electron, reporting open failures', async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error('open failed'));
  const host = assistantHost([historyItem('s')]);
  vi.stubGlobal('electron', { ...getElectronBridge(), ipcRenderer: { invoke } });
  await openAssistant();
  const file = localFile('设计图纸.pdf', 'application/pdf');
  const receipt = { name: '设计图纸 (1).pdf', path: '设计图纸 (1).pdf', size: 1 };
  mocks.upload.mockResolvedValueOnce({ success: true, data: { files: [receipt] } });
  await selectFiles([file]);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
  const card = await screen.findByRole('button', { name: '打开 设计图纸 (1).pdf' });
  const [request] = host.requests('send');
  expect(request).toMatchObject({ content: '[附件: 设计图纸 (1).pdf (设计图纸 (1).pdf)]\n', images: [] });
  expect(request?.chatFiles).toStrictEqual([{ ...receipt, mimeType: file.type }]);
  expect(screen.queryByText(/\[附件:/)).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(card);
  expect(invoke).toHaveBeenCalledWith('fs:open', '/actual/agent/设计图纸 (1).pdf');
  expect(await screen.findByText('无法打开文件，请重试。')).toBeInTheDocument();
});

it('keeps the raw caption and Web previews for mixed uploads even when the caption resembles a system trigger', async () => {
  await openRoleDialog();
  const image = localFile('a.png', 'image/png');
  const doc = localFile('说明.pdf', 'application/pdf');
  const files = [image, doc].map(source => ({ name: source.name, path: source.name, size: source.size, mimeType: source.type }));
  mocks.upload.mockResolvedValueOnce({ success: true, data: { files } });
  await selectFiles([image, doc]);
  const text = '你好！请根据你的人设核对\n  图纸  ';
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByRole('link', { name: '打开 说明.pdf' })).toHaveAttribute('href', 'blob:preview');
  expect(screen.getByRole('link', { name: '打开 a.png' })).toContainElement(screen.getByRole('img'));
  expect(screen.getByText(/人设核对/).textContent).toBe(text);
  expect(screen.queryByText(/\[(图片|附件):/)).toBeNull();
  expect(mocks.send).toHaveBeenCalledWith(
    `[附件: 说明.pdf (说明.pdf)]\n${text}`,
    [{ path: image.name, name: image.name, mimeType: image.type }],
    { text, files: [{ ...files[0], source: image }, { ...files[1], source: doc }] },
  );
});

it('leaves plain text, restored references and assistant messages untouched', async () => {
  const source = localFile('a.png', 'image/png');
  const image = { path: 'a.png', name: 'a.png', mimeType: 'image/png' as const };
  mocks.messages.push(
    { role: 'user', content: '历史消息', images: [image] },
    { role: 'assistant', content: '原回复', display: { text: '忽略', files: [{ ...image, source, size: 1 }] } },
    { role: 'user', content: '你好！请根据你的人设做自我介绍。' },
  );
  await openRoleDialog();
  const text = '[附件: 手写.pdf (手写.pdf)]';
  fireEvent.change(screen.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue(''));
  expect(mocks.send).toHaveBeenCalledWith(text, []);
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.getByText(/历史消息/).textContent).toBe('历史消息\n[图片: a.png]');
  expect(screen.getByText('原回复')).toBeInTheDocument();
  expect(screen.queryByText(/请根据你的人设/)).toBeNull();
  expect(screen.queryByRole('list', { name: '已发送附件' })).toBeNull();
});

const picture = { name: '图.png', path: '图.png', mimeType: 'image/png' as const };
const documentFile = { name: '报告 (1).pdf', path: '报告 (1).pdf' };
const imageResponse = (): Response => new Response('png', {
  headers: { 'content-type': picture.mimeType, 'content-length': '3' },
});

it('keeps a sent image in its running session when another session has a stopped file card', async () => {
  vi.stubGlobal('innerWidth', 1300);
  const host = assistantHost([historyItem('s', 0, '新对话'), historyItem('past', 1, '历史对话')]);
  const invoke = vi.fn().mockResolvedValue({ success: true, data: { size: 32 } });
  vi.stubGlobal('electron', { ...getElectronBridge(), ipcRenderer: { invoke } });
  host.snapshots.set('past', { messages: [{
    id: 'u1', role: 'user', content: '[附件: 报告 (1).pdf (报告 (1).pdf)]', stopped: true,
    historyDisplay: { text: '', files: [documentFile] },
  }] });
  await openAssistant();
  const file = localFile(picture.name, picture.mimeType);
  mocks.upload.mockResolvedValueOnce({ success: true, data: { files: [{ ...picture, size: 1 }] } });
  await selectFiles([file]);
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(await screen.findByRole('img', { name: picture.name })).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '历史对话' }));
  expect(await screen.findByRole('button', { name: '打开 报告 (1).pdf' })).toBeVisible();
  expect(invoke).toHaveBeenCalledWith('workspace:session-attachment:stat', {
    sessionId: 'past', projectId: 'agent', entryId: 'agent', entryType: 'agent', messageId: 'u1', index: 0,
  });
  expect(screen.getByText('（已停止）')).toBeVisible();
  expect(screen.queryByRole('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^新对话/ }));
  expect(await screen.findByRole('img', { name: picture.name })).toBeVisible();
  expect(screen.queryByText('（已停止）')).toBeNull();
  expect(host.requests('send')).toHaveLength(1);
  expect(host.requests('stop')).toHaveLength(0);
});

it('restores mixed and captionless user attachments using the selected session and actual message IDs', async () => {
  vi.stubGlobal('innerWidth', 1300);
  const fetchAttachment = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'HEAD'
    ? new Response(null, { headers: { 'content-length': '2048' } }) : imageResponse());
  vi.stubGlobal('fetch', fetchAttachment);
  const text = '你好！请根据你的人设核对\n  报告  ';
  mocks.restore.mockImplementationOnce(async ({ sessionId }: { sessionId: string }) => {
    mocks.sessionId = sessionId;
    mocks.messages = [
      { id: 'mixed', role: 'user', content: `[附件: 报告 (1).pdf (报告 (1).pdf)]\n${text}`, images: [picture],
        historyDisplay: { text, files: [picture, documentFile] } },
      { id: 'only', role: 'user', content: '[附件: 报告 (1).pdf (报告 (1).pdf)]',
        historyDisplay: { text: '', files: [documentFile] } },
    ];
    return { sessionId, messages: mocks.messages };
  });
  await openRoleDialog();
  fireEvent.click(screen.getByRole('button', { name: '历史对话' }));
  const url = (id: string, index: number): string =>
    `/api/agent/sessions/past/attachments?projectId=agent&entryType=role-agent&entryId=agent&messageId=${id}&index=${index}`;
  const image = await screen.findByRole('img', { name: picture.name });
  expect(image).toHaveAttribute('src', 'blob:preview');
  await waitFor(() => expect(screen.getAllByRole('link')).toHaveLength(3));
  expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual([
    'blob:preview', url('mixed', 1), url('only', 0),
  ]);
  expect(screen.getByText(/人设核对/).textContent).toBe(text);
  expect(screen.queryByText(/\[(附件|图片):/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '收起会话列表' }));
  expect(fetchAttachment.mock.calls).toEqual([
    [url('mixed', 0)], [url('mixed', 1), { method: 'HEAD' }], [url('only', 0), { method: 'HEAD' }],
  ]);
});

it('rereads a Web image after switching away and shows an unavailable card if it was deleted', async () => {
  vi.stubGlobal('innerWidth', 400);
  const read = vi.fn().mockResolvedValueOnce(imageResponse()).mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', read);
  const restore = async ({ sessionId }: { sessionId: string }): Promise<unknown> => {
    mocks.sessionId = sessionId;
    mocks.messages = sessionId === 'past'
      ? [{ id: 'img', role: 'user', content: '', historyDisplay: { text: '', files: [picture] } }]
      : [{ id: 'other', role: 'user', content: '另一个会话' }];
    return { sessionId, messages: mocks.messages };
  };
  mocks.restore.mockImplementationOnce(restore).mockImplementationOnce(restore).mockImplementationOnce(restore);
  const select = (name: string): void => {
    fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
    fireEvent.click(screen.getByRole('button', { name }));
  };
  await openRoleDialog();
  select('历史对话');
  expect(await screen.findByRole('img', { name: picture.name })).toHaveAttribute('src', 'blob:preview');
  select('新会话 s');
  await screen.findByText('另一个会话');
  expect(screen.queryByRole('img')).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  select('历史对话');
  expect(await screen.findByText('文件不可用')).toBeVisible();
  expect(screen.getByText(picture.name)).toBeVisible();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.queryByRole('link', { name: '打开 图.png' })).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]).toEqual(read.mock.calls[0]);
});

it('never reads history for stale sessions, missing IDs, assistant messages or live uploads', async () => {
  const head = vi.fn();
  vi.stubGlobal('fetch', head);
  mocks.sessionId = 'other';
  const historyDisplay = { text: '历史正文', files: [documentFile] };
  const source = localFile(picture.name, picture.mimeType);
  mocks.messages = [
    { id: 'old', role: 'user', content: '原始内容', historyDisplay },
    { role: 'user', content: '没有 ID', historyDisplay },
    { id: 'assistant', role: 'assistant', content: '回复', historyDisplay },
    { id: 'live', role: 'user', content: '', historyDisplay,
      display: { text: '实时正文', files: [{ ...picture, source, size: source.size }] } },
  ];
  const dialog = render(<AgentDialogContent agentId="agent" agentType="role-agent" />);
  await waitFor(() => expect(mocks.initialize).toHaveBeenCalled());
  expect(screen.getByText('原始内容')).toBeVisible();
  expect(head).not.toHaveBeenCalled();
  mocks.messages.shift();
  mocks.sessionId = 's';
  dialog.rerender(<AgentDialogContent agentId="agent" agentType="role-agent" />);
  expect(screen.getByText('实时正文')).toBeVisible();
  expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:preview');
  expect(screen.queryByText('历史正文')).toBeNull();
  expect(head).not.toHaveBeenCalled();
});

it('checks role-agent history again before opening in Electron and cancels stale opens', async () => {
  const stat = 'workspace:session-attachment:stat';
  const read = 'workspace:session-attachment:image';
  const valid = { success: true, data: { size: 32 } };
  const invoke = vi.fn(async (channel: string, _payload: unknown): Promise<unknown> =>
    channel === read ? { success: true, data: { bytes: new Uint8Array([1]), mimeType: picture.mimeType } } : valid);
  vi.stubGlobal('electron', { isElectron: true, ipcRenderer: { invoke } });
  mocks.sessionId = 's';
  mocks.messages = [{
    id: 'u1', role: 'user', content: '', historyDisplay: { text: '', files: [documentFile, picture] },
  }];
  const dialog = render(<AgentDialogContent agentId="agent" agentType="role-agent" />);
  const card = await screen.findByRole('button', { name: '打开 报告 (1).pdf' });
  const image = await screen.findByRole('img', { name: picture.name });
  const scope = { sessionId: 's', projectId: 'agent', entryId: 'agent', entryType: 'role-agent', messageId: 'u1' };
  expect(invoke).toHaveBeenCalledWith(read, { ...scope, index: 1 });
  expect(invoke).toHaveBeenCalledWith(stat, { ...scope, index: 0 });
  fireEvent.click(card);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('fs:open', '/actual/agent/报告 (1).pdf'));
  expect(invoke.mock.calls.slice(-2)).toEqual([
    [stat, { ...scope, index: 0 }], ['fs:open', '/actual/agent/报告 (1).pdf'],
  ]);
  invoke.mockResolvedValueOnce({ success: false });
  fireEvent.click(image);
  expect(await screen.findByText('文件不可用')).toBeVisible();
  expect(invoke).toHaveBeenLastCalledWith(stat, { ...scope, index: 1 });
  const pending = Promise.withResolvers<unknown>();
  invoke.mockReturnValueOnce(pending.promise);
  fireEvent.click(card);
  mocks.sessionId = 'other';
  dialog.rerender(<AgentDialogContent agentId="agent" agentType="role-agent" />);
  await act(async () => pending.resolve(valid));
  expect(screen.queryByRole('list', { name: '已发送附件' })).toBeNull();
  expect(invoke.mock.calls.filter(([channel]) => channel === 'fs:open')).toHaveLength(1);
});
