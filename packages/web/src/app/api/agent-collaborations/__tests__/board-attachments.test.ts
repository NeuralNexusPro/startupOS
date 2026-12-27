// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { BoardRequestConflictError } from '@originos/core/lib/features/agent-collaboration';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST as upload } from '../attachments/route';
import { POST as launch } from '../runs/route';

const { stage, dispatch, lookup } = vi.hoisted(() => ({ stage: vi.fn(), dispatch: vi.fn(), lookup: vi.fn() }));
vi.mock('@/services/agent-collaboration/board-host', () => ({ launchBoardRun: dispatch, lookupBoardRun: lookup }));
vi.mock('@originos/core/lib/features/agent-collaboration', async original => {
  const core = await original<typeof import('@originos/core/lib/features/agent-collaboration')>();
  const { z } = await import('zod');
  // This boundary test checks what the route passes to Core, not storage or receipt authorization.
  return {
    ...core, stageBoardAttachment: stage,
    boardAttachmentsSchema: z.array(z.object({
      id: z.string().uuid(), name: z.string(), size: z.number(), sha256: z.string(),
    }).strict()).min(1).max(100),
    normalizeBoardRequest: (request: object): object => request,
  };
});

const origin = 'http://localhost:3100';
const base = `${origin}/api/agent-collaborations`;
const target = { definitionId: 'drawing', version: 1 };
const receipt = { id: randomUUID(), name: '同名图纸.pdf', size: 3, sha256: 'f'.repeat(64) };
const request = { ...target, message: '处理附件', requestId: randomUUID(), attachments: [receipt, { ...receipt, id: randomUUID() }] };
const body = { action: 'launch', ...request };

function form(name = receipt.name): FormData {
  const data = new FormData();
  data.set('definitionId', target.definitionId);
  data.set('version', '1');
  data.set('file', new File([new Uint8Array([0, 222, 255])], name));
  return data;
}

function postFile(data: BodyInit, headers: HeadersInit = { origin }, query = ''): Request {
  return new Request(`${base}/attachments${query}`, { method: 'POST', headers, body: data });
}
function postRun(data: object, headers: HeadersInit = { origin }, query = ''): Request {
  return new Request(`${base}/runs${query}`, { method: 'POST', headers, body: JSON.stringify(data) });
}

beforeEach(() => {
  stage.mockReset().mockResolvedValue({ ...receipt, path: '/private' });
  dispatch.mockReset().mockResolvedValue({ ledger: {
    scope: { definitionId: target.definitionId, kind: 'agent-collaboration' }, definitionVersion: 1, runId: 'run', workItems: [],
  }, replayed: false });
});

describe('ACB5-T2 看板附件 HTTP 边界', () => {
  it('上传只转交原始字节和目标版本，响应不含路径，发起只透传有序回执', async () => {
    const response = await upload(postFile(form()));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ data: receipt });
    expect(stage.mock.calls).toEqual([[{ ...target, name: receipt.name, bytes: new Uint8Array([0, 222, 255]) }]]);
    expect((await launch(postRun(body))).status).toBe(201);
    expect(dispatch.mock.calls).toEqual([[request, 'default']]);
  });

  it('上传先鉴权，含附件的发起同样只接受本机同源请求', async () => {
    for (const headers of [
      {}, { 'sec-fetch-site': 'same-origin' }, { origin: 'https://elsewhere.test' },
      { origin, 'x-forwarded-for': '192.0.2.10' }, { origin, 'sec-fetch-site': 'cross-site' },
      { origin, 'x-user-id': 'other' }, { origin, host: 'example.test' },
    ] as HeadersInit[]) {
      const file = postFile(form(), headers);
      expect((await upload(file)).status).toBe(403);
      expect(file.bodyUsed).toBe(false);
      expect((await launch(postRun(body, headers))).status).toBe(403);
    }
    expect(stage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('拒绝重复字段、额外字段、路径、空文件、错误版本及非 multipart', async () => {
    for (const name of ['../a.txt', '/private/a', 'C:\\tmp\\a', '..']) {
      expect((await upload(postFile(form(name)))).status).toBe(400);
    }
    for (const field of ['definitionId', 'version', 'file']) {
      const missing = form(); missing.delete(field);
      const duplicate = form(); duplicate.append(field, duplicate.get(field)!);
      expect((await upload(postFile(missing))).status).toBe(400);
      expect((await upload(postFile(duplicate))).status).toBe(400);
    }
    for (const [key, value] of [
      ['path', '/private'], ['definitionId', '../wrong'], ['version', '1e0'], ['version', '0'],
      ['version', '9007199254740992'], ['file', '/private/a'], ['file', new File([], 'empty')],
    ] as const) {
      const data = form(); data.set(key, value);
      expect((await upload(postFile(data))).status).toBe(400);
    }
    expect((await upload(postFile(form(), { origin }, '?path=bad'))).status).toBe(400);
    expect((await upload(postFile(JSON.stringify(body)))).status).toBe(400);
    expect((await upload(postFile('bad', { origin, 'content-type': 'multipart/form-data; boundary=x' }))).status).toBe(400);
    expect(stage).not.toHaveBeenCalled();
  });

  it('限制声明长度、实际请求流和单份文件大小，不依赖 Content-Length', async () => {
    const limit = 32 * 1024 * 1024;
    const oversized = postFile(form(), { origin, 'content-length': String(limit + 65536) });
    expect((await upload(oversized)).status).toBe(413);
    expect(oversized.bodyUsed).toBe(false);
    const data = form(); data.set('file', new File([new Uint8Array(limit + 1)], 'large'));
    expect((await upload(postFile(data))).status).toBe(413);
    data.set('extra', 'x'.repeat(65536));
    expect((await upload(postFile(data, { origin, 'content-length': '1' }))).status).toBe(413);
    expect((await launch(postRun({ ...body, message: 'x'.repeat(1024 * 1024) }))).status).toBe(413);
    expect(stage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('错误响应隐藏磁盘路径，区分无效文件、冲突和服务器故障', async () => {
    for (const [error, status] of [
      [new TypeError('/private'), 400], [new BoardRequestConflictError(), 409], [new Error('/private'), 500],
    ] as const) {
      stage.mockRejectedValueOnce(error);
      const response = await upload(postFile(form()));
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain('/private');
    }
  });

  it('附件核验失败只在查明没有受理后允许编辑，已预留请求继续核对', async () => {
    dispatch.mockRejectedValue(new TypeError('/private'));
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce('pending').mockRejectedValueOnce(new Error('offline'));
    for (const status of [400, 500, 500]) {
      const response = await launch(postRun(body));
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain('/private');
    }
    expect(lookup).toHaveBeenCalledWith(request.requestId);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('拒绝发起参数夹带路径、空附件和无效回执，不降级为文字发起', async () => {
    expect((await launch(postRun(body, { origin }, '?path=bad'))).status).toBe(400);
    for (const attachments of [[], [receipt, { ...receipt, path: '/private' }], [null], Array(101).fill(receipt)]) {
      expect((await launch(postRun({ ...body, attachments }))).status).toBe(400);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
});
