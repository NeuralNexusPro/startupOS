// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentSessionService, createPresentationToolReceipt } from '../../../../lib/features/agent';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '../../../../lib/features/agent-collaboration';
import { SolutionExecutionContractStore } from '../../../../lib/features/solution';
import {
  CollaborationExecutionStore, executeStandaloneWorkItem, isStandaloneWorkerSessionQuery, launchStandaloneBoardRun,
  readStandaloneWorkerSession, readSupervisorTaskBoard, type StandaloneRunLedger,
} from '../index';
import { standaloneWorkerSessionId } from '../standalone-agent-worker';

// Run both real launchers and the real session service. Only the model runtime is replaced.
const runtime = vi.hoisted(() => ({
  getOrCreateAgent: vi.fn(), getAgent: vi.fn(), getStats: vi.fn(), subscribeToAgent: vi.fn(),
}));
vi.mock('../../../../lib/features/agent/server', () => ({
  agentManager: runtime, get agentSessionService() { return new AgentSessionService(); },
}));

let root: string;
const definitionId = 'drawings';
const agents = [{ id: 'artist', agentType: 'assistant' }, { id: 'reviewer', agentType: 'role-agent' }] as const;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'worker-history-'));
  vi.stubEnv('DATA_ROOT', root);
  for (const { id, agentType } of agents) {
    const directory = path.join(root, 'agents', id);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'Agent.md'), `---\nagentType: ${agentType}\n---\nPRIVATE_SYSTEM`);
  }
  await saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '内部目标', finalDeliverable: '图纸', status: 'draft',
    deliveries: agents.map(({ id }) => ({
      id, agentId: id, title: '同名图纸', artifactName: '图纸', externalInputs: ['图纸 02.dwg'], dependsOn: [],
      criteria: [{ id: 'check', check: 'human' as const, description: '线条清晰' }],
      requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function snapshot(directory = root): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await snapshot(file));
    else files[file] = await readFile(file, 'base64');
  }
  return files;
}

async function fixture(index = 0) {
  const contracts = new SolutionExecutionContractStore(root);
  const store = new CollaborationExecutionStore({
    load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract),
  }, root);
  const { ledger } = await launchStandaloneBoardRun(store, {
    definitionId, version: 1, requestId: randomUUID(), message: '同名输入 PRIVATE_DISPATCH',
  }, root);
  const { runId } = ledger;
  const item = ledger.workItems[index]!;
  const access = { userId: 'default', definitionId, runId };
  const target = { definitionId, runId, workItemId: item.id };
  const query = (attemptId = 'first') => ({ ...target, attemptId });
  const read = (attemptId = 'first') => readStandaloneWorkerSession(access, query(attemptId));
  const sessionId = (operationId = 'first') => standaloneWorkerSessionId({ runId, item, operationId });
  const file = (operationId = 'first') => path.join(root, 'projects', item.assignedAgentId, 'sessions', sessionId(operationId) + '.json');
  const ledgerFile = path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json');
  const detail = async () => (await readSupervisorTaskBoard(root, undefined, { definitionId, runId })).standaloneRuns![0]!.tasks[index]!;
  const run = (operationId = 'first') => executeStandaloneWorkItem(store, { ...target, operationId }, root);
  return { store, access, target, item, ledger, ledgerFile, query, read, sessionId, file, detail, run };
}

type Emit = (event: unknown) => void;

function model(run: (emit: Emit, prompt: string) => Promise<string>, stream = true) {
  const messages: unknown[] = [];
  let listener: Emit | undefined;
  const unsubscribe = vi.fn(() => { listener = undefined; });
  const emit: Emit = event => listener?.(event);
  const prompt = vi.fn(async (text: string) => {
    messages.push({ role: 'user', content: text });
    const content = await run(emit, text);
    const message = { role: 'assistant', content };
    messages.push(message);
    if (stream) emit({ type: 'message_end', message });
    emit({ type: 'agent_end', messages });
  });
  runtime.getAgent.mockReturnValue({
    getSessionState: async () => ({ messages }), prompt,
    subscribe: (callback: Emit) => { listener = callback; return unsubscribe; },
  });
  runtime.getStats.mockReturnValue({ sessions: [] });
  return { prompt, unsubscribe, emit };
}

