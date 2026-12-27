// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentTool } from '@originos/pi-agent-adapter';
import { getModel, streamSimple, type AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  boardAttachmentFileName, boardRequestDigest, getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
  stageBoardAttachment,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import { bindToolsToSession } from '../../../../lib/integrations/pi-agent/tools/bind-session';
import { removeToolContext, setToolContext } from '../../../../lib/integrations/pi-agent/tools/context';
import { fileTools } from '../../../../lib/integrations/pi-agent/tools/file-tools';
import { ToolRegistry } from '../../../../lib/integrations/pi-agent/tools/registry';
import { skillTools } from '../../../../lib/integrations/pi-agent/tools/skill-tools';
import { withWorkerInputs } from '../../../../lib/integrations/pi-agent/tools/worker-inputs';
import { CollaborationExecutionStore } from '../contract-execution';
import { isCapturedStandaloneBatchReceipt, originOSStandaloneWorker, standaloneWorkerSessionId } from '../standalone-agent-worker';
import { firstClaimId } from '../standalone-batch-handoff';
import { verifyStandaloneBatches } from '../standalone-batch-ledger';
import type { StandaloneBatchHost } from '../standalone-batch-manifest';
import { advanceStandaloneBoardRun, launchStandaloneBoardRun, readStandaloneItemHistory, retryStandaloneTask } from '../standalone-board';
import { StandaloneBoardHost, StandaloneItemCapacity } from '../standalone-board-host';
import { readStandaloneDeliverableFile, readStandaloneDeliverables } from '../standalone-deliverables';
import { readManagedItemSessionResult } from '../standalone-item-session';
import type { StandaloneItemSessionHost } from '../standalone-item-session-result';
import { reopenPathBatch, reopenPathBatchItem } from '../standalone-path-batch';
import { pathDelivery } from '../standalone-path-delivery';
import { standaloneQueryStore } from '../standalone-worker-session';
import type { StandaloneRunLedger } from '../standalone-work-item-plan';
import { installAgent, toolName } from './standalone-batch-fixture';

vi.unmock('@originos/pi-agent-adapter');

const authors = ['writer', 'reader'].map(id => ({ id, agentType: 'assistant' as const }));
const capabilities = { supportsForEach: true };
const sessions = new Set<string>();
const template = '文稿/第${index}章.md';
const bytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 192, 33, 128])]);
const write = (filePath: string, content = filePath) => ({ name: 'write_file', arguments: { filePath, content } });
const copy = (relativePath: string, number = 1) => ({ name: 'copy_board_attachment', arguments: { number, relativePath } });
let root: string;
let agentBaseDir: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'acb-path-delivery-')));
  agentBaseDir = path.join(root, 'agents', 'writer');
  await mkdir(agentBaseDir, { recursive: true });
  await writeFile(path.join(agentBaseDir, 'Agent.md'), '保留普通助手提示词');
});

