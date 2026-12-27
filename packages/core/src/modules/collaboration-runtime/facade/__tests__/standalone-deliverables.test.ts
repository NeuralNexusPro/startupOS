// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, rename, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  getAgentCollaborationRunDirectory, prepareAgentCollaborationRun, publishAgentCollaboration,
  readAgentCollaborationRunBinding, saveAgentCollaboration, type ArtifactDisplay,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import {
  CollaborationExecutionStore, isStandaloneDeliverableFileQuery, isStandaloneDeliverablesQuery,
  readStandaloneDeliverables, readStandaloneDeliverableFile, readSupervisorTaskBoard,
  type StandaloneDeliverableAccess, type StandaloneDeliverablesQuery, type StandaloneRunLedger,
} from '../index';
import { itemOutputDirectory } from '../standalone-item-files';
import { fixture, root, sha, userId } from './standalone-item-fixture';

const html = '<!doctype html><html><body><h1>检查结果</h1></body></html>';
const unavailable = { status: 'unavailable' };
const agents = [{ id: 'writer', agentType: 'assistant' as const }];
const summary = '已核对两项。';

async function setup(options: {
  display?: ArtifactDisplay | 'legacy'; review?: boolean; fileBytes?: number; content?: string; evidence?: string; evidenceTarget?: string;
} = {}) {
  const definitionId = 'report-' + randomUUID();
  const { display = 'html', review = false, content = html, evidence = summary } = options;
  const artifactPath = display === 'html' ? 'files/report.html' : 'files/report.md';
  await saveAgentCollaboration({
    id: definitionId, name: '核对', goal: '核对', finalDeliverable: '报告', status: 'draft',
    deliveries: ['report', 'finish'].map((id, index) => ({
      id, agentId: 'writer', title: id, artifactName: id, requiresHitl: review, approverName: '审核员',
      externalInputs: ['输入'], dependsOn: index ? ['report'] : [], notificationConnectorIds: [],
      criteria: [{ id: 'file', check: 'artifact_exists' as const, description: '交付文件' }],
      artifactPath: index ? 'finish.txt' : artifactPath,
      ...(!index && display !== 'legacy' ? { artifactDisplay: display } : {}),
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(['writer']));
  const start = async () => {
    const { runId } = await prepareAgentCollaborationRun(definitionId, 1, root, agents);
    const run = { definitionId, runId };
    const store = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    const initial = await store.createStandaloneRunLedger(definitionId, runId);
    const query = { ...run, workItemId: initial.workItems[0]!.id };
    const dir = getAgentCollaborationRunDirectory(definitionId, runId, root);
    const ledger = path.join(dir, 'ledger.json');
    const file = path.join(dir, 'artifacts', artifactPath);
    await mkdir(path.dirname(file), { recursive: true });
    if (options.evidenceTarget) await symlink(options.evidenceTarget, path.join(dir, 'artifacts', 'evidence'));
    const submit = async (revision: number, body: string) => {
      const claimOperationId = 'claim-' + revision;
      await store.claimStandaloneWorkItem({
        ...query, operationId: claimOperationId, payloadHash: 'claim',
        expectedRunRevision: revision, expectedWorkItemRevision: revision,
      });
      await writeFile(file, body);
      if (options.fileBytes) await truncate(file, options.fileBytes);
      return store.submitStandaloneDelivery({
        ...query, operationId: 'submit-' + revision, claimOperationId, payloadHash: sha(evidence), evidenceText: evidence,
        expectedRunRevision: revision + 1, expectedWorkItemRevision: revision + 1,
      });
    };
    const decide = (decision: 'approve' | 'revise') => store.decideStandaloneDelivery({
      ...query, operationId: 'decide', payloadHash: 'decision', decision, approverName: '审核员',
      expectedRunRevision: 2, expectedWorkItemRevision: 2,
    });
    const current = await submit(0, content);
    const access: StandaloneDeliverableAccess = {
      ...run, userId, approverName: '审核员', authorize: async () => true,
    };
    const board = async () => (await readSupervisorTaskBoard(root, undefined, run)).standaloneRuns![0]!.tasks[0]!;
    return { current, file, ledger, board, query, access, store, decide, submit };
  };
  return { ...await start(), start };
}

async function select(access: StandaloneDeliverableAccess, query: StandaloneDeliverablesQuery) {
  const view = await readStandaloneDeliverables(access, query);
  if (view.status !== 'available' || !view.files.length) throw new Error('交付物元数据不可用');
  const file = view.files[0]!;
  return { files: view.files, file, request: { ...query, ref: file.ref, purpose: 'preview' as const } };
}

describe('ACB.10-C9/C10 独立交付', () => {
  it('清单生成前，只有正式汇总与普通文件任务显示等待交付，元数据不包含路径或会话', async () => {
    const definitionId = 'waiting-' + randomUUID();
    const capabilities = { supportsForEach: true };
    const ids = ['dispatch', 'rows', 'summary', 'text', 'optional'];
    await saveAgentCollaboration({
      id: definitionId, name: '核对', goal: '核对', finalDeliverable: '报告', status: 'draft',
      deliveries: ids.map((id, index) => ({
        id, title: id, artifactName: id, agentId: 'writer', externalInputs: ['输入'],
        dependsOn: index ? [ids[index - 1]!] : [], notificationConnectorIds: [],
        requiresHitl: index >= 3, approverName: '审核员',
        criteria: [{ id: 'check', check: index >= 3 ? 'human' as const : 'artifact_exists' as const, description: '核对' }],
        ...(id === 'rows' ? { execution: { mode: 'forEach' as const, maxConcurrency: 1 } } : {}),
        ...(id === 'text' ? {} : { artifactPath: `private/${id}.md` }),
      })),
    }, root);
    await publishAgentCollaboration(definitionId, root, new Set(['writer']), capabilities);
    const { runId } = await prepareAgentCollaborationRun(definitionId, 1, root, agents, capabilities);
    const store = new CollaborationExecutionStore(new SolutionExecutionContractStore(root), root);
    await store.createStandaloneRunLedger(definitionId, runId, capabilities);
    const board = await readSupervisorTaskBoard(root, undefined, { definitionId, runId });
    const tasks = board.standaloneRuns![0]!.tasks;
    expect(tasks.map(task => task.standalone?.hasFileDelivery)).toEqual([undefined, undefined, true, undefined, true]);
    expect(JSON.stringify(tasks.map(task => task.standalone))).not.toMatch(/private\/|artifactPath|session/i);
  });

  it('冻结展示，分离文字与文件，重启后只读核验并按需查看和下载相同字节', async () => {
    const f = await setup();
    const before = await readFile(f.ledger);
    expect(f.current.workItems[0]).toMatchObject({ artifactDisplay: 'html', workerReceipt: { evidenceHash: sha(summary) } });
    expect(f.current.operations.at(-1)?.artifact).toMatchObject({
      version: expect.stringMatching(/^[a-f0-9]{64}$/), digest: sha(html), bytes: Buffer.byteLength(html),
    });
    const { file, request } = await select(f.access, f.query);
    expect(file).toMatchObject({ displayName: 'report.html', digest: sha(html), state: 'accepted',
      revision: 2, artifactDisplay: 'html', bytes: Buffer.byteLength(html) });
    expect(JSON.stringify(file)).not.toMatch(/session|operationId|files\/|evidence|artifactPath|<!doctype/i);
    expect(await f.board()).toMatchObject({ output: summary, standalone: { artifactDisplay: 'html', hasFileDelivery: true } });
    for (const purpose of ['preview', 'download'] as const) {
      const result = await readStandaloneDeliverableFile(f.access, { ...request, purpose });
      expect(result).toEqual({ status: 'available', file, bytes: new Uint8Array(Buffer.from(html)) });
    }
    expect(await readFile(f.ledger)).toEqual(before);
  });

  it.each([html, '已完成\n```html\n' + html + '\n```', ''])('看板不显示网页源码 %s', async evidence => {
    const f = await setup({ evidence });
    expect((await f.board()).output).not.toContain('<html>');
    expect(await f.store.readStandaloneEvidence(f.query.definitionId, f.query.runId, f.query.workItemId))
      .not.toContain('<html>');
  });

  it('拒绝写入被转向其他目录的证据，错误不带真实路径', async () => {
    const other = path.join(root, randomUUID());
    await mkdir(other);
    await expect(setup({ evidenceTarget: other })).rejects.toThrow('交付证据');
    expect(await readdir(other)).toEqual([]);
  });

  it('配置 Markdown 后，正文不经看板轮询或证据接口绕过待审授权', async () => {
    const content = '# 待审批原文';
    for (const evidence of ['', content]) {
      const f = await setup({ display: 'markdown', content, evidence, review: true });
      expect((await f.board()).output).not.toContain(content);
      const { request } = await select(f.access, f.query);
      const result = await readStandaloneDeliverableFile(f.access, request);
      expect(result.status === 'available' && Buffer.from(result.bytes).toString()).toBe(content);
    }
  });

  it('待审授权独立，批准后旧引用失效，读取本身不会批准', async () => {
    const f = await setup({ review: true });
    const { file, request } = await select(f.access, f.query);
    expect(file.state).toBe('pending_hitl');
    const other = { ...f.access, approverName: undefined };
    expect(await readStandaloneDeliverables(other, f.query)).toEqual(unavailable);
    expect(await readStandaloneDeliverableFile(other, request)).toEqual(unavailable);
    expect((await readStandaloneDeliverableFile(f.access, request)).status).toBe('available');
    expect((await f.board()).status).toBe('waiting_hitl');
    await f.decide('approve');
    expect(await readStandaloneDeliverableFile(f.access, request)).toEqual(unavailable);
    expect((await select(other, f.query)).file).toMatchObject({ state: 'accepted', revision: 3 });
  });

  it('已配置网页的待审回执丢失不能降级为历史文字审批', async () => {
    const f = await setup({ review: true });
    await writeFile(f.ledger, JSON.stringify(f.current, (key, value) => key === 'artifact' ? undefined : value));
    expect(await readStandaloneDeliverables(f.access, f.query)).toEqual(unavailable);
    await expect(f.decide('approve')).rejects.toThrow();
  });

  it('文件大小超过下载上限，不返回部分内容', async () => {
    const f = await setup({ fileBytes: 64 * 1024 * 1024 + 1 });
    const { request } = await select(f.access, f.query);
    expect(await readStandaloneDeliverableFile(f.access, { ...request, purpose: 'download' })).toEqual({ status: 'too_large' });
  });

  it('不会从看板或文字证据返回执行会话与绝对路径', async () => {
    const f = await setup({ evidence: '报告位于 /private/var/tmp/exports/summary.html，由 acb-' + 'a'.repeat(32) + ' 生成' });
    expect((await f.board()).output).not.toMatch(/acb-|private/);
  });

  it('读取过程中撤销、换件或取消均不得返回已读取的文件', async () => {
    const f = await setup();
    const { request } = await select(f.access, f.query);
    const stop = new AbortController();
    stop.abort();
    expect(await readStandaloneDeliverableFile({ ...f.access, signal: stop.signal }, request)).toEqual(unavailable);
    const authorize = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await writeFile(f.file, '替换');
      return true;
    });
    expect(await readStandaloneDeliverableFile({ ...f.access, authorize }, request)).toEqual(unavailable);
  });

  it('退回再交付同名文件，旧版不可读', async () => {
    const f = await setup({ review: true });
    const { request } = await select(f.access, f.query);
    await f.decide('revise');
    expect(await readStandaloneDeliverableFile(f.access, request)).toEqual(unavailable);
    await f.submit(3, html);
    expect(await readStandaloneDeliverableFile(f.access, request)).toEqual(unavailable);
    expect((await select(f.access, f.query)).file.ref).not.toBe(request.ref);
  });

  it.each(['same-size', 'replace', 'link', 'symlink', 'missing', 'evidence'])(
    '拒绝换件、链接、缺失和说明篡改 %s，不能批准', async fault => {
      const f = await setup({ review: true });
      const { request } = await select(f.access, f.query);
      const alternate = f.file + '.new';
      await writeFile(alternate, html);
      if (fault === 'same-size') await writeFile(f.file, html.replace('结果', '失败'));
      if (fault === 'replace') await rename(alternate, f.file);
      if (fault === 'link') await link(f.file, f.file + '.link');
      if (fault === 'missing' || fault === 'symlink') await unlink(f.file);
      if (fault === 'symlink') await symlink(alternate, f.file);
      if (fault === 'evidence') await writeFile(path.join(path.dirname(f.ledger), 'artifacts',
        f.current.workItems[0]!.workerReceipt!.evidenceRef), '被替换的说明');
      for (const purpose of ['preview', 'download'] as const) {
        expect(await readStandaloneDeliverableFile(f.access, { ...request, purpose })).toEqual(unavailable);
      }
      await expect(f.decide('approve')).rejects.toThrow();
    });

  it('拒绝跨运行、额外字段、过期、撤权和只获预览的下载', async () => {
    const f = await setup();
    const second = await f.start();
    const { file, request } = await select(f.access, f.query);
    expect(isStandaloneDeliverablesQuery({ ...f.query, sessionId: 'guess' })).toBe(false);
    for (const extra of [{ path: f.file }, { url: 'file:///' }, { userId }, { observerWorkItemId: 'a' }]) {
      const invalid = { ...request, ...extra };
      expect(isStandaloneDeliverableFileQuery(invalid)).toBe(false);
      expect(await readStandaloneDeliverableFile(f.access, invalid)).toEqual(unavailable);
    }
    expect(await readStandaloneDeliverableFile(second.access, request)).toEqual(unavailable);
    expect(await readStandaloneDeliverableFile(second.access, { ...request, ...second.query })).toEqual(unavailable);
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    expect(await readStandaloneDeliverableFile({ ...f.access, authorize }, request)).toEqual(unavailable);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(await readStandaloneDeliverableFile({ ...f.access, authorize: async scope => scope.purpose !== 'download' },
      { ...request, purpose: 'download' })).toEqual(unavailable);
    vi.spyOn(Date, 'now').mockReturnValue(file.expiresAt);
    expect(await readStandaloneDeliverableFile(f.access, request)).toEqual(unavailable);
  });

  it.each(['default', 'legacy', 'markdown'] as const)('兼容 %s，不从后缀推断预览或从文字回填文件', async display => {
    const f = await setup({ display, content: '# 原始报告' });
    const { request } = await select(f.access, f.query);
    expect((await readStandaloneDeliverableFile(f.access, request)).status)
      .toBe(display === 'markdown' ? 'available' : 'unsupported');
    expect((await readStandaloneDeliverableFile(f.access, { ...request, purpose: 'download' })).status).toBe('available');
    if (display === 'legacy') {
      const legacy = JSON.stringify(f.current, (key, value) => key === 'artifact' ? undefined : value);
      await writeFile(f.ledger, legacy);
      expect(await readStandaloneDeliverableFile(f.access, request)).toEqual(unavailable);
      expect((await f.board()).output).toBe(summary);
      expect(await readFile(f.ledger, 'utf8')).toEqual(legacy);
    }
  });

  it.each(['too_large', 'unsupported'])('预览 %s，仍允许单独授权下载', async reason => {
    const content = reason === 'too_large' ? html + ' '.repeat(2 * 1024 * 1024) : '# 仅改名的 Markdown';
    const f = await setup({ content });
    const { request } = await select(f.access, f.query);
    expect(await readStandaloneDeliverableFile(f.access, request)).toEqual({ status: reason });
    const result = await readStandaloneDeliverableFile(f.access, { ...request, purpose: 'download' });
    expect(result.status === 'available' && sha(Buffer.from(result.bytes))).toEqual(sha(content));
  });
});

describe('15056228 无展示字段的冻结契约', () => {
  async function legacy(report: string, finish: string, human = false) {
    const f = await setup({ display: 'legacy', content: '# 原报告' });
    const { definitionId, runId } = f.query;
    const version = path.join(root, 'agent-collaborations', definitionId, 'versions', 'v1.json');
    const binding = path.join(path.dirname(f.ledger), 'binding.json');
    // Reproduce the old publication, binding and ledger together. Legacy submissions only recorded text evidence.
    for (const file of [version, binding, f.ledger]) {
      const original: unknown = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify(original, (key, value) => {
        if (key === 'artifact') return undefined;
        if (value?.artifactPath === 'files/report.md') return { ...value, artifactPath: report };
        if (value?.artifactPath !== 'finish.txt') return value;
        return { ...value, artifactPath: finish, ...(human ? {
          criteria: [{ id: 'review', check: 'human', description: '核对' }], requiresHitl: true,
        } : {}) };
      }));
    }
    return { ...f, version, binding, inspect: () => readAgentCollaborationRunBinding(definitionId, runId, root) };
  }

  it.each([
    ['evidence/notes.md', 'finish.txt', false],
    ['files/report.md', 'files/report.md', true],
  ] as const)('仅允许只读核对 %s / %s，不补写、授权或启动', async (report, finish, human) => {
    const f = await legacy(report, finish, human);
    const { definitionId, runId } = f.query;
    const contents = () => Promise.all([f.version, f.binding, f.ledger].map(file => readFile(file, 'utf8')));
    const before = await contents();
    expect((await f.inspect())?.plan.levels.flat().map(step => step.artifactPath)).toEqual([report, finish]);
    expect((await f.board()).output).toBe(summary);
    expect(await readStandaloneDeliverables(f.access, f.query)).toEqual(unavailable);
    await expect(prepareAgentCollaborationRun(definitionId, 1, root, agents)).rejects.toThrow();
    await expect(f.store.inspectStandaloneRunForExecution(definitionId, runId)).rejects.toThrow();
    const draft = { ...JSON.parse(before[0]!), id: 'new-' + randomUUID(), status: 'draft' };
    await saveAgentCollaboration(draft, root);
    await expect(publishAgentCollaboration(draft.id, root, new Set(['writer']))).rejects.toThrow();
    expect(await contents()).toEqual(before);
    await writeFile(f.binding, before[1]!.replace(report, 'other.md'));
    await expect(f.inspect()).rejects.toThrow('不一致');
  });

  it.each([['../escape.md', 'finish.txt'], ['a.md', 'A.md']])(
    '仍拒绝旧规则禁止的自动验收路径 %s / %s', async (report, finish) => {
      const f = await legacy(report, finish);
      await expect(f.inspect()).rejects.toThrow('不一致');
    });

  it('只读兼容不能让重复路径的历史计划取得新文件权限', async () => {
    const f = await legacy('files/report.md', 'files/report.md', true);
    const stored = JSON.parse(await readFile(f.ledger, 'utf8')) as StandaloneRunLedger;
    await writeFile(f.ledger, JSON.stringify({ ...stored, operations: f.current.operations }));
    expect((await f.board()).output).toBe(summary);
    expect(await readStandaloneDeliverables(f.access, f.query)).toEqual(unavailable);
  });
});

describe('原行查看，不要求下游观察权', () => {
  async function submitFirstRow(f: Awaited<ReturnType<typeof fixture>>) {
    const { runId, scope: { definitionId }, revision, workItems } = f.materialized;
    const parent = workItems[1]!;
    const run = { definitionId, runId };
    const store = f.restart({ standaloneItemHost: f.host });
    const grant = await store.claimStandaloneItems({
      ...run, workItemId: parent.id, expectedRunRevision: revision, expectedWorkItemRevision: parent.revision,
    });
    const submit = async (i: number): Promise<StandaloneRunLedger> => {
      const worker = await f.worker(grant.claims[i]!);
      const result = await worker.run({ ...grant.ports, resolveIdentity: f.ports.resolveIdentity });
      return store.submitStandaloneItemResult(worker.claim, result);
    };
    await submit(0);
    const query = { ...run, workItemId: parent.id, itemId: grant.claims[0]!.itemId };
    const access = { ...run, userId, standaloneItemAccess: f.host, authorize: async () => true };
    return { access, query, run, store, submit };
  }

  async function submitFiles(display: ArtifactDisplay | undefined, files: Record<string, string>) {
    const f = await fixture(1, 4, false, undefined, { display, files });
    const { access, query, run, store } = await submitFirstRow(f);
    const { submitted, ledger } = await store.finalizeStandaloneBatch({ ...run, workItemId: query.workItemId });
    expect(submitted).toBe(true);
    for (const item of ledger.workItems.slice(0, 2)) {
      expect(await readStandaloneDeliverables(access, { ...run, workItemId: item.id })).toEqual(unavailable);
    }
    const selected = await select(access, query);
    const read = (i: number, purpose: 'preview' | 'download' = 'preview') =>
      readStandaloneDeliverableFile(access, { ...query, ref: selected.files[i]!.ref, purpose });
    return { files: selected.files, read };
  }

  it('下载已拆除硬链接的导出文件时仍绑定原提交并在读取后再验证一次', async () => {
    const { access, query, store } = await submitFirstRow(await fixture(1));
    const { request, file } = await select(access, query);
    const ledger = await store.inspectStandaloneRun(query.definitionId, query.runId);
    const receipt = ledger.workItems[1]!.batch!.items[0]!.workerAttempts![0]!.submission!.receipt;
    const output = receipt.outputs[0]!;
    const target = path.join(await itemOutputDirectory(root, receipt.source), output.ref);
    const detach = async () => {
      const copy = path.join(root, randomUUID());
      await link(target, copy);
      await unlink(copy);
    };
    await detach();
    expect(await readStandaloneDeliverableFile(access, request)).toEqual(unavailable);
    const st = await lstat(target, { bigint: true });
    const version = sha(JSON.stringify([target, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String)));
    const dir = path.join(root, '.collaboration-file-repairs');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, output.version),
      sha(JSON.stringify(['detached-export-v1', output.version, version, file.digest])), { mode: 0o600, flag: 'wx' });
    const result = await readStandaloneDeliverableFile(access, { ...request, purpose: 'download' });
    expect(result.status === 'available' && sha(Buffer.from(result.bytes))).toEqual(file.digest);
    const authorize = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await detach();
      return true;
    });
    expect(await readStandaloneDeliverableFile({ ...access, authorize }, request)).toEqual(unavailable);
  });

  it.each(['html', 'markdown', 'default', undefined] as const)('仅将原行的显式偏好 %s 用于匹配的文件', async display => {
    const outputs = { '页面.HTM': html, '说明.markdown': '# 原行说明', '模型.glb': 'glb', '附件.html ': html };
    const { files, read } = await submitFiles(display, outputs);
    expect(files.map(file => file.artifactDisplay)).toEqual([
      display === 'html' ? 'html' : 'default', display === 'markdown' ? 'markdown' : 'default', 'default', 'default',
    ]);
    for (const [i, body] of Object.values(outputs).entries()) {
      const result = await read(i);
      expect(result.status === 'available' && Buffer.from(result.bytes).toString()).toBe(body);
    }
  });

  it.each(['html', 'markdown'] as const)('原行 %s 按真实字节校验格式和 2 MiB 上限，仍可下载', async display => {
    const ext = display === 'html' ? 'html' : 'md';
    const prefix = display === 'html' ? html : '# 报告';
    const exact = prefix + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(prefix));
    const wrong = display === 'html' ? '# 仅改后缀' : html;
    const outputs = { [`边界.${ext}`]: exact, [`超大.${ext}`]: exact + ' ', [`错误.${ext}`]: wrong, '附件.bin': exact + ' ' };
    const { read } = await submitFiles(display, outputs);
    expect((await read(0)).status).toBe('available');
    expect((await read(1)).status).toBe('too_large');
    expect((await read(2)).status).toBe('unsupported');
    expect((await read(3)).status).toBe('available');
    for (const i of [1, 2, 3]) {
      const result = await read(i, 'download');
      expect(result.status === 'available' && sha(Buffer.from(result.bytes))).toBe(sha(Object.values(outputs)[i]!));
    }
  });

  it('当前行两份产物，旁行更新仍可读，原输入撤权立即失效', async () => {
    const f = await fixture(2);
    const { access, query, submit } = await submitFirstRow(f);
    const { files, file, request } = await select(access, query);
    expect(files).toHaveLength(2);
    expect(file.state).toBe('candidate');
    expect(await readStandaloneDeliverables({ ...access, standaloneItemAccess: undefined }, query)).toEqual(unavailable);
    expect(await readStandaloneDeliverableFile({ ...access, userId: 'other' }, request)).toEqual(unavailable);
    expect(await readStandaloneDeliverableFile(access, { ...request, workItemId: f.materialized.workItems[2]!.id })).toEqual(unavailable);
    const latest = await submit(1);
    const result = await readStandaloneDeliverableFile(access, request);
    expect(result.status === 'available' && sha(Buffer.from(result.bytes))).toEqual(file.digest);
    const receipt = latest.workItems[1]!.batch!.items[0]!.workerAttempts!.at(-1)!.submission!.receipt;
    const target = path.join(await itemOutputDirectory(root, receipt.source), receipt.outputs[0]!.ref);
    const authorize = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await writeFile(target, '已换件');
      return true;
    });
    expect(await readStandaloneDeliverableFile({ ...access, authorize }, request)).toEqual(unavailable);
    f.authorize.mockRejectedValue(new Error('已撤权'));
    expect(await readStandaloneDeliverableFile(access, { ...request, purpose: 'download' })).toEqual(unavailable);
    expect(await readStandaloneDeliverables(access, query)).toEqual(unavailable);
  });
});