function presentation(sessionId: string, toolCallId = 'build', agent = 'artist') {
  return {
    version: '1.0', target: 'originos-conversation-sidebar', actionId: 'open-output', action: 'open',
    source: { sessionId, toolCallId, toolName: 'build_model' },
    view: {
      kind: 'artifact', viewId: 'viewer', title: '模型',
      artifact: { artifactId: 'model', projectId: 'diagram', buildId: 'build-1', mediaType: 'model/gltf-binary' },
      url: `/api/sandbox/apps/agents/${agent}/viewer?project=diagram&build=build-1&artifact=model&session=${sessionId}`,
    },
  };
}

describe('standalone Worker public history', () => {
  it('ACB.6-C2 keeps the run-bound page through a real Worker session save and read', async () => {
    const f = await fixture();
    const source = { sessionId: f.sessionId(), toolCallId: 'publish', toolName: 'show_report' };
    const action = {
      ...presentation(f.sessionId()), source,
      view: { kind: 'page', viewId: 'report', title: '质量报告',
        url: `/api/sandbox/apps/agents/artist/viewer?runId=${f.ledger.runId}` },
    };
    const { prompt } = model(async emit => {
      emit({ type: 'tool_execution_end', ...source, isError: false, result: { presentationAction: action } });
      return '已完成';
    });
    await f.run();
    const before = await snapshot();
    expect(await f.read()).toMatchObject({ status: 'available', events: [
      { type: 'tool', state: 'completed', presentation: action }, { type: 'message', content: '已完成' },
    ] });
    expect(await snapshot()).toEqual(before);
    expect(prompt).toHaveBeenCalledOnce();
  });

  it('ACB.6-C1 reads two public events while prompt is blocked, and drains the final receipt exactly once', async () => {
    const f = await fixture();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { prompt, unsubscribe } = model(async (emit, content) => {
      emit({ type: 'message_end', message: { role: 'user', content } });
      emit({ type: 'message_end', message: { role: 'assistant', content: 'PRIVATE_HIDDEN', metadata: { internal: true } } });
      emit({ type: 'message_end', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'PRIVATE_REASON' }, { type: 'text', text: '已读取图纸<think>PRIVATE_THINK</think>' },
        { type: 'toolCall', arguments: { private: 'PRIVATE_ARGS' } },
      ] } });
      emit({ type: 'tool_execution_start', toolName: 'build_model', toolCallId: 'build', args: { path: 'PRIVATE_PATH' } });
      started.resolve();
      await finish.promise;
      emit({ type: 'tool_execution_end', toolName: 'build_model', toolCallId: 'build', isError: false,
        result: { details: { presentationAction: presentation(f.sessionId()), token: 'PRIVATE_RESULT' } } });
      return '完成';
    });
    const execution = f.run();
    await Promise.race([started.promise, execution]);
    try {
      await vi.waitFor(async () => expect(await f.read()).toMatchObject({ status: 'available', nextCursor: 2 }));
      const before = await snapshot();
      const active = await f.read();
      expect(active).toMatchObject({
        scope: f.query(), executionSession: { sessionId: f.sessionId(), agentId: 'artist', agentType: 'assistant' },
        events: [{ sequence: 1, type: 'message', content: '已读取图纸' }, { sequence: 2, type: 'tool', state: 'started' }],
      });
      expect(await f.detail()).toMatchObject({ sessionId: f.target.runId, status: 'running',
        executionSession: { status: 'available', sessionId: f.sessionId(), attemptId: 'first' } });
      expect(await readStandaloneWorkerSession(f.access, { ...f.query(), after: 2 })).toMatchObject({ events: [] });
      expect(await snapshot()).toEqual(before);
      expect(runtime.getOrCreateAgent).toHaveBeenCalledTimes(1);
      expect(runtime.getAgent).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await execution;
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
    const history = await readStandaloneWorkerSession(f.access, { ...f.query(), after: 2 });
    expect(history).toMatchObject({ nextCursor: 4, events: [
      { sequence: 3, type: 'tool', state: 'completed', presentation: presentation(f.sessionId()) },
      { sequence: 4, type: 'message', content: '完成' },
    ] });
    expect(JSON.stringify(await f.read())).not.toMatch(/PRIVATE_|内部目标|交付位置|systemPrompt|toolResult|args/);
    const session = await new AgentSessionService().getSession(f.sessionId(), 'artist', { skipLlmConfigBackfill: true });
    expect(session?.messages).toMatchObject([
      { role: 'assistant', content: '已读取图纸' },
      { role: 'toolResult', toolName: 'build_model', metadata: { workerState: 'started' } },
      { role: 'toolResult', toolName: 'build_model', toolResult: { presentationAction: presentation(f.sessionId()) } },
      { role: 'assistant', content: '完成' },
    ]);
    expect(session).not.toHaveProperty('workerHistory');
    const service = new AgentSessionService();
    for (let pass = 0; pass < 2; pass++) {
      expect((await service.listSessions('artist')).map(item => item.sessionId)).not.toContain(f.sessionId());
    }
    expect(await readFile(f.file(), 'utf8')).not.toMatch(/PRIVATE_(DISPATCH|HIDDEN|RESULT|REASON|ARGS|PATH|THINK)/);
  });

  it('keeps existing event-only sessions readable without merging unrelated chat messages', async () => {
    const f = await fixture();
    model(async () => '已提交');
    await f.run();
    const raw = JSON.parse(await readFile(f.file(), 'utf8'));
    delete raw.data.workerCursor;
    raw.data.workerHistory = { sessionId: f.sessionId(), truncated: false, events: [
      { sequence: 1, timestamp: 100, type: 'message', role: 'assistant', content: '历史记录' },
    ] };
    await writeFile(f.file(), JSON.stringify(raw));
    expect(await f.read()).toMatchObject({ events: [{ content: '历史记录' }] });
    const service = new AgentSessionService();
    await expect(service.updateSession(f.sessionId(), { messages: [] }, 'artist')).rejects.toThrow();
    expect(await f.read()).toMatchObject({ events: [{ content: '历史记录' }] });
  });

  it('ACB.6-C3 preserves a failed RoleAgent attempt without entry metadata across restart and retry', async () => {
    const f = await fixture(1);
    const first = model(async emit => {
      emit({ type: 'message_end', message: { role: 'assistant', content: '第一版' } });
      throw new Error('执行失败');
    });
    await expect(f.run()).rejects.toThrow('执行失败');
    expect(first.unsubscribe).toHaveBeenCalledOnce();
    const session = await new AgentSessionService().getSession(f.sessionId(), 'reviewer', { skipLlmConfigBackfill: true });
    expect(session?.projectContext).not.toHaveProperty('entryId');
    expect(session?.projectContext.projectId).toBe('reviewer');
    runtime.getAgent.mockReturnValue(null);
    vi.resetModules();
    const reopened = await import('../standalone-worker-session');
    expect(await reopened.readStandaloneWorkerSession(f.access, f.query()))
      .toMatchObject({ status: 'available', events: [{ content: '第一版' }] });
    model(async () => '第二版', false);
    await f.run('second');
    first.emit({ type: 'message_end', message: { role: 'assistant', content: '迟到消息' } });
    const before = await snapshot();
    expect(await f.read('second')).toMatchObject({ scope: f.query('second'), executionSession: { sessionId: f.sessionId('second') },
      events: [{ content: '第二版' }] });
    expect(await f.read()).toMatchObject({ scope: f.query(), executionSession: { sessionId: f.sessionId() }, events: [{ content: '第一版' }] });
    expect(await f.detail()).toMatchObject({ executionSession: { attemptId: 'second', agentType: 'role-agent', previousAttemptIds: ['first'] } });
    expect(await snapshot()).toEqual(before);
    expect(runtime.getOrCreateAgent).toHaveBeenCalledTimes(2);
  });
});

