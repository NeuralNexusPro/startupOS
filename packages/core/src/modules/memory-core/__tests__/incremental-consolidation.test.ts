import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnCognitiveData } from '../../../lib/shared/cognitive';
import { ArchivalMemory } from '../archival/archival-memory';
import { embeddingEngine } from '../archival/embedding';
import { ObservationPolicyResolver, type CognitionCandidateConsumers } from '../bank';
import { Memory } from '../core/memory';
import { MemoryCore } from '../core/memory-core';
import type { MemoryConsolidatorDeps } from '../core/consolidator';
import { HistoryStore } from '../recall/history-store';
import { MemoryProvider, type KnowledgeCandidateBatch } from '../session/memory-provider';

const { complete } = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock('@originos/pi-agent-adapter/ai', () => ({ complete }));
const deps: MemoryConsolidatorDeps = {
  createAutoModel: () => ({
    id: 'test', name: 'test', api: 'openai-completions', provider: 'mock', baseUrl: '',
    reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 300,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }),
};
const incremental = { incremental: true };
let dataRoot: string;
let dir: string;

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-increment-'));
  dir = path.join(dataRoot, 'agents', 'assistant');
  complete.mockResolvedValue({ content: '[SKIP]' });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function open(sessionId = 'session', consumers: CognitionCandidateConsumers = {}) {
  const core = new MemoryCore({
    ownerScope: 'agent', ownerId: 'assistant', workingDirectory: dir, dataRoot, sessionId,
  });
  const context = new ObservationPolicyResolver().resolve({ entryType: 'role-agent', agentId: 'assistant', sessionId });
  const ingestCandidates = vi.fn(async (_candidates: KnowledgeCandidateBatch[]) => {});
  const provider = new MemoryProvider(core, sessionId, { ingestCandidates }, { context, consumers }, deps);
  return { core, provider, ingestCandidates, owner: core.ownerCognition!, user: core.userCognition! };
}

function turn(n: number, overrides: Partial<TurnCognitiveData> = {}): TurnCognitiveData {
  return {
    turnNumber: n, timestamp: n, userMessage: `输入 ${n}`, assistantMessage: '收到',
    assistantThinking: '', toolCalls: [], outcome: { resolved: true, toolChainLength: 0 }, ...overrides,
  };
}

