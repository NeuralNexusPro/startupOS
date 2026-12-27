// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import * as facade from '@originos/core/modules/collaboration-runtime/facade';
import {
  StandaloneBoardHost, type StandaloneDeliverable, type StandaloneDeliverablesQuery, type StandaloneDeliverablesResult,
} from '@originos/core/modules/collaboration-runtime/facade';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { boardStore, registerWebBoardHost, type WebBoardHostOptions } from '@/services/agent-collaboration/board-host';

import { POST } from '../route';
import { boardOptions, submitRow, submitSummary } from './row-fixture';

const origin = 'http://localhost:3125';
const url = `${origin}/api/collaboration/task-board/deliverables`;
const report = '<!doctype html><html><script>alert(1)</script><body>本次报告</body></html>';
const userId = 'default';
const reviewer = '验收人';
let root: string;
let host: ReturnType<typeof registerWebBoardHost> | undefined;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'web-deliverables-')));
  vi.stubEnv('DATA_ROOT', root);
});

afterEach(async () => {
  host?.close();
  await host?.drain();
  host = undefined;
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function post(command: unknown, headers: Record<string, string> = {}, endpoint = url): Promise<Response> {
  return POST(new Request(endpoint, {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(command),
  }));
}

function list(query: StandaloneDeliverablesQuery): { action: 'list'; query: StandaloneDeliverablesQuery } {
  return { action: 'list', query };
}

function file(query: StandaloneDeliverablesQuery, ref: string, purpose = 'preview'): {
  action: 'file'; query: StandaloneDeliverablesQuery & { ref: string; purpose: string };
} {
  return { action: 'file', query: { ...query, ref, purpose } };
}

function privateResponse(response: Response): void {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
}

async function rejected(reply: Promise<Response>, status = 404): Promise<void> {
  const response = await reply;
  privateResponse(response);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ status: 'unavailable' });
}

async function rejectAllReads(query: StandaloneDeliverablesQuery, ref: string): Promise<void> {
  const responses = await Promise.all([post(list(query)), post(file(query, ref)), post(file(query, ref, 'download'))]);
  expect(responses.map(response => response.status)).toEqual([404, 404, 404]);
  for (const response of responses) {
    privateResponse(response);
    expect(await response.json()).toEqual({ status: 'unavailable' });
  }
}

// Inject a change only after the real Core reader has validated and returned the file.
function afterFileRead(change: () => void | Promise<void>): ReturnType<typeof vi.fn> {
  const read = facade.readStandaloneDeliverableFile;
  const verified = vi.fn(change);
  vi.spyOn(facade, 'readStandaloneDeliverableFile').mockImplementationOnce(async (...args: Parameters<typeof read>) => {
    const result = await read(...args);
    if (result.status === 'available') { await verified(); }
    return result;
  });
  return verified;
}

async function select(query: StandaloneDeliverablesQuery): Promise<StandaloneDeliverable> {
  const response = await post(list(query));
  privateResponse(response);
  expect(response.status).toBe(200);
  const view: StandaloneDeliverablesResult = await response.json();
  if (view.status !== 'available') { throw new Error('缺少交付物'); }
  expect(JSON.stringify(view)).not.toMatch(/<script|PRIVATE|acb-[a-f0-9]{32}|sessionId|inputRef|userId|artifactPath|approverName/);
  expect(view.files).toHaveLength(1);
  return view.files[0]!;
}