describe('standalone Worker history verification', () => {
  it('ACB.6-C4 only exposes an owned, surviving pre-handshake receipt without backfilling any record', async () => {
    const f = await fixture();
    const sessions = new AgentSessionService();
    const sessionId = f.sessionId();
    const projectId = f.item.assignedAgentId;
    await sessions.createSession({
      sessionId, projectId, projectName: projectId, agentType: 'assistant', systemPrompt: 'PRIVATE_SYSTEM',
      projectContext: { entryType: 'agent', entryId: projectId },
    });
    await sessions.addMessage(sessionId, { role: 'user', content: '原始要求 PRIVATE_PROMPT' }, projectId);
    await sessions.addMessage(sessionId, { role: 'system', content: 'PRIVATE_SYSTEM' }, projectId);
    await sessions.addMessage(sessionId, {
      role: 'assistant', content: 'PRIVATE_INTERNAL', metadata: { visibility: 'internal' },
    }, projectId);
    await sessions.addMessage(sessionId, { role: 'assistant', content: '历史记录<think>PRIVATE_THOUGHT</think>' }, projectId);
    const tool = createPresentationToolReceipt({
      sessionId, toolName: 'build_model', toolCallId: 'build', result: { presentationAction: presentation(sessionId) },
    })!;
    await sessions.addMessage(sessionId, tool, projectId);
    const unconfirmed = await executeStandaloneWorkItem(f.store, { ...f.target, operationId: 'first' }, root, {
      resolveIdentity: async () => ({ entryId: projectId, entryType: 'agent', agentBaseDir: root }),
      worker: { execute: async () => ({ sessionId, evidenceText: '图纸' }) },
    });
    const unavailable = { status: 'unavailable' };
    expect(await f.read()).toEqual(unavailable);
    expect((await f.detail()).executionSession).toMatchObject(unavailable);
    const legacy: StandaloneRunLedger = {
      ...unconfirmed, workItems: unconfirmed.workItems.map(({ workerAttempts: _attempts, ...item }) => item),
      operations: unconfirmed.operations.map(({ workerAttemptId: _attempt, ...operation }) => operation),
    };
    const [first, second] = legacy.workItems;
    for (const workerReceipt of [undefined, { ...first!.workerReceipt!, sessionId: f.target.runId }, first!.workerReceipt]) {
      await writeFile(f.ledgerFile, JSON.stringify({ ...legacy, workItems: [{ ...first, workerReceipt }, second] }));
      const before = await snapshot();
      const result = await f.read();
      if (workerReceipt === first!.workerReceipt) {
        expect(result).toMatchObject({ executionSession: { sessionId, status: 'available' },
          events: [{ content: '历史记录' }, { type: 'tool', presentation: presentation(sessionId) }] });
        expect(JSON.stringify(result)).not.toContain('PRIVATE');
        expect((await f.detail()).executionSession).toMatchObject({ sessionId, status: 'available' });
      } else {
        expect(result).toEqual(unavailable);
        expect((await f.detail()).executionSession).toMatchObject(unavailable);
      }
      expect(await snapshot()).toEqual(before);
    }
    expect(await f.read('other')).toEqual(unavailable);
    await sessions.deleteSession(sessionId, projectId);
    const before = await snapshot();
    expect(await f.read()).toEqual(unavailable);
    expect((await f.detail()).executionSession).toMatchObject(unavailable);
    expect(await snapshot()).toEqual(before);
    expect(runtime.getOrCreateAgent).not.toHaveBeenCalled();
    expect(runtime.getAgent).not.toHaveBeenCalled();
  });

  it('ACB.6-C5 rejects swapped scopes, attempts, sub-items, sessions and tool sources, retaining valid messages', async () => {
    const a = await fixture();
    const b = await fixture();
    model(async () => '运行 B');
    await b.run('other');
    const otherId = b.sessionId('other');
    model(async emit => {
      const valid = presentation(a.sessionId());
      const invalid = [
        presentation(otherId, 'foreign'),
        presentation(a.sessionId(), 'wrong-agent', 'reviewer'),
        { ...valid, source: { ...valid.source, toolCallId: 'wrong-tool', toolName: 'read' } },
        ...['&session=' + otherId, '&token=PRIVATE_TOKEN', '#PRIVATE_HASH'].map((suffix, index) => {
          const value = presentation(a.sessionId(), 'malformed-' + index);
          return { ...value, view: { ...value.view, url: value.view.url + suffix } };
        }),
      ];
      for (const action of [valid, ...invalid]) {
        emit({ type: 'tool_execution_end', toolName: 'build_model', toolCallId: action.source.toolCallId, isError: false,
          result: { presentationAction: action, private: 'PRIVATE_RESULT' } });
      }
      emit({ type: 'tool_execution_end', toolName: 'build_model', toolCallId: 'bad-call', isError: false,
        result: { presentationAction: valid } });
      return '运行 A /Users/person/PRIVATE_FILE token=PRIVATE_KEY';
    });
    const done = await a.run();
    await a.store.decideStandaloneDelivery({
      ...a.target, operationId: 'approve', decision: 'approve', approverName: '用户', payloadHash: 'approve',
      expectedRunRevision: done.revision, expectedWorkItemRevision: done.workItems[0]!.revision,
    });
    const unavailable = { status: 'unavailable' };
    const before = await snapshot();
    const query = a.query();
    expect(isStandaloneWorkerSessionQuery(query)).toBe(true);
    expect(isStandaloneWorkerSessionQuery({ ...query, after: '2' })).toBe(false);
    for (const change of [
      { sessionId: otherId }, { agentId: 'reviewer' }, { userId: 'default' }, { presentation: presentation(otherId) },
      { after: -1 }, { after: 0.1 }, { attemptId: '' }, { definitionId: '../outside' },
    ]) {
      const invalid = { ...query, ...change };
      expect(isStandaloneWorkerSessionQuery(invalid)).toBe(false);
      expect(await readStandaloneWorkerSession(a.access, invalid)).toEqual(unavailable);
    }
    for (const invalid of [
      b.query('other'), { ...query, itemId: 'other' }, { ...query, workItemId: a.ledger.workItems[1]!.id },
      { ...query, workItemId: b.item.id }, { ...query, attemptId: 'other' }, { ...query, definitionId: 'foreign' },
    ]) {
      expect(await readStandaloneWorkerSession(a.access, invalid)).toEqual(unavailable);
    }
    for (const userId of ['', 'foreign']) {
      expect(await readStandaloneWorkerSession({ ...a.access, userId }, query)).toEqual(unavailable);
    }
    const result = await a.read();
    expect(result.status).toBe('available');
    if (result.status !== 'available') throw new Error('查询失败');
    expect(result.events.filter(e => e.type === 'tool' && e.presentation)).toMatchObject([
      { presentation: presentation(a.sessionId()) },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|运行 B|\/Users|token=/);
    expect(JSON.stringify(result)).toContain('运行 A');
    expect(await b.read('other')).toMatchObject({ events: [{ content: '运行 B' }] });
    expect(await a.read()).toEqual(result);
    expect(await snapshot()).toEqual(before);
    const original = await readFile(a.file(), 'utf8');
    for (const [field, replacement] of [
      ['sessionId', otherId], ['projectId', 'another'], ['entryType', 'role-agent'], ['entryId', 'other'],
      ['agentType', 'project'], ['userId', 'foreign'],
    ] as const) {
      const raw = JSON.parse(original);
      const target = field === 'sessionId' || field === 'agentType' ? raw.data : raw.data.projectContext;
      target[field] = replacement;
      await writeFile(a.file(), JSON.stringify(raw));
      expect(await a.read()).toEqual(unavailable);
    }
    const swapped = JSON.parse(original);
    swapped.data.messages[0].toolResult.presentationAction = presentation(otherId);
    await writeFile(a.file(), JSON.stringify(swapped));
    const filtered = await a.read();
    expect(filtered.status).toBe('available');
    expect(JSON.stringify(filtered)).toContain('运行 A');
    expect(JSON.stringify(filtered)).not.toMatch(/presentation|build-1/);
    expect(runtime.getOrCreateAgent).toHaveBeenCalledTimes(2);
  });

  it('bounds the journal, deduplicates tool progress and keeps cursors stable after truncation', async () => {
    const f = await fixture();
    model(async emit => {
      for (let i = 0; i < 210; i++) {
        emit({ type: 'message_end', message: { role: 'assistant', content: '记录 ' + i } });
      }
      for (let i = 0; i < 5; i++) {
        emit({ type: 'tool_execution_update', toolName: 'build_model', toolCallId: 'one', partialResult: 'PRIVATE' });
      }
      return '字'.repeat(6000);
    });
    await f.run();
    const result = await f.read();
    if (result.status !== 'available') throw new Error('查询失败');
    expect(result.events).toHaveLength(200);
    expect(result.truncated).toBe(true);
    expect(result.nextCursor).toBe(212);
    expect(result.events[0]?.sequence).toBe(13);
    expect(result.events.filter(event => event.type === 'tool')).toMatchObject([{ state: 'working' }]);
    expect(result.events.at(-1)).toMatchObject({ content: '字'.repeat(4096) });
    expect(await readStandaloneWorkerSession(f.access, { ...f.query(), after: 212 })).toMatchObject({ events: [] });
  });
});