function seedHistory(count: number) {
  const store = new HistoryStore(path.join(dir, 'memory', 'history'), 'other-session');
  for (let n = 1; n <= count; n++) {
    store.append({
      ...turn(n), summary: '旧记录', userMessage: `我喜欢旧内容 ${n}`,
      assistantMessage: 'Old knowledge must never be retained by another session.',
      toolCalls: [{ name: 'previous', success: false, result: 'old failure' }],
    });
  }
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe('OS.26 T14 incremental memory handoff', () => {
  it.each([0, 55])('releases old recall entries while preserving %i pending turns and a late append', async (count) => {
    seedHistory(70);
    const { provider, owner } = open();
    const append = (n: number) => provider.sync_turn(turn(n, {
      toolCalls: [{ name: 'lookup', result: 'ok', success: true, params: {} }],
    }));
    for (let n = 1; n <= count; n++) await append(n);
    expect(provider.recallMemory.count()).toBe(70 + count);
    const read = vi.spyOn(fs, 'readFileSync');
    const write = vi.spyOn(fs, 'writeFileSync');
    provider.releaseHistoryForMaintenance();
    expect(provider.recallMemory.count()).toBe(50);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    await append(count + 1);
    await provider.on_session_end([], incremental);
    expect(complete).toHaveBeenCalledOnce();
    expect(owner.list()).toMatchObject([{ proofCount: count + 1 }]);
    if (!count) expect(complete.mock.calls[0]![1].messages[0].content).toContain('我喜欢旧内容 70');
  });

  it('does no I/O on a restored idle session, even if messages are supplied, and keeps the default full-history entry', async () => {
    seedHistory(5);
    const { provider } = open();
    const read = vi.spyOn(fs, 'readFileSync');
    const write = vi.spyOn(fs, 'writeFileSync');
    const scan = vi.spyOn(fs, 'readdirSync');
    expect(await provider.on_session_end([turn(99)], incremental)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect((await provider.on_session_end([]))?.stableMemory).toHaveLength(5);
    expect(complete).toHaveBeenCalledOnce();
    expect(scan.mock.calls.some(([file]) => file === path.join(dir, 'memory', 'history'))).toBe(true);
  });

  it('records only successfully appended snapshots and uses bounded context without citing or persisting older sources', async () => {
    seedHistory(70);
    const { provider, owner, user, ingestCandidates } = open();
    const entry = turn(1, {
      timestamp: 100, userMessage: '我偏好简洁',
      assistantMessage: 'Information confirmed for the new session.',
      source: { sessionId: 'origin', messageId: 'm1', actorId: 'author', observedAt: '2026-11-01T12:00:00Z' },
      toolCalls: [{ name: 'current', params: {}, result: 'success', success: true }],
    });
    vi.spyOn(HistoryStore.prototype, 'append').mockImplementationOnce(() => { throw new Error('append failed'); });
    await expect(provider.sync_turn(entry)).rejects.toThrow('append failed');
    expect(provider.recallMemory.count()).toBe(70);
    expect(await provider.on_session_end([], incremental)).toBeNull();
    await provider.sync_turn(entry);
    await provider.sync_turn(entry);
    entry.toolCalls[0]!.name = 'mutated';
    entry.source!.sessionId = 'mutated';
    const scan = vi.spyOn(HistoryStore.prototype, 'readAll');
    const readSession = vi.spyOn(HistoryStore.prototype, 'readSession');
    complete.mockResolvedValueOnce({ content: [
      '[UPDATE:project@C1] old-only',
      '[UPDATE:project@S1,C1] ambiguous',
      '[UPDATE:project@S2] invented',
      '[UPDATE:project@S1] current',
    ].join('\n') });
    const result = await provider.on_session_end([], incremental);
    expect(result?.stableMemory).toEqual(['我偏好简洁']);
    expect(complete).toHaveBeenCalledOnce();
    const prompt: string = complete.mock.calls[0]![1].messages[0].content;
    expect(prompt.match(/\[C\d+\] Source/g)).toHaveLength(49);
    expect(prompt).toContain('我喜欢旧内容 70');
    expect(prompt).not.toContain('我喜欢旧内容 21');
    expect(owner.list().map((item) => item.content)).toEqual([
      'current', 'Turn #1: Information confirmed for the new session.', 'current: success — success',
    ]);
    expect(user.list()).toHaveLength(1);
    for (const item of [...user.list(), ...owner.list()]) {
      expect(item.evidence).toMatchObject([{
        sourceId: 'origin', observedAt: '2026-11-01T12:00:00Z',
        communicationSource: { messageId: 'm1', actorId: 'author' },
      }]);
    }
    expect(new Memory(dir).getBlock('project')?.value).toBe('');
    expect(new ArchivalMemory(dir).count()).toBe(0);
    expect(ingestCandidates).toHaveBeenCalledOnce();
    expect(ingestCandidates.mock.calls[0]![0]).toHaveLength(1);
    expect(await provider.on_session_end([], incremental)).toBeNull();
    expect(provider.getLastConsolidation()).toBe(result);
    expect(scan).not.toHaveBeenCalled();
    expect(readSession).not.toHaveBeenCalled();
  });

  it('reaches five across short sessions and batches model, preference, fact and tool evidence once per bank', async () => {
    for (let n = 1; n <= 4; n++) {
      const { provider } = open(`short-${n}`);
      await provider.sync_turn(turn(1, {
        timestamp: n, userMessage: '我偏好简洁',
        toolCalls: [{ name: 'check', params: {}, result: 'passed', success: true }],
      }));
      await provider.on_session_end([], incremental);
    }
    expect(complete).not.toHaveBeenCalled();
    const { provider, owner, user } = open('last');
    expect(user.list()).toMatchObject([{ proofCount: 4, status: 'active' }]);
    expect(owner.list()).toMatchObject([{ proofCount: 4 }]);
    complete.mockResolvedValueOnce({ content: [
      '[UPDATE:project@S1] first',
      '[UPDATE:project@S1] second',
      '[UPDATE:human@S1] concise',
    ].join('\n') });
    await provider.sync_turn(turn(1, {
      timestamp: 5, userMessage: '我偏好简洁', assistantMessage: 'Current session fact is long enough.',
      toolCalls: [{ name: 'check', params: {}, result: 'passed', success: true }],
    }));
    const read = vi.spyOn(fs, 'readFileSync');
    const rename = vi.spyOn(fs, 'renameSync');
    const write = vi.spyOn(fs, 'writeFileSync');
    await Promise.all([provider.on_session_end([], incremental), provider.on_session_end([], incremental)]);
    expect(complete).toHaveBeenCalledOnce();
    for (const bank of [owner, user]) {
      expect(read.mock.calls.filter(([file]) => file === bank.filePath)).toHaveLength(1);
      expect(rename.mock.calls.filter(([, file]) => file === bank.filePath)).toHaveLength(1);
      expect(write.mock.calls.filter(([file]) => path.dirname(String(file)) === path.join(bank.directory, 'versions'))).toHaveLength(1);
    }
    expect(user.list()).toMatchObject([{ proofCount: 5 }, { content: 'concise' }]);
    expect(owner.list()).toMatchObject([{ proofCount: 5 }, { content: 'first' }, { content: 'second' }, { kind: 'world_fact' }]);
  });

  it('distinguishes restored turn 1 from a legacy proof, while replaying the same timestamp stays idempotent', async () => {
    const { provider, user, owner } = open();
    const preference = '以后都用中文';
    const old = new Date(10).toISOString();
    const legacyHash = createHash('sha256').update(['session', '1', 'user-preference', preference].join('\0')).digest('hex');
    user.retain({
      kind: 'observation', content: preference, status: 'active',
      evidence: { id: legacyHash, source: 'user_confirmation', sourceId: 'session', observedAt: old, excerpt: preference },
    });
    const input = (timestamp: number) => turn(1, {
      userMessage: preference, timestamp, assistantMessage: 'The same fact in both sessions.',
      toolCalls: [{ name: 'lookup', params: {}, success: true, result: 'found' }],
    });
    await provider.sync_turn(input(10));
    await provider.on_session_end([], incremental);
    expect(user.list()[0]?.proofCount).toBe(1);
    for (const time of [20, 20]) {
      const reopened = open();
      await reopened.provider.sync_turn(input(time));
      await reopened.provider.on_session_end([], incremental);
    }
    for (const item of [...user.list(), ...owner.list()]) {
      expect(item.proofCount).toBe(2);
      expect(item.evidence.map((evidence) => evidence.observedAt)).toEqual([old, new Date(20).toISOString()]);
    }
  });

  it('retries a failed batch without another analysis or knowledge delivery and leaves later appends eligible', async () => {
    seedHistory(4);
    const { provider, owner, ingestCandidates } = open();
    const start = gate();
    const resume = gate();
    complete.mockImplementationOnce(async () => {
      start.release();
      await resume.promise;
      return { content: '[ADD:scratchpad@S1] once' };
    });
    const first = turn(1, { assistantMessage: 'First batch with knowledge.' });
    await provider.sync_turn(first);
    vi.spyOn(owner, 'retainMany').mockImplementationOnce(() => { throw new Error('bank unavailable'); });
    const failed = provider.on_session_end([], incremental);
    await start.promise;
    const duplicate = provider.on_session_end([], incremental);
    await provider.sync_turn(turn(2, { assistantMessage: 'Second batch with knowledge.' }));
    const next = provider.on_session_end([], incremental);
    resume.release();
    await expect(failed).rejects.toThrow('bank unavailable');
    await duplicate;
    await next;
    expect(complete).toHaveBeenCalledTimes(2);
    expect(ingestCandidates).toHaveBeenCalledTimes(2);
    expect(owner.list().map((item) => item.proofCount)).toEqual([1, 1]);
    expect(new Memory(dir).getBlock('scratchpad')?.value).toBe('once');
    expect(await provider.on_session_end([], incremental)).toBeNull();
  });

  it('preserves writes by a reopened session during model analysis and during the reflection embedding', async () => {
    seedHistory(4);
    const { provider, owner } = open();
    const modelStarted = gate();
    const modelDone = gate();
    const embeddingStarted = gate();
    const embeddingDone = gate();
    complete.mockImplementationOnce(async () => {
      modelStarted.release();
      await modelDone.promise;
      return { content: '[ADD:scratchpad@S1] earlier' };
    });
    vi.spyOn(embeddingEngine, 'encode').mockResolvedValue(new Float32Array([1, 0])).mockImplementationOnce(async () => {
      embeddingStarted.release();
      await embeddingDone.promise;
      return new Float32Array([0, 1]);
    });
    await provider.sync_turn(turn(1, {
      timestamp: 10, assistantMessage: 'Older knowledge from the delayed session.',
      toolCalls: [{ name: 'lookup', success: false, result: 'failed', params: {} }],
    }));
    const delayed = provider.on_session_end([], incremental);
    await modelStarted.promise;
    const live = open('new');
    live.core.memory.setBlock('persona', 'foreground');
    await live.provider.sync_turn(turn(1, { timestamp: 20, assistantMessage: 'Newer knowledge from the reopened session.' }));
    await live.provider.on_session_end([], incremental);
    modelDone.release();
    await embeddingStarted.promise;
    await live.core.archival.insert('foreground archive');
    live.core.memory.appendBlock('scratchpad', 'foreground');
    embeddingDone.release();
    await delayed;
    const memory = new Memory(dir);
    expect(memory.getBlock('persona')?.value).toBe('foreground');
    expect(memory.getBlock('scratchpad')?.value).toBe('foreground\nearlier');
    expect(new ArchivalMemory(dir).getAll()).toMatchObject([
      { text: 'foreground archive' }, { tags: expect.arrayContaining(['reflection']) },
    ]);
    expect(owner.list().map((record) => record.evidence[0]?.sourceId)).toEqual(['new', 'session', 'session']);
    const candidates = fs.readFileSync(path.join(dir, 'knowledge', 'candidates.json'), 'utf8');
    expect(candidates).toContain('Newer knowledge');
    expect(candidates).toContain('Older knowledge');
  });

  it('preserves deterministic evidence for all turns when the model context is capped', async () => {
    const { provider, owner } = open();
    for (let n = 1; n <= 55; n++) {
      await provider.sync_turn(turn(n, { toolCalls: [{ name: 'lookup', result: 'ok', success: true, params: {} }] }));
    }
    await provider.on_session_end([], incremental);
    const prompt: string = complete.mock.calls[0]![1].messages[0].content;
    expect(prompt.match(/\[S\d+\] Source/g)).toHaveLength(50);
    expect(owner.list()[0]?.proofCount).toBe(55);
  });

  it('routes only touched active owner records and does not evict more recent cached knowledge', async () => {
    const ingestCognitionCandidates = vi.fn(async () => {});
    const { provider, owner } = open('delayed', { knowledge: { ingestCognitionCandidates } });
    const currentFact = 'newer fact in another session';
    const cache = path.join(dir, 'knowledge', 'candidates.json');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify([{ savedAt: 100, entities: [], facts: [currentFact] }]));
    const evidence = { id: 'prior', source: 'document' as const, sourceId: 'prior', excerpt: '', observedAt: new Date(1).toISOString() };
    owner.retainMany([
      { kind: 'world_fact', status: 'active', content: 'unrelated', evidence },
      { kind: 'world_fact', status: 'active', content: 'shared', evidence },
    ]);
    complete.mockResolvedValueOnce({ content: '[UPDATE:project@S1,S2] shared' });
    for (let n = 1; n <= 50; n++) {
      await provider.sync_turn(turn(n, { assistantMessage: 'An earlier session had a delayed response.' }));
    }
    await provider.on_session_end([], incremental);
    expect(ingestCognitionCandidates).toHaveBeenCalledOnce();
    expect(ingestCognitionCandidates).toHaveBeenCalledWith([expect.objectContaining({ content: 'shared', proofCount: 3 })]);
    const persisted = fs.readFileSync(cache, 'utf8');
    expect(JSON.parse(persisted)).toHaveLength(50);
    expect(persisted).toContain(currentFact);
  });

  it('reports a model failure without logging model output, prompt or exception text', async () => {
    seedHistory(4);
    const { provider } = open();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    complete.mockRejectedValueOnce(new Error('private-exception'));
    await provider.sync_turn(turn(1, { userMessage: 'private-input' }));
    await provider.on_session_end([], incremental);
    complete.mockResolvedValueOnce({ content: '[UPDATE:project@S1] private-output' });
    await provider.sync_turn(turn(2));
    await provider.on_session_end([], incremental);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify([...warn.mock.calls, ...error.mock.calls, ...log.mock.calls])).not.toContain('private-');
  });
});
