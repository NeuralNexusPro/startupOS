// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentSessionService } from '../../../../lib/features/agent';
import {
  prepareBoardRunBinding, publishAgentCollaboration, saveAgentCollaboration,
} from '../../../../lib/features/agent-collaboration';
import {
  createStandaloneBatchWorker, isCapturedStandaloneBatchReceipt, standaloneWorkerSessionId,
  type StandaloneWorkerRequest,
} from '../standalone-agent-worker';
import {
  boardSelectionDigest, prepareStandaloneBatchTool, verifyStandaloneBatchReceipt, type StandaloneBatchHost, type StandaloneBatchInput,
  type StandaloneBatchScope,
} from '../standalone-batch-manifest';
import { verifyBoardManifest } from '../standalone-batch-ledger';
import { planStandaloneWorkItems } from '../standalone-work-item-plan';
import { reserveWorkerAttempt } from '../standalone-worker-attempt';

import { installAgent, toolDetails, toolName, toolCallId } from './standalone-batch-fixture';

const agentId = 'dispatcher';
const operationId = 'claim-dispatch';
const userId = 'default';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const files = Array.from({ length: 20 }, (_, i) => i === 0 ? 'A/01.dwg' : i === 1 ? 'B/01.dwg' : `A/${i + 1}.dwg`);
const attachment = { kind: 'attachment', ref: 'upload-7' } as const;
const directory = { kind: 'directory', ref: 'grant-5' } as const;
let root: string;
let drawings: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'acb-batch-'));
  vi.stubEnv('DATA_ROOT', root);
  drawings = path.join(root, 'drawings');
  const agent = path.join(root, 'agents', agentId);
  for (const dir of [agent, path.join(drawings, 'A'), path.join(drawings, 'B')]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(agent, 'Agent.md'), '仅准备分发清单');
  await Promise.all(files.map((file, i) => writeFile(path.join(drawings, file), `图纸-${i}`)));
  await saveAgentCollaboration({
    id: 'flow', name: '批量建模', goal: '建模', finalDeliverable: '模型', status: 'draft',
    deliveries: ['dispatch', 'model', 'report'].map((id, index, ids) => ({
      id, agentId, title: id, artifactName: id, externalInputs: index ? [] : ['图纸'],
      dependsOn: index ? [ids[index - 1]!] : [],
      ...(index === 1 ? { execution: { mode: 'forEach' as const, maxConcurrency: 4 } } : {}),
      criteria: [{ id: 'review', check: 'human' as const, description: '检查交付' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration('flow', root, new Set([agentId]), { supportsForEach: true });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function boundRequest(input: StandaloneBatchInput) {
  const { binding } = await prepareBoardRunBinding({
    definitionId: 'flow', requestId: randomUUID(), version: 1,
    message: input.kind === 'attachment' ? '使用附件 upload-7' : `处理目录 ${drawings}`,
  }, root, [{ id: agentId, agentType: 'assistant' }], { supportsForEach: true });
  const plan = planStandaloneWorkItems(binding);
  expect(plan.map(step => step.deliveryId)).toEqual(['dispatch', 'model', 'report']);
  const { runId, boardRequest } = binding;
  const item = { ...plan[0]!, status: 'running' as const, claimOperationId: operationId, revision: 1 };
  const request: StandaloneWorkerRequest = {
    runId, operationId, goal: binding.plan.goal, boardRequest, finalDeliverable: binding.plan.finalDeliverable,
    item: { ...item, workerAttempts: [reserveWorkerAttempt(runId, item, operationId)] },
    artifactRoot: path.join(root, 'artifacts'), upstreamArtifacts: [], onSessionStarted: vi.fn(async () => {}),
    identity: { entryId: agentId, entryType: 'agent', agentBaseDir: path.join(root, 'agents', agentId) },
  };
  return request;
}

describe('ACB.8-C1 受信分发工具', () => {
  it.each([attachment, directory])('从 $kind 绑定二十份输入、两条排除记录和实际执行会话', async input => {
    const request = await boundRequest(input);
    const sessionId = standaloneWorkerSessionId(request);
    const { execute, dispatch, seen, session, unsubscribe, tools, pi } = await installAgent(sessionId);
    const expected = {
      userId, runId: request.runId, workItemId: request.item.id, assignedAgentId: agentId,
      attemptId: operationId, claimOperationId: operationId, sessionId,
    };
    const uploads = new Map([[attachment.ref, files]]);
    const approvedDirectories = new Map([[directory.ref, drawings]]);
    const listInputs = vi.fn(async () => {
      const names = input.kind === 'attachment' ? uploads.get(input.ref)!
        : (await readdir(approvedDirectories.get(input.ref)!, { recursive: true }))
          .filter(file => file.endsWith('.dwg')).sort((a, b) => files.indexOf(a) - files.indexOf(b));
      return [
        ...await Promise.all(names.map(async name => ({
          displayName: path.basename(name), inputRef: `file-${sha(name)}`, digest: sha(await readFile(path.join(drawings, name))),
        }))),
        { inputRef: 'notes', displayName: '说明.txt' }, { inputRef: 'copy', displayName: '副本.dwg' },
      ];
    });
    const authorize = vi.fn(async (scope: StandaloneBatchScope) => {
      expect(request.onSessionStarted).toHaveBeenCalledWith(sessionId);
      expect(scope).toEqual({ ...expected, toolName, toolCallId });
      return { scope, input, batchId: 'drawings', listInputs };
    });
    const worker = createStandaloneBatchWorker({ userId, toolName, authorize });
    const result = await worker.execute(request);
    const receipt = result.batchReceipt!;
    expect(isCapturedStandaloneBatchReceipt(receipt)).toBe(true);
    expect(Object.isFrozen(receipt.manifest.entries[0])).toBe(true);
    expect(receipt.source).toEqual({ ...expected, toolName, toolCallId, input });
    expect(receipt.manifest.entries.map(e => e.digest)).toEqual(files.map((_, i) => sha(`图纸-${i}`)).reverse());
    expect(receipt.manifest.entries.slice(-2).map(e => e.displayName)).toEqual(['01.dwg', '01.dwg']);
    expect(new Set(receipt.manifest.entries.map(e => e.sourceKey)).size).toBe(20);
    expect(receipt.manifest.exclusions.map(e => e.reason)).toEqual(['格式不支持', '重复图纸']);
    expect(receipt.manifestDigest).toBe(sha(JSON.stringify(receipt.manifest)));
    const evidenceHash = sha(result.evidenceText);
    const copy = JSON.parse(JSON.stringify(receipt));
    expect(isCapturedStandaloneBatchReceipt(copy)).toBe(false);
    expect(verifyStandaloneBatchReceipt(copy, { ...expected, evidenceHash })).toEqual(receipt);
    expect(() => verifyStandaloneBatchReceipt(copy, { ...expected, userId: 'another', evidenceHash })).toThrow();
    expect(() => verifyStandaloneBatchReceipt({ ...copy, source: { ...copy.source, toolCallId: 'forged' } },
      { ...expected, evidenceHash })).toThrow();
    copy.manifest.entries.reverse();
    expect(() => verifyStandaloneBatchReceipt(copy, { ...expected, evidenceHash })).toThrow();
    expect(seen).toEqual([[toolName]]);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[1]).toMatchObject({ mode: 'manifest-only', source: receipt.source });
    expect(dispatch).not.toHaveBeenCalled();
    expect(session.getTools()).toEqual(tools);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(JSON.stringify(pi.state.messages)).not.toMatch(/file-[a-f0-9]{64}|PRIVATE_CONTENT/);
    const history = await new AgentSessionService().readWorkerHistory({ sessionId, agentId, agentType: 'assistant', userId }, false);
    expect(history?.events).toMatchObject([
      { type: 'tool', toolName, toolCallId, state: 'started' }, { type: 'tool', toolName, toolCallId, state: 'completed' },
    ]);
    expect(JSON.stringify(history)).not.toMatch(/file-[a-f0-9]{64}|PRIVATE_CONTENT|presentation|01\.dwg/);
    await expect(worker.execute(request)).rejects.toThrow('独立新会话');
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(listInputs).toHaveBeenCalledOnce();
  });
});

const scope: StandaloneBatchScope = {
  userId, runId: 'run-1', workItemId: 'run-1:dispatch', assignedAgentId: agentId,
  attemptId: operationId, claimOperationId: operationId, sessionId: `acb-${'a'.repeat(32)}`, toolName, toolCallId,
};
const candidates = [
  { displayName: '01.dwg', inputRef: 'first', digest: sha('A') },
  { displayName: '01.dwg', inputRef: 'second', digest: sha('B') },
  { displayName: 'readme', inputRef: 'third' }, { displayName: 'copy', inputRef: 'fourth' },
];
const host: StandaloneBatchHost = {
  userId, toolName, authorize: async owner => ({
    scope: owner, input: attachment, batchId: 'drawings', listInputs: async () => candidates,
  }),
};

describe('ACB.8-C2 整批拒绝', () => {
  it('F4 同名同内容仍按授权来源键排序，恢复时逐份核对排除记录', async () => {
    const attachments = ['图纸.dwg', '图纸.dwg', '说明.txt', '说明.txt'].map(name => ({
      id: randomUUID(), name, sha256: sha(name), size: 1,
    }));
    const digest = boardSelectionDigest(attachments);
    const rows = attachments.map(({ name, sha256 }, i) => ({ inputRef: 'ref-' + i, displayName: name, digest: sha256 }));
    const prepare = (input: StandaloneBatchInput, count: number) => prepareStandaloneBatchTool({
      ...host, authorize: async () => ({ scope, input, batchId: 'drawings', listInputs: async () => rows.slice(0, count) }),
    }, scope, new AbortController().signal, digest);
    await expect(prepare(directory, 4)).rejects.toThrow('候选');
    await expect(prepare(attachment, 3)).rejects.toThrow('候选');
    const { parameters, accept } = await prepare(attachment, 4);
    const details = toolDetails(parameters);
    expect(() => accept(details)).toThrow('顺序');
    details.manifest.entries.reverse();
    const receipt = accept(details);
    expect(() => verifyBoardManifest(receipt, attachments)).not.toThrow();
    const { manifest } = receipt;
    const [first, second] = manifest.exclusions;
    for (const exclusions of [[first!], [first!, { ...second!, displayName: '图纸.dwg' }],
      [first!, { ...second!, reason: ' ' }]]) {
      expect(() => verifyBoardManifest({ ...receipt, manifest: { ...manifest, exclusions } }, attachments)).toThrow();
    }
    expect(() => verifyBoardManifest(receipt, [{ ...attachments[0]!, sha256: sha('替换') }, ...attachments.slice(1)])).toThrow();
  });

  it.each(['text', 'failed', 'double'] as const)('拒绝伪造文本、失败事件及重复工具操作 %s', async mode => {
    const request = await boundRequest(attachment);
    const { session, tools, unsubscribe, dispatch, execute } = await installAgent(standaloneWorkerSessionId(request), mode);
    await expect(createStandaloneBatchWorker(host).execute(request)).rejects.toThrow('回执');
    expect(session.getTools()).toEqual(tools);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(execute.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('请求不能授权，跨用户、跨运行及无权目录在读取前被拒绝', async () => {
    const request = await boundRequest(directory);
    const { execute } = await installAgent(standaloneWorkerSessionId(request));
    const listInputs = vi.fn(async () => candidates);
    const worker = createStandaloneBatchWorker({
      userId, toolName, authorize: async actual => ({
        scope: { ...actual, userId: 'other', runId: 'another' }, input: directory, batchId: 'drawings', listInputs,
      }),
    });
    const forged = { ...request, userId: 'other', authorize: host.authorize, grant: directory };
    await expect(worker.execute(forged)).rejects.toThrow('未获准');
    expect(listInputs).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await expect(worker.execute({ ...request, operationId: 'stale' })).rejects.toThrow('执行尝试');
  });

  it('会话所有者不匹配或未加载指定工具时不发起模型请求', async () => {
    for (const override of [{ userId: 'other' }, { toolName: 'missing' }]) {
      const request = await boundRequest(attachment);
      const { session, execute } = await installAgent(standaloneWorkerSessionId(request));
      const authorize = vi.fn(host.authorize);
      await expect(createStandaloneBatchWorker({ ...host, authorize, ...override }).execute(request)).rejects.toThrow();
      expect(authorize).not.toHaveBeenCalled();
      expect(session.prompt).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it('授权为空、引用越界或失效时不调用工具、不泄露路径', async () => {
    const listInputs = vi.fn(async () => candidates);
    const grant = { scope, input: directory, batchId: 'drawings', listInputs };
    const prepare = (authorize: StandaloneBatchHost['authorize']) =>
      prepareStandaloneBatchTool({ ...host, authorize }, scope, new AbortController().signal);
    await expect(prepare(async () => null)).rejects.toThrow('未获准');
    await expect(prepare(async () => ({ ...grant, input: { kind: 'directory', ref: '../other' } }))).rejects.toThrow('未获准');
    expect(listInputs).not.toHaveBeenCalled();
    await expect(prepare(async () => ({ ...grant, listInputs: async () => { throw new Error('/private'); } })))
      .rejects.toThrow(/^未获准读取本批次，请重新提供有效批次$/);
    await expect(prepare(async () => ({ ...grant, listInputs: async () => [...candidates, candidates[0]!] })))
      .rejects.toThrow('重复');
  });

  it('规范化固定字段顺序，内容、顺序、排除原因参与摘要，来源键与顺序和同名无关', async () => {
    const { accept, parameters } = await prepareStandaloneBatchTool(host, scope, new AbortController().signal);
    const details = toolDetails(parameters);
    const first = accept(details);
    expect(first.manifestDigest).toBe('a8bfd8a1ea5d1da070f10f8bda909611442c5a3054b99647f0ed6bff52b27e7f');
    expect(accept({ manifest: first.manifest, source: first.source })).toEqual(first);
    details.manifest.entries.reverse();
    const next = accept(details);
    expect(next.manifestDigest).not.toBe(first.manifestDigest);
    expect(next.manifest.entries[1]?.sourceKey).toEqual(first.manifest.entries[0]?.sourceKey);
    details.manifest.exclusions[0]!.reason = '其他原因';
    expect(accept(details).manifestDigest).not.toBe(next.manifestDigest);
  });

  it('空清单、重复、无权引用、错配来源和缺失排除原因不产生部分回执', async () => {
    const { accept, parameters } = await prepareStandaloneBatchTool(host, scope, new AbortController().signal);
    const { source, manifest } = toolDetails(parameters);
    const [entry] = manifest.entries;
    for (const field of Object.keys(source)) {
      expect(() => accept({ source: { ...source, [field]: 'other' }, manifest })).toThrow();
    }
    expect(() => accept({ source: { ...source, input: directory }, manifest })).toThrow('来源');
    expect(() => accept({ source, manifest: { ...manifest, entries: [] } })).toThrow('没有可执行');
    expect(() => accept({ source, manifest: { ...manifest, entries: [entry, entry] } })).toThrow('重复');
    for (const patch of [
      { inputRef: '../other' }, { inputRef: 'other' }, { digest: sha('replacement') }, { displayName: '伪造' },
      { sourceKey: manifest.exclusions[0]!.sourceKey }, { path: '/private' }, { digest: undefined },
    ]) {
      expect(() => accept({ source, manifest: { ...manifest, entries: [{ ...entry, ...patch }, manifest.entries[1]] } })).toThrow();
    }
    for (const patch of [
      { schemaVersion: 2 }, { batchId: 'other' }, { exclusions: [] }, { exclusions: undefined },
      { exclusions: [{ ...manifest.exclusions[0], reason: ' ' }, manifest.exclusions[1]] },
      { exclusions: [{ ...manifest.exclusions[0], sourceKey: sha('other') }, manifest.exclusions[1]] },
    ]) expect(() => accept({ source, manifest: { ...manifest, ...patch } })).toThrow();
  });
});
