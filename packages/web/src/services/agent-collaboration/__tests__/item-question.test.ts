import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { boardApi } from '../board';

const locator = {
  definitionId: 'notes', runId: 'run', workItemId: 'run:writer', itemId: `item-${'a'.repeat(64)}`, attemptId: 'try-1',
};
const questionId = 'call-1';
const available = {
  ...locator, status: 'available', type: 'ask_user_question', questionId, question: '如何处理？',
  options: [{ label: '保留', description: '' }], multiSelect: false,
};
const answer = { ...locator, questionId, answer: '保留' };
const accepted = { ...locator, questionId, status: 'accepted' };
const runs = '/api/agent-collaborations/runs';
const web = vi.fn<[string, RequestInit], Promise<Response>>();
const dispatch = vi.fn();
const invoke = vi.fn();
const uncertain = { status: 'uncertain' };

beforeEach(() => { vi.stubGlobal('fetch', web); });
afterEach(() => {
  expect(invoke).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('ACB.8 C8 逐项原生问答协议', () => {
  it('Web 以尝试查询，单独提交问题号和纯文本，不发送会话或历史字段', async () => {
    web.mockResolvedValueOnce(Response.json({ data: available })).mockResolvedValueOnce(Response.json({ data: accepted }));
    expect(await boardApi.itemQuestion(locator)).toEqual(available);
    expect(await boardApi.answerItemQuestion(answer)).toEqual(accepted);
    const get = web.mock.calls[0]!;
    expect(get[0]).toBe(`${runs}?${new URLSearchParams({ view: 'itemQuestion', ...locator })}`);
    expect(get[1]).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'error' });
    const post = web.mock.calls[1]!;
    expect(post[0]).toBe(runs);
    expect(post[1]).toMatchObject({ method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error' });
    expect(JSON.parse(String(post[1].body))).toEqual({ action: 'answerItemQuestion', ...answer });
  });

  it('桌面只走专用桥，拒绝、断连、桥缺失都不改走 Web 或普通 IPC', async () => {
    vi.stubGlobal('electron', { collaboration: { dispatchStandaloneBatch: dispatch }, ipcRenderer: { invoke } });
    dispatch.mockResolvedValueOnce(available).mockResolvedValueOnce(accepted)
      .mockResolvedValueOnce({ status: 'rejected', code: 403 }).mockRejectedValueOnce(new Error('PRIVATE'));
    expect(await boardApi.itemQuestion(locator)).toEqual(available);
    expect(await boardApi.answerItemQuestion(answer)).toEqual(accepted);
    expect(await boardApi.itemQuestion(locator)).toEqual({ status: 'rejected', code: 403 });
    expect(await boardApi.answerItemQuestion(answer)).toEqual(uncertain);
    expect(dispatch.mock.calls.slice(0, 2)).toEqual([
      [{ action: 'itemQuestion', ...locator }], [{ action: 'answerItemQuestion', ...answer }],
    ]);
    vi.stubGlobal('electron', { ipcRenderer: { invoke } });
    expect(await boardApi.answerItemQuestion(answer)).toEqual({ status: 'rejected', code: 503 });
    expect(web).not.toHaveBeenCalled();
  });

  it('错项、错尝试、错问题号、额外字段与非原生问题不能成为有效回执', async () => {
    for (const patch of [
      { definitionId: 'other' }, { runId: 'other' }, { workItemId: 'run:other' }, { itemId: `item-${'b'.repeat(64)}` },
      { attemptId: 'old' }, { sessionId: 'PRIVATE' },
    ]) {
      web.mockResolvedValueOnce(Response.json({ data: { ...available, ...patch } }))
        .mockResolvedValueOnce(Response.json({ data: { ...accepted, ...patch } }));
      expect(await boardApi.itemQuestion(locator)).toEqual(uncertain);
      expect(await boardApi.answerItemQuestion(answer)).toEqual(uncertain);
    }
    for (const patch of [{ type: 'progress' }, { multiSelect: 'yes' }, { options: [{}] }, { question: ' ' }]) {
      web.mockResolvedValueOnce(Response.json({ data: { ...available, ...patch } }));
      expect(await boardApi.itemQuestion(locator)).toEqual(uncertain);
    }
    web.mockResolvedValueOnce(Response.json({ data: { ...accepted, questionId: 'next' } }));
    expect(await boardApi.answerItemQuestion(answer)).toEqual(uncertain);
  });

  it('拒绝无效定位与越界应答，空选项仍能自定义回答', async () => {
    const invalid = { status: 'rejected', code: 400 };
    const extra = { ...locator, sessionId: 'not-a-locator' };
    expect(await boardApi.itemQuestion(extra)).toEqual(invalid);
    expect(await boardApi.itemQuestion({ ...locator, workItemId: 'other:writer' })).toEqual(invalid);
    for (const text of [' ', 'a'.repeat(4001), 'a\u0000b']) {
      expect(await boardApi.answerItemQuestion({ ...answer, answer: text })).toEqual(invalid);
    }
    expect(web).not.toHaveBeenCalled();
    web.mockResolvedValueOnce(Response.json({ data: { ...available, options: [] } }))
      .mockResolvedValueOnce(Response.json({ data: { status: 'unavailable' } }));
    expect(await boardApi.itemQuestion(locator)).toEqual({ ...available, options: [] });
    expect(await boardApi.answerItemQuestion({ ...answer, answer: 'a'.repeat(4000) })).toEqual({ status: 'unavailable' });
  });

  it('桌面超时只返回未确认，不重投', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('electron', { collaboration: { dispatchStandaloneBatch: dispatch } });
    dispatch.mockReturnValueOnce(new Promise(() => {}));
    const sending = boardApi.answerItemQuestion(answer);
    await vi.advanceTimersByTimeAsync(30001);
    expect(await sending).toEqual(uncertain);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(web).not.toHaveBeenCalled();
  });

  it('切换时终止桌面读等待，迟到问题不能重新开放应答', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('electron', { collaboration: { dispatchStandaloneBatch: dispatch } });
    const gate = Promise.withResolvers<unknown>();
    dispatch.mockReturnValueOnce(gate.promise);
    const controller = new AbortController();
    const reading = boardApi.itemQuestion(locator, controller.signal);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    gate.resolve(available);
    expect(await reading).toEqual(uncertain);
    expect(await boardApi.itemQuestion(locator, controller.signal)).toEqual(uncertain);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(web).not.toHaveBeenCalled();
  });
});