beforeEach(() => { vi.stubEnv('DATA_ROOT', root); });
afterEach(() => {
  vi.unstubAllEnvs();
  for (const id of sessions) removeToolContext(id);
  sessions.clear();
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function ordinaryTools(sessionId: string) {
  sessions.add(sessionId);
  setToolContext(sessionId, { workingDirectory: agentBaseDir });
  const registry = new ToolRegistry();
  registry.registerBatch([...fileTools, ...skillTools]);
  return bindToolsToSession(registry.toAgentTools(), sessionId);
}

function restart(host?: StandaloneBatchHost, clock?: () => Date) {
  const contracts = new SolutionExecutionContractStore(root);
  return new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root, {
    standaloneBatchHost: host, clock,
    standaloneItemHost: host && {
      userId: host.userId, toolName: 'item-test', isIsolatedTool: () => false, authorize: async () => null,
    },
  });
}

async function fixture(artifactPath = template, review = false, upload = true) {
  const definitionId = 'flow-' + randomUUID();
  await saveAgentCollaboration({
    id: definitionId, name: '分章', goal: '整理资料', finalDeliverable: '评审意见', status: 'draft',
    deliveries: authors.map(({ id }, i) => ({
      id, title: id, agentId: id, artifactName: i ? '意见' : '文稿', artifactPath: i ? 'result.md' : artifactPath,
      externalInputs: i ? [] : ['初稿'], dependsOn: i ? ['writer'] : [], notificationConnectorIds: [],
      requiresHitl: !i && review, approverName: !i && review ? '审核员' : undefined,
      criteria: [{ id: 'exists', description: '文件可供审阅', check: 'artifact_exists' as const }],
      ...(i ? { execution: { mode: 'forEach' as const, maxConcurrency: 2 } } : {}),
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set(authors.map(a => a.id)), capabilities);
  const attachment = upload ? await stageBoardAttachment({ definitionId, version: 1, name: '原稿.pdf', bytes }, root) : undefined;
  const listInputs = vi.fn(async (): Promise<never> => { throw new Error('不得重新列举文件'); });
  // As on Desktop, only a committed receipt can be reopened. The initial capture needs no dispatch tool.
  const reopen: StandaloneBatchHost['authorize'] = async (scope, signal) => {
    const ledger = await restart().inspectStandaloneRun(definitionId, scope.runId);
    const task = ledger.workItems.find(item => item.id === scope.workItemId);
    const receipt = ledger.operations.find(op => op.operationId === task?.machineReceipt?.operationId)?.batchReceipt;
    if (!receipt) return null;
    const run = getAgentCollaborationRunDirectory(definitionId, scope.runId, root);
    const { grant } = await reopenPathBatch(path.join(run, 'artifacts'), artifactPath, receipt, signal);
    return { ...grant, listInputs };
  };
  const authorize = vi.fn(reopen);
  const host = { userId: 'default', toolName, authorize };
  const store = restart(host);
  const submit = vi.spyOn(store, 'submitStandaloneDelivery');
  const request = {
    definitionId, version: 1, requestId: randomUUID(), message: '请按主题整理文稿',
    ...(attachment ? { attachments: [attachment] } : {}),
  };
  const { ledger } = await launchStandaloneBoardRun(store, request, root, authors, capabilities);
  const { runId } = ledger;
  const item = ledger.workItems[0]!;
  const target = { definitionId, runId };
  const run = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const ports = {
    worker: originOSStandaloneWorker,
    resolveIdentity: async () => ({ entryType: 'agent' as const, entryId: 'writer', agentBaseDir }),
  };
  const execute = () => advanceStandaloneBoardRun(store, target, root, ports);
  const decision = (current: StandaloneRunLedger, verdict: 'approve' | 'reject' = 'approve') => ({
    ...target, workItemId: item.id, decision: verdict, operationId: verdict, payloadHash: 'review',
    expectedRunRevision: current.revision, expectedWorkItemRevision: current.workItems[0]!.revision, approverName: '审核员',
  });
  async function install(calls: { name: string; arguments: object }[], operationId = firstClaimId(ledger, item)) {
    const sessionId = standaloneWorkerSessionId({ runId, item, operationId });
    const worker = await installAgent(sessionId);
    const tools = [...ordinaryTools(sessionId), worker.tools[0]!, { ...worker.tools[1]!, name: 'execute_command' }];
    worker.session.setTools(tools);
    const seen = new Map<string, AgentTool>();
    let turn = 0;
    // Real Pi tool execution. Only the model responses are scripted.
    worker.pi.streamFn = () => {
      for (const tool of worker.session.getTools()) seen.set(tool.name, tool);
      const call = calls[turn++];
      const response = {
        role: 'assistant', stopReason: call ? 'toolUse' : 'stop',
        content: call ? [{ type: 'toolCall', id: 'call-' + turn, ...call }]
          : [{ type: 'text', text: calls.length ? '文稿已整理完毕。' : '{"manifest":{"entries":[{}]}}' }],
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done' }; }, result: async () => response } as unknown as AssistantMessageEventStream;
    };
    const prompt = () => worker.session.prompt.mock.calls[0]![0];
    const directory = () => prompt().match(/^本轮交付根目录：(.+)$/m)![1]!;
    return { ...worker, tools, sessionId, seen, prompt, directory };
  }
  return { host, store, authorize, listInputs, submit, execute, install, run, target, item, decision, ports, attachment, request,
    inputFile: attachment && path.join(run, 'inputs', boardAttachmentFileName(attachment)),
    relaunch: () => launchStandaloneBoardRun(restart(host), request, root, authors, capabilities),
    inspect: () => restart().inspectStandaloneRun(definitionId, runId) };
}

async function completedPathGroups() {
  const template = '部件/分组_${index}/';
  const f = await fixture(template);
  const agent = await f.install([write('部件/分组_002/X.txt'), write('部件/分组_002/Y.txt'), write('部件/分组_10/X.txt')]);
  await f.execute();
  const submission = f.submit.mock.calls[0]![0];
  const output = agent.directory();
  const artifacts = path.join(f.run, 'artifacts');
  const itemHost: StandaloneItemSessionHost = {
    userId: 'default', toolName: 'test-reader', executionMode: 'agent-session-v1',
    authorize: (scope, _purpose, signal) => reopenPathBatchItem(artifacts, template, submission.batchReceipt!, scope, signal),
    readSessionResult: readManagedItemSessionResult, isSessionReader: reader => reader === readManagedItemSessionResult,
  };
  // Use actual child sessions and write receipts. Only the model stream is scripted.
  vi.restoreAllMocks();
  const readerDir = path.join(root, 'agents', 'reader');
  await mkdir(readerDir, { recursive: true });
  await writeFile(path.join(readerDir, 'Agent.md'), '评审');
  vi.stubEnv('ANTHROPIC_API_KEY', 'test-fixture');
  vi.mocked(getModel).mockImplementation(() => { throw new Error('synthetic model'); });
  vi.mocked(streamSimple).mockImplementation((model, context) => {
    const done = context.messages.some(m => m.role === 'toolResult');
    const message = {
      api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), role: 'assistant',
      stopReason: done ? 'stop' : 'toolUse', content: done ? [{ type: 'text', text: '已提交' }]
        : [{ type: 'toolCall', id: 'save', ...write('output/result.md', '评审意见') }],
      usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    return {
      async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason, message }; },
      result: async () => message,
    } as unknown as AssistantMessageEventStream;
  });
  const contracts = new SolutionExecutionContractStore(root);
  const onError = vi.fn();
  const host = new StandaloneBoardHost({
    load: input => contracts.load(input), verifyIntegrity: async value => contracts.verifyIntegrity(value),
  }, {
    root, capabilities, capacity: new StandaloneItemCapacity(2), recordItemCompletion: async () => {}, onError,
    ports: { ...f.ports, resolveIdentity: async () => ({ entryId: 'reader', entryType: 'agent', agentBaseDir: readerDir }) },
    dependencies: { standaloneBatchHost: f.host, standaloneItemHost: itemHost,
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) => ({ attempt, ownerId, state: 'unknown' }) },
  });
  try {
    await host.advance(f.target);
    await host.drain();
    expect(onError.mock.calls).toEqual([]);
  } finally {
    host.close();
    await host.drain();
    const { agentManager } = await import('../../../../lib/features/agent/server');
    agentManager.destroyAll();
  }
  const ledger = await f.inspect();
  expect(ledger.status).toBe('completed');
  return { f, output, submission, itemHost, ledger };
}

describe('ACB8-T5 普通上游按本轮实际交付拆项', () => {
  it('逐项查询和下载仅复核本组成员，整批重放仍拒绝缺件', async () => {
    const { f, output, submission, itemHost, ledger } = await completedPathGroups();
    const [bad, good] = ledger.workItems[1]!.batch!.items.map(row => ({
      ...f.target, workItemId: row.workItemId, itemId: row.itemId, attemptId: row.workerAttempts!.at(-1)!.attemptId,
    }));
    const reader = standaloneQueryStore(root, itemHost);
    const access = { ...f.target, userId: 'default', standaloneItemAccess: itemHost, authorize: async () => true };
    const query = { ...f.target, workItemId: good!.workItemId, itemId: good!.itemId };
    await expect(reader.inspectStandaloneItemWithBinding({ ...query, workItemId: f.item.id })).rejects.toThrow();
    await expect(reader.inspectStandaloneItemWithBinding({ ...query, itemId: 'item-' + '0'.repeat(64) })).rejects.toThrow();

    await rm(path.join(output, '部件/分组_002/Y.txt'));
    expect(await reader.readStandaloneItemResult({ ...good!, attemptId: bad!.attemptId })).toEqual({ status: 'unavailable' });
    expect(await reader.readStandaloneItemResult(bad!)).toEqual({ status: 'unavailable' });
    expect(await reader.readStandaloneItemResult(good!)).toMatchObject({ status: 'available', current: true });
    expect(await readStandaloneItemHistory(access, query, root)).toMatchObject({ status: 'available', ordinal: 2 });
    expect(await readStandaloneDeliverables(access, { ...query, itemId: bad!.itemId }, root)).toEqual({ status: 'unavailable' });
    const view = await readStandaloneDeliverables(access, query, root);
    if (view.status !== 'available') throw new Error('完整组无法查看');
    const download = { ...query, ref: view.files[0]!.ref, purpose: 'download' as const };
    const result = await readStandaloneDeliverableFile(access, download, root);
    expect(result.status === 'available' && Buffer.from(result.bytes).toString()).toBe('评审意见');

    await expect(f.inspect()).rejects.toThrow('路径交付');
    await expect(f.relaunch()).rejects.toThrow('路径交付');
    await expect(restart(f.host).submitStandaloneDelivery(submission)).rejects.toThrow('路径交付');

    const authorize = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await rm(path.join(output, '部件/分组_10/X.txt'));
      return true;
    });
    expect(await readStandaloneDeliverableFile({ ...access, authorize }, download, root)).toEqual({ status: 'unavailable' });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it.each(['原始附件', '路径快照', '上游证据'] as const)('单项核对仍拒绝缺失的%s', async missing => {
    const f = await fixture();
    const agent = await f.install([write('文稿/第1章.md'), write('文稿/第2章.md')]);
    const ledger = await f.execute();
    const { workItemId, itemId } = ledger.workItems[1]!.batch!.items[1]!;
    const inspect = () => f.store.inspectStandaloneItemWithBinding({ ...f.target, workItemId, itemId }, 'current');
    expect((await inspect()).ledger).toEqual(ledger);
    const files = {
      原始附件: f.inputFile!,
      路径快照: path.join(agent.directory(), '..', 'snapshot.json'),
      上游证据: path.join(f.run, 'artifacts', ledger.workItems[0]!.workerReceipt!.evidenceRef),
    };
    await rm(files[missing]);
    await expect(inspect()).rejects.toThrow();
  });

  it('只在首步、提交、审批和重放打开原件，查询、逐项认领与反复授权均不读原件', async () => {
    const f = await fixture(template, true);
    await f.install([write('文稿/第1章.md')]);
    const open = vi.spyOn(fs, 'open');
    const opens = () => {
      const count = open.mock.calls.filter(([target]) => target === f.inputFile).length;
      open.mockClear();
      return count;
    };
    const waiting = await f.execute();
    expect(waiting.workItems[0]?.status).toBe('waiting_hitl');
    const firstStepAndSubmit = opens();
    expect(await f.inspect()).toEqual(waiting);
    const inspect = opens();
    const approved = await f.store.decideStandaloneDelivery(f.decision(waiting));
    const approve = opens();
    expect(await f.relaunch()).toEqual({ ledger: approved, replayed: true });
    const relaunch = opens();
    const submission = structuredClone(f.submit.mock.calls[0]![0]);
    expect(await restart(f.host).submitStandaloneDelivery(submission)).toEqual(approved);
    const replay = opens();

    const parent = approved.workItems[1]!;
    const { ledger, claims, ports } = await f.store.claimStandaloneItems({
      ...f.target, workItemId: parent.id, expectedRunRevision: approved.revision, expectedWorkItemRevision: parent.revision,
    });
    const claim = claims[0]!;
    const sessionId = ledger.workItems[1]!.batch!.items[0]!.workerAttempts![0]!.expectedSessionId;
    await ports.confirmSession(claim, sessionId);
    for (let i = 0; i < 3; i++) {
      expect((await f.inspect()).workItems[1]?.batch?.items[0]?.status).toBe('running');
      expect(await ports.currentClaim(claim)).toEqual({ ...claim, sessionId });
    }
    f.authorize.mockResolvedValueOnce(null);
    await expect(ports.currentClaim(claim)).rejects.toThrow('授权');
    expect({ firstStepAndSubmit, inspect, approve, relaunch, replay, itemChecks: opens() }).toEqual({
      firstStepAndSubmit: 2, inspect: 0, approve: 1, relaunch: 1, replay: 1, itemChecks: 0,
    });
  });

  it.each(['换成相同内容的副本', '删除'])('已接纳后将原件%s，拒绝请求、提交与批准重放', async change => {
    const f = await fixture(template, true);
    await f.install([write('文稿/第1章.md')]);
    const decision = f.decision(await f.execute());
    await f.store.decideStandaloneDelivery(decision);
    await fs.rename(f.inputFile!, f.inputFile + '.old');
    if (change !== '删除') await writeFile(f.inputFile!, bytes);
    await expect(f.inspect()).rejects.toThrow('附件');
    await expect(f.relaunch()).rejects.toThrow('附件');
    await expect(restart(f.host).submitStandaloneDelivery(structuredClone(f.submit.mock.calls[0]![0]))).rejects.toThrow('附件');
    await expect(restart(f.host).decideStandaloneDelivery(decision)).rejects.toThrow('附件');
  });

  it('首步读取后换件，首次提交和未交付运行的重新发起均被拒绝', async () => {
    const f = await fixture();
    await f.install([write('文稿/第1章.md')]);
    f.submit.mockImplementationOnce(async input => {
      await writeFile(f.inputFile!, '替换');
      return restart(f.host).submitStandaloneDelivery(input);
    });
    const failed = await f.execute();
    expect(failed.workItems[0]?.status).toBe('revision');
    expect(failed.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'failure']);
    await expect(f.relaunch()).rejects.toThrow('附件');
  });

  it('审批在锁外授权期间丢失原件，锁内复核拒绝落账', async () => {
    const f = await fixture(template, true);
    await f.install([write('文稿/第1章.md')]);
    const waiting = await f.execute();
    const reopen = f.authorize.getMockImplementation()!;
    f.authorize.mockImplementationOnce(async (scope, signal) => {
      const grant = await reopen(scope, signal);
      await rm(f.inputFile!);
      return grant;
    });
    await expect(f.store.decideStandaloneDelivery(f.decision(waiting))).rejects.toThrow('附件');
    expect(JSON.parse(await readFile(path.join(f.run, 'ledger.json'), 'utf8'))).toEqual(waiting);
  });

  it('即使同时改写运行绑定和索引，也不能用伪造的原请求核对已接纳的附件', async () => {
    const f = await fixture();
    await f.install([write('文稿/第1章.md')]);
    await f.execute();
    const { binding } = await f.store.inspectStandaloneRunWithBinding(f.target.definitionId, f.target.runId);
    const request = { ...f.request, message: '伪造要求' };
    await writeFile(path.join(f.run, 'binding.json'), JSON.stringify({
      ...binding, boardRequest: { ...binding.boardRequest, message: request.message },
    }));
    await writeFile(path.join(root, 'agent-collaborations', '.board-requests', request.requestId + '.json'), JSON.stringify({
      ...f.target, version: request.version, digest: boardRequestDigest(request),
    }));
    await expect(f.inspect()).rejects.toThrow('附件');
  });

  it('保留任务和普通文件工具，一份附件生成三项，重启重放不吸收新文件', async () => {
    const f = await fixture();
    const agent = await f.install([write('文稿/第10章.md'), write('文稿/第002章.md'), write('文稿/第5章.md')]);
    const ledger = await f.execute();
    expect(ledger.workItems[0]?.status, ledger.workItems[0]?.failureReason).toBe('completed');
    expect(ledger.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'submit', 'materialize']);
    expect(ledger.workItems[1]?.batch?.items.map(i => i.displayName)).toEqual(['第002章.md', '第5章.md', '第10章.md']);
    expect(agent.prompt()).toContain(template);
    expect(agent.prompt()).toContain('请按主题整理文稿');
    expect(agent.prompt()).toContain('文件可供审阅');
    expect(agent.prompt()).not.toMatch(/prepare_drawings|manifest-only|JSON|仅调用一次/);
    expect(agent.prompt()).not.toContain(f.attachment!.id);
    expect([...agent.seen.keys()]).toEqual(expect.arrayContaining(['read_file', 'write_file', 'read_board_attachment']));
    expect(agent.seen.has(toolName)).toBe(false);
    expect(agent.seen.has('execute_command')).toBe(false);
    expect(agent.session.getTools()).toEqual(agent.tools);
    expect(agent.execute).not.toHaveBeenCalled();
    expect(f.listInputs).not.toHaveBeenCalled();
    const submission = f.submit.mock.calls[0]![0];
    const receipt = submission.batchReceipt!;
    expect(isCapturedStandaloneBatchReceipt(receipt)).toBe(true);
    expect(isCapturedStandaloneBatchReceipt(structuredClone(receipt))).toBe(false);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(submission.evidenceText).not.toContain(agent.sessionId);
    expect(receipt.source.input.kind).toBe('directory');
    expect(receipt.source.input.ref).toMatch(/^paths-/);
    await expect(readFile(path.join(f.run, 'artifacts', template))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(path.join(agent.directory(), '文稿/第12章.md'), '后来新增');
    const replay = () => restart(f.host).submitStandaloneDelivery(structuredClone(submission));
    expect(await Promise.all([replay(), replay(), f.inspect()])).toEqual([ledger, ledger, ledger]);
    expect(f.authorize).toHaveBeenCalledWith(expect.objectContaining({
      toolName, toolCallId: 'paths-' + agent.sessionId, workItemId: f.item.id, sessionId: agent.sessionId,
    }), expect.any(AbortSignal));
    expect(f.listInputs).not.toHaveBeenCalled();
    expect(() => verifyStandaloneBatches({
      ...ledger, workItems: [{ ...ledger.workItems[0]!, artifactPath: 'manifest.json' }, ledger.workItems[1]!],
    })).toThrow();
    await writeFile(path.join(agent.directory(), '文稿/第002章.md'), '替换');
    await expect(replay()).rejects.toThrow();
    await expect(f.inspect()).rejects.toThrow();
  });

  it('按序号原样复制二进制附件，拒绝越级、错号、错目录和重复覆盖，工具不能晚到', async () => {
    const f = await fixture('groups/team_${index}/');
    const member = 'groups/team_002/原件.pdf';
    const agent = await f.install([
      copy('../outside.pdf'), copy('wrong/原件.pdf'), copy(member, 2), copy(member), copy(member),
      write('groups/team_002/说明.md', '附注'),
    ]);
    const result = await f.execute();
    expect(result.workItems[0]?.status, result.workItems[0]?.failureReason).toBe('completed');
    expect(result.workItems[1]?.batch?.items).toHaveLength(1);
    expect(await readFile(path.join(agent.directory(), member))).toEqual(bytes);
    expect(await readFile(path.join(agent.directory(), 'groups/team_002/说明.md'), 'utf8')).toBe('附注');
    const messages = agent.pi.state.messages.filter(message => message.role === 'toolResult');
    expect(messages.filter(m => 'isError' in m && m.isError)).toHaveLength(4);
    expect(JSON.stringify(messages)).not.toContain(bytes.toString('base64'));
    expect(agent.prompt()).toContain('copy_board_attachment');
    await expect(agent.seen.get('copy_board_attachment')!.execute('late', copy(member).arguments)).rejects.toThrow();
    await expect(readFile(path.join(agent.directory(), '../outside.pdf'))).rejects.toThrow();
  });

  it('待审时不拆项，驳回后换新根，批准及重放只登记第二次交付', async () => {
    const f = await fixture('固定组/', true, false);
    const first = await f.install([write('固定组/旧稿.md')]);
    const waiting = await f.execute();
    expect(waiting.workItems[0]?.status, waiting.workItems[0]?.failureReason).toBe('waiting_hitl');
    expect(waiting.workItems[1]?.batch).toBeUndefined();
    const rejected = await f.store.decideStandaloneDelivery(f.decision(waiting, 'reject'));
    const operationId = 'retry-paths';
    const second = await f.install([write('固定组/新稿.md')], operationId);
    const next = await retryStandaloneTask(f.store, {
      ...f.target, operationId, workItemId: f.item.id, expectedRunRevision: rejected.revision,
      expectedWorkItemRevision: rejected.workItems[0]!.revision,
    }, root, f.ports);
    expect(next.workItems[0]?.status, next.workItems[0]?.failureReason).toBe('waiting_hitl');
    expect(first.directory()).not.toBe(second.directory());
    await expect(readFile(path.join(second.directory(), '固定组/旧稿.md'))).rejects.toThrow();
    const decision = f.decision(next);
    await expect(restart({ ...f.host, authorize: async () => null }).decideStandaloneDelivery(decision)).rejects.toThrow('授权');
    const approved = await restart(f.host).decideStandaloneDelivery(decision);
    expect(approved.workItems[1]?.batch?.items).toHaveLength(1);
    expect(approved.workItems[1]?.batch?.source.attemptId).toBe(operationId);
    expect(await restart(f.host).decideStandaloneDelivery(decision)).toEqual(approved);
    expect(await f.inspect()).toEqual(approved);
  });

  it('认领须已确认且仍有效，禁止改换运行根、模板或沿用被接管的旧租约', async () => {
    const f = await fixture(template, false, false);
    let now = Date.now();
    const store = restart(f.host, () => new Date(now));
    const target = { ...f.target, workItemId: f.item.id, operationId: 'initial' };
    const artifacts = path.join(f.run, 'artifacts');
    const check = () => store.assertStandalonePathClaim(target, template, artifacts);
    await store.claimStandaloneWorkItem({
      ...target, payloadHash: 'start', expectedRunRevision: 0, expectedWorkItemRevision: 0, leaseMs: 10,
    });
    await expect(check()).rejects.toThrow();
    await store.confirmStandaloneWorkerSession({
      ...f.target, workItemId: f.item.id, claimOperationId: target.operationId, assignedAgentId: f.item.assignedAgentId,
      sessionId: standaloneWorkerSessionId({ ...target, item: f.item }),
    });
    await check();
    await expect(store.assertStandalonePathClaim(target, '另一组/', artifacts)).rejects.toThrow();
    await expect(store.assertStandalonePathClaim(target, template, path.join(root, 'artifacts'))).rejects.toThrow();
    now += 11;
    await expect(check()).rejects.toThrow();
    await store.claimStandaloneWorkItem({
      ...target, operationId: 'takeover', payloadHash: 'takeover', expectedRunRevision: 2, expectedWorkItemRevision: 2,
    });
    await expect(check()).rejects.toThrow();
  });

  it('宿主关停阻止新派发，已开始的会话仍可完成写入、核验和落账', async () => {
    const f = await fixture();
    const agent = await f.install([write('文稿/第8章.md')]);
    const shutdown = new AbortController();
    agent.session.prompt.mockImplementationOnce(async prompt => {
      shutdown.abort();
      await agent.pi.prompt(prompt);
    });
    const result = await advanceStandaloneBoardRun(f.store, f.target, root, f.ports, shutdown.signal);
    expect(result.workItems[1]?.batch?.items).toHaveLength(1);
    expect(await f.inspect()).toEqual(result);
  });

  it.each(['before', 'after'])('用户停批后禁止写入和采纳迟到交付 %s', async when => {
    const f = await fixture();
    const agent = await f.install([write('文稿/第8章.md')]);
    agent.session.prompt.mockImplementationOnce(async prompt => {
      if (when === 'after') await agent.pi.prompt(prompt);
      const current = await f.inspect();
      await f.store.cancelStandaloneBatch({ ...f.target, operationId: 'cancel', expectedRunRevision: current.revision });
      if (when === 'before') await agent.pi.prompt(prompt);
    });
    const result = await f.execute();
    expect(result.stopRequestedAt).toBeTruthy();
    expect(result.workItems[1]?.batch).toBeUndefined();
    expect(f.submit).not.toHaveBeenCalled();
    const file = readFile(path.join(agent.directory(), '文稿/第8章.md'));
    if (when === 'before') await expect(file).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await file).toEqual(Buffer.from('文稿/第8章.md'));
  });

  it('正常加载助手技能，使用本次写入根，不向助手目录添加链接', async () => {
    const skill = path.join(root, 'skills', 'drafting');
    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, 'SKILL.md'), '---\nname: drafting\ndescription: 分章\n---\n按主题分章。');
    const f = await fixture(template, false, false);
    const agent = await f.install([{ name: 'Skill', arguments: { skill: 'drafting' } }, write('文稿/第1章.md')]);
    const result = await f.execute();
    expect(result.workItems[0]?.status).toBe('completed');
    const reply = agent.pi.state.messages.find(message => message.role === 'toolResult' && message.toolName === 'Skill');
    expect(reply).toMatchObject({ details: { success: true, outputDir: agent.directory() } });
    expect(JSON.stringify(reply)).toContain(template);
    await expect(lstat(path.join(agentBaseDir, '.skills', 'drafting'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['reply', 'denied', 'cloned', 'upload', 'changed'])('拒绝无效交付或失效授权 %s', async mode => {
    const f = await fixture(template, true);
    const agent = await f.install(mode === 'reply' ? [] : [write('文稿/第1章.md')]);
    if (mode === 'cloned') {
      f.submit.mockImplementationOnce(input => restart(f.host).submitStandaloneDelivery(structuredClone(input)));
    }
    const result = await f.execute();
    expect(result.workItems[1]?.batch).toBeUndefined();
    if (mode === 'denied') {
      expect(result.workItems[0]?.status).toBe('waiting_hitl');
      f.authorize.mockResolvedValueOnce(null);
      await expect(restart(f.host).submitStandaloneDelivery(structuredClone(f.submit.mock.calls[0]![0]))).rejects.toThrow('授权');
    } else if (mode === 'upload' || mode === 'changed') {
      expect(result.workItems[0]?.status).toBe('waiting_hitl');
      const file = mode === 'upload' ? f.inputFile!
        : path.join(agent.directory(), '文稿/第1章.md');
      await writeFile(file, '替换');
      await expect(restart(f.host).decideStandaloneDelivery(f.decision(result))).rejects.toThrow();
    } else {
      expect(result.workItems[0]?.status).toBe('revision');
      expect(result.operations.map(op => op.kind)).toEqual(['claim', 'confirm', 'failure']);
    }
  });
});

it('普通文件工具只读许可的单份上游，写入限本轮目录和模板，拒绝链接、跨项和跨运行', async () => {
  const artifactRoot = path.join(root, 'run', 'artifacts');
  const directory = path.join(artifactRoot, '.batch', 'current');
  const sibling = path.join(artifactRoot, '.batch', 'previous', 'secret.md');
  const upstream = path.join(artifactRoot, 'upstream.md');
  const elsewhere = path.join(root, 'another', '文稿/第2章.md');
  await mkdir(path.join(directory, '文稿'), { recursive: true });
  await mkdir(path.dirname(sibling), { recursive: true });
  await mkdir(path.dirname(elsewhere), { recursive: true });
  for (const file of [sibling, upstream, elsewhere]) await writeFile(file, '原始内容');
  await symlink(sibling, path.join(directory, '文稿/第3章.md'));
  await link(sibling, path.join(directory, '文稿/第4章.md'));
  const sessionId = 'controlled-worker';
  const tools = ordinaryTools(sessionId);
  const execute = async (name: string, params: Record<string, unknown>) =>
    (await tools.find(tool => tool.name === name)!.execute(name, params)).details;
  await withWorkerInputs({
    sessionId, agentBaseDir, artifactRoot, runId: 'run', workItemId: 'task', collections: [],
    delivery: pathDelivery(directory, template, [upstream]),
  }, async () => {
    expect(await execute('read_file', { filePath: upstream })).toMatchObject({ success: true });
    for (const filePath of [sibling, elsewhere, '../previous/secret.md', '文稿/第3章.md', '文稿/第4章.md']) {
      expect(await execute('read_file', { filePath })).toMatchObject({ success: false });
    }
    for (const filePath of [sibling, upstream, elsewhere, '文稿/第3章.md', '文稿/第4章.md', '文稿/第x章.md', '../ledger.json']) {
      expect(await execute('write_file', { filePath, content: '越权' })).toMatchObject({ success: false });
    }
    expect(await execute('list_files', { directory: artifactRoot, recursive: true })).toMatchObject({ success: false });
    expect(await execute('delete_file', { filePath: directory })).toMatchObject({ success: false });
    expect(await execute('write_file', write('文稿/第1章.md').arguments)).toMatchObject({ success: true });
  });
  for (const file of [sibling, upstream, elsewhere]) expect(await readFile(file, 'utf8')).toBe('原始内容');
});