async function ordinary(review = false, body = report): Promise<{
  query: StandaloneDeliverablesQuery; target: string; ledger: string; binding: string;
}> {
  const definitionId = `report-${randomUUID()}`;
  const agentId = 'writer';
  const artifactPath = 'output/report.html';
  await saveAgentCollaboration({
    id: definitionId, name: '报告', status: 'draft', goal: '报告', finalDeliverable: '交付',
    deliveries: ['report', 'finish'].map((id, i) => ({
      id, title: id, artifactName: id, agentId, externalInputs: ['输入'], dependsOn: i ? ['report'] : [],
      notificationConnectorIds: [], requiresHitl: review, approverName: reviewer,
      artifactPath: i ? 'finish.html' : artifactPath, artifactDisplay: 'html' as const,
      criteria: [{ id: 'file', check: 'artifact_exists' as const, description: '文件' }],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set([agentId]));
  const { runId } = await prepareAgentCollaborationRun(definitionId, 1, root, [{ id: agentId, agentType: 'assistant' }]);
  const store = boardStore(root);
  const initial = await store.createStandaloneRunLedger(definitionId, runId);
  const query = { definitionId, runId, workItemId: initial.workItems[0]!.id };
  const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const target = path.join(directory, 'artifacts', artifactPath);
  await store.claimStandaloneWorkItem({
    ...query, operationId: 'claim', payloadHash: 'claim', expectedRunRevision: 0, expectedWorkItemRevision: 0,
  });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body);
  await store.submitStandaloneDelivery({
    ...query, operationId: 'submit', claimOperationId: 'claim', payloadHash: 'submit', evidenceText: 'PRIVATE_SUMMARY',
    expectedRunRevision: 1, expectedWorkItemRevision: 1,
  });
  return { query, target, ledger: path.join(directory, 'ledger.json'), binding: path.join(directory, 'binding.json') };
}

function install(authorizeDeliverable?: WebBoardHostOptions['authorizeDeliverable']): WebBoardHostOptions {
  const options = boardOptions(root);
  host = registerWebBoardHost({ ...options, authorizeDeliverable });
  return options;
}

describe('ACB.10-C9/C10/C11 Web 交付物只读接口', () => {
  it('只允许本机同源 JSON，拒绝冒充身份、转发来源、任意路径和附加授权', async () => {
    const { query } = await ordinary();
    const forbidden: Record<string, string>[] = [
      { origin: 'null' }, { origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' },
      { 'x-forwarded-for': '192.0.2.1' }, { 'x-user-id': userId }, { authorization: 'owner' },
    ];
    for (const headers of forbidden) { await rejected(post(list(query), headers), 403); }
    await rejected(post(list(query), { origin: 'https://example.org' }, 'https://example.org'), 403);
    await rejected(POST(new Request(url, { method: 'POST', body: '{}' })), 403);
    await rejected(post(list(query), { 'Content-Type': 'text/plain' }), 400);
    await rejected(post(list(query), {}, `${url}?path=report.html`), 400);
    await rejected(POST(new Request(url, { method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: '{' })), 400);
    const { ref } = await select(query);
    for (const extra of [{ userId }, { approverName: reviewer }, { sessionId: 'guess' }, { observerWorkItemId: 'report' },
      { url: 'file:///private' }, { path: '../ledger.json' }, { attemptId: 'old' }, { standaloneItemAccess: {} }]) {
      await rejected(post({ ...list(query), ...extra }), 400);
      await rejected(post(list({ ...query, ...extra })), 400);
      await rejected(post(file({ ...query, ...extra }, ref)), 400);
    }
    for (const command of [null, [], { action: 'execute', query }, file(query, '../ledger.json'), file(query, ref, 'read'),
      list({ ...query, workItemId: '../report' }), { action: 'file', query }]) {
      await rejected(post(command), 400);
    }
  });

  it('轮询只读元数据，预览和下载均只返回真实附件，绝不以网页响应或推进运行', async () => {
    const { query, ledger, target } = await ordinary();
    const before = await fs.readFile(ledger);
    const open = vi.spyOn(fs, 'open');
    const read = vi.spyOn(fs, 'readFile');
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const metadata = await select(query);
    await select(query);
    expect(metadata).toMatchObject({
      state: 'accepted', artifactDisplay: 'html', displayName: 'report.html',
      bytes: Buffer.byteLength(report), digest: createHash('sha256').update(report).digest('hex'),
    });
    expect([...open.mock.calls, ...read.mock.calls].some(([name]) => name === target)).toBe(false);
    for (const purpose of ['preview', 'download']) {
      const response = await post(file(query, metadata.ref, purpose));
      privateResponse(response);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(response.headers.get('Content-Disposition')).toBe('attachment');
      expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(report));
    }
    expect(open.mock.calls.filter(([name]) => name === target)).toHaveLength(2);
    expect(advance).not.toHaveBeenCalled();
    expect(await fs.readFile(ledger)).toEqual(before);
  });

  it.each([['unsupported', '# 仅改名'], ['too_large', report + ' '.repeat(2 * 1024 * 1024)]])(
    '透传 %s，下载仍须单独授权', async (status, body) => {
      const { query } = await ordinary(false, body);
      const { ref } = await select(query);
      const response = await post(file(query, ref));
      privateResponse(response);
      expect(await response.json()).toEqual({ status });
      expect(await (await post(file(query, ref, 'download'))).text()).toBe(body);
    },
  );

  it('过期、跨运行、同长替换、运行绑定丢失均不可读', async () => {
    const a = await ordinary();
    const b = await ordinary();
    const { ref, expiresAt } = await select(a.query);
    await rejected(post(file(b.query, ref)));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
    await rejected(post(file(a.query, ref)));
    clock.mockRestore();
    await fs.writeFile(a.target, report.replace('本次', '伪造'));
    await rejected(post(file(a.query, ref, 'download')));
    const current = await select(b.query);
    await fs.unlink(b.binding);
    await rejected(post(file(b.query, current.ref)));
    await rejected(post(list(b.query)));
  });

  it('待审只认宿主当前授予的审批人，查看不批准，下载和读取途中均重查权限', async () => {
    const { query, ledger } = await ordinary(true);
    const before = await fs.readFile(ledger);
    await rejected(post(list(query)));
    let approverName = '其他人';
    let allowed = true;
    type Authorize = NonNullable<WebBoardHostOptions['authorizeDeliverable']>;
    const authorize = vi.fn<Parameters<Authorize>, ReturnType<Authorize>>(target =>
      allowed && target.purpose !== 'download' ? { canRead: true, approverName } : null);
    install(authorize);
    await rejected(post(list(query)));
    approverName = reviewer;
    const metadata = await select(query);
    expect(metadata.state).toBe('pending_hitl');
    expect(await (await post(file(query, metadata.ref))).text()).toBe(report);
    await rejected(post(file(query, metadata.ref, 'download')));
    approverName = '其他人';
    await rejected(post(file(query, metadata.ref)));
    approverName = reviewer;
    allowed = false;
    await rejected(post(list(query)));
    authorize.mockReturnValueOnce({ canRead: true, approverName });
    await rejected(post(file(query, metadata.ref)));
    for (const [target] of authorize.mock.calls) {
      expect(target).toMatchObject({ ...query, userId, definitionVersion: 1 });
      expect(target).not.toHaveProperty('approverName');
    }
    expect(await fs.readFile(ledger)).toEqual(before);
  });

  it('无逐项执行能力时，普通交付仍按本机运行绑定读取', async () => {
    const { query } = await ordinary();
    host = registerWebBoardHost({ ...boardOptions(root), capabilities: { supportsForEach: false } });
    const { ref } = await select(query);
    expect(await (await post(file(query, ref))).text()).toBe(report);
  });

  it('读取中切换数据根或中止请求时丢弃已读内容', async () => {
    const { query, target } = await ordinary();
    const { ref } = await select(query);
    const open = fs.open;
    const controller = new AbortController();
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      if (args[0] === target) {
        if (!controller.signal.aborted) { controller.abort(); }
        else { vi.stubEnv('DATA_ROOT', path.join(root, 'other')); }
      }
      return open(...args);
    });
    const body = JSON.stringify(file(query, ref));
    await rejected(POST(new Request(url, {
      method: 'POST', body, headers: { origin, 'Content-Type': 'application/json' }, signal: controller.signal,
    })));
    expect(controller.signal.aborted).toBe(true);
    try { await rejected(post(file(query, ref))); }
    finally { vi.stubEnv('DATA_ROOT', root); }
  });

  it('普通任务服从宿主运行限制，已读完但授权撤销时不得返回字节', async () => {
    const { query, target } = await ordinary();
    const { ref } = await select(query);
    let allowed = true;
    install(() => allowed ? { canRead: true } : null);
    const open = fs.open;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      if (args[0] === target) { allowed = false; }
      return open(...args);
    });
    await rejected(post(file(query, ref)));
    expect(allowed).toBe(false);
    await rejected(post(list(query)));
  });

  it('正式汇总没有子项标识，关闭批量宿主后的新请求不能再列出、预览或下载', async () => {
    const { summary, report, ledger } = await submitSummary(root);
    const before = await fs.readFile(ledger);
    const launch = vi.spyOn(StandaloneBoardHost.prototype, 'launch');
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const execute = vi.spyOn(facade.CollaborationExecutionStore.prototype, 'inspectStandaloneRunForExecution');
    install();
    const metadata = await select(summary);
    expect(metadata).toMatchObject({ state: 'accepted', displayName: 'report.html', artifactDisplay: 'html' });
    for (const purpose of ['preview', 'download']) {
      const response = await post(file(summary, metadata.ref, purpose));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(report);
    }
    host!.close();
    await rejectAllReads(summary, metadata.ref);
    expect(launch).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(await fs.readFile(ledger)).toEqual(before);
  });

  it('正式汇总服从当前运行授权，撤权、能力失效或分发宿主不匹配均不得打开文件', async () => {
    const { summary, target } = await submitSummary(root);
    let allowed = true;
    const options = install(scope => allowed && scope.runId === summary.runId ? { canRead: true } : null);
    const { ref } = await select(summary);
    const open = vi.spyOn(fs, 'open');
    allowed = false;
    await rejectAllReads(summary, ref);
    allowed = true;
    vi.spyOn(options.dependencies.standaloneItemHost, 'isIsolatedTool').mockReturnValue(false);
    await rejectAllReads(summary, ref);
    host!.close();
    const next = boardOptions(root);
    host = registerWebBoardHost({
      ...next, dependencies: {
        ...next.dependencies, standaloneBatchHost: { ...next.dependencies.standaloneBatchHost, toolName: 'other' },
      },
    });
    await rejectAllReads(summary, ref);
    expect(open.mock.calls.some(([name]) => name === target)).toBe(false);
  });

  it('宿主恢复就绪前拒绝汇总读取，就绪后只读原交付', async () => {
    const { summary } = await submitSummary(root);
    const { definitionId, runId } = summary;
    const gate = Promise.withResolvers<void>();
    vi.spyOn(StandaloneBoardHost.prototype, 'recover').mockImplementationOnce(async () => {
      await gate.promise;
      return boardStore(root).inspectStandaloneRun(definitionId, runId);
    });
    host = registerWebBoardHost({ ...boardOptions(root), startup: [{ definitionId, runId, operationId: randomUUID() }] });
    try { await rejected(post(list(summary))); }
    finally { gate.resolve(); }
    await host.ready;
    expect((await select(summary)).state).toBe('accepted');
  });

  it('打开汇总正文时切换到同名工具的新宿主，不能接续旧请求的授权', async () => {
    const { summary, target } = await submitSummary(root);
    install();
    const { ref } = await select(summary);
    const original = host;
    const open = fs.open;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      if (args[0] === target) {
        original!.close();
        install(() => null);
      }
      return open(...args);
    });
    await rejected(post(file(summary, ref)));
    expect(host).not.toBe(original);
    await rejectAllReads(summary, ref);
  });

  it.each(['撤权', '换宿主', '关闭', '换绑定'])('汇总正文核验后、响应前%s丢弃已读字节', async change => {
    const { summary, ledger } = await submitSummary(root);
    const before = await fs.readFile(ledger);
    let allowed = true;
    const authorize: WebBoardHostOptions['authorizeDeliverable'] = () => allowed ? { canRead: true } : null;
    install(authorize);
    const { ref } = await select(summary);
    const verified = afterFileRead(async () => {
      if (change === '撤权') { allowed = false; }
      else if (change === '换绑定') {
        const binding = path.join(path.dirname(ledger), 'binding.json');
        const original = JSON.parse(await fs.readFile(binding, 'utf8')) as Record<string, unknown>;
        await fs.writeFile(binding, JSON.stringify({ ...original, preparedAt: new Date(0).toISOString() }));
      } else {
        host!.close();
        if (change === '换宿主') { install(authorize); }
      }
    });
    await rejected(post(file(summary, ref, 'download')));
    expect(verified).toHaveBeenCalledOnce();
    if (change === '撤权' || change === '关闭') { await rejectAllReads(summary, ref); }
    expect(await fs.readFile(ledger)).toEqual(before);
  });

  it('原行无需观察节点，按当前宿主的只读端口授权，撤权或关闭宿主后拒绝访问', async () => {
    const { query, ledger, content } = await submitRow(root);
    const before = await fs.readFile(ledger);
    await rejected(post(list(query)));
    host = registerWebBoardHost({ ...boardOptions(root), capabilities: { supportsForEach: false } });
    await rejected(post(list(query)));
    host.close();
    const options = install();
    const files = options.dependencies.standaloneItemHost;
    const authorize = vi.spyOn(files, 'authorize');
    const execute = vi.spyOn(StandaloneBoardHost.prototype, 'launch');
    const advance = vi.spyOn(StandaloneBoardHost.prototype, 'advance');
    const metadata = await select(query);
    expect(metadata).toMatchObject({ state: 'candidate', displayName: 'model.glb' });
    const response = await post(file(query, metadata.ref, 'download'));
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(content);
    expect(authorize.mock.calls.every(([scope, purpose]) => scope.itemId === query.itemId && purpose === 'read')).toBe(true);
    authorize.mockResolvedValueOnce(null);
    await rejected(post(file(query, metadata.ref)));
    const verified = afterFileRead(() => { authorize.mockResolvedValueOnce(null); });
    await rejected(post(file(query, metadata.ref)));
    expect(verified).toHaveBeenCalledOnce();
    authorize.mockImplementationOnce(async source => {
      host!.close();
      install();
      return { scope: source, inputRoot: root, relativePath: 'input', inputBytes: content.length };
    });
    await rejected(post(file(query, metadata.ref)));
    host!.close();
    await rejected(post(list(query)));
    await rejected(post(file(query, metadata.ref)));
    expect(execute).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(await fs.readFile(ledger)).toEqual(before);
  });
});
