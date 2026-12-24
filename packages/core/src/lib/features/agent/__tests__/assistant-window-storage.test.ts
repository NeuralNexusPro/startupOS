// @vitest-environment node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSession, SessionListItem } from '../../../../types/agent';
import type { AssistantTurnV1 } from '../../../integrations/pi-agent/assistant-window';
import { createRestoreAgentSessionResult } from '../../../integrations/pi-agent/session-restore';
import type { AgentTaskRuntimePersistenceV1 } from '../../../integrations/pi-agent/task-runtime';
import { jsonStore, type DataFile } from '../../../storage/json-store';
import { writeUserConfig } from '../../user-config';
import { AgentSessionService } from '../session-service';

const projectId = 'assistant';
const scope = { projectId, entryType: 'agent', entryId: projectId } as const;
const turn = { sessionId: 'A', requestId: 'request-1', streamId: 'stream-1' };
const user = { type: 'user', content: '你好' } as const;
const legacyMessage = { role: 'user', content: '并发写' } as const;
const tool = {
  type: 'tool' as const, toolName: 'ask_user_question', toolCallId: 'call-1',
  result: {
    details: { type: 'ask_user_question', question: '选择', options: [{ label: 'A', description: '甲' }] },
    privateOutput: 'PRIVATE',
  },
};
const final = { type: 'final', state: 'completed', content: '回答' } as const;
const usage = { input: 10, output: 3, cacheRead: 1, cacheWrite: 0, totalTokens: 14 };
const images = [{ path: 'files/input.png', mimeType: 'image/png' as const }];
const sessionsDir = `projects/${projectId}/sessions`;
const indexFile = `${sessionsDir}/.sessions-index.json`;
let root: string;
let service: AgentSessionService;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'assistant-window-storage-'));
  vi.stubEnv('DATA_ROOT', root);
  service = new AgentSessionService();
  await create('A');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

function create(sessionId: string) {
  return service.createSession({ sessionId, projectId, projectName: '助手', projectContext: scope });
}

function task(taskId: string): AgentTaskRuntimePersistenceV1 {
  return {
    schemaVersion: 1, branchEntries: [{ step: 'done' }],
    execution: {
      schemaVersion: 1, taskId, mode: 'task_running', status: 'paused', bridgeEpoch: 1,
      expectedRevision: 2, expectedCursor: 'step-1', continuationCount: 1, noProgressCount: 0,
      updatedAt: '2026-12-23T12:00:00.000Z',
    },
  };
}

async function read<T>(file: string): Promise<T> {
  const raw = await fs.readFile(path.join(root, file), 'utf8');
  return (JSON.parse(raw) as DataFile<T>).data;
}

function history(sessionId = 'A') {
  return read<AgentSession>(`${sessionsDir}/${sessionId}.json`);
}

async function restore(sessionId = 'A') {
  return createRestoreAgentSessionResult(await history(sessionId), { ...scope, sessionId });
}

// 先直接检查磁盘上的索引，避免 listSessions 的自动修复掩盖竞态。
async function checkIndex(counts: Record<string, number>) {
  type Entry = SessionListItem & { fileSize: number; fileMtimeMs: number };
  const index = await read<{ entries: Entry[] }>(indexFile);
  expect(index.entries.map(entry => entry.sessionId).sort()).toEqual(Object.keys(counts).sort());
  for (const entry of index.entries) {
    const session = await history(entry.sessionId);
    const stat = await fs.stat(path.join(root, sessionsDir, `${entry.sessionId}.json`));
    expect(entry).toMatchObject({
      messageCount: counts[entry.sessionId], updatedAt: session.updatedAt,
      userMessageCount: session.messages.filter(m => m.role === 'user').length,
      fileSize: stat.size, fileMtimeMs: stat.mtimeMs,
    });
    expect(session.messages).toHaveLength(entry.messageCount);
  }
  const list = await new AgentSessionService().listSessions(projectId);
  expect(Object.fromEntries(list.map(item => [item.sessionId, item.messageCount]))).toEqual(counts);
}

describe('OS.26 T08 持久化并发', () => {
  it('删除先入队时，旧的整份保存不能复活正文或索引条目', async () => {
    const previous = await service.getSession('A', projectId);
    assert(previous);
    const [deleted, saved] = await Promise.allSettled([
      service.deleteSession('A', projectId),
      new AgentSessionService().saveSession(previous),
    ]);
    expect(deleted).toEqual({ status: 'fulfilled', value: true });
    expect(saved).toMatchObject({ status: 'rejected', reason: { code: 'NOT_FOUND' } });
    expect(await service.getSession('A', projectId)).toBeNull();
    await checkIndex({});
  });

  it('同一毫秒删除再显式创建同名会话，拒绝上一份历史的快照', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const previous = await create('B');
    previous.summary = '已删除的摘要';
    await service.deleteSession('B', projectId);
    const replacement = await create('B');
    expect(replacement.updatedAt).toBe(previous.updatedAt);
    await expect(service.saveSession(previous)).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(await history('B')).toEqual(replacement);
    await checkIndex({ A: 0, B: 0 });
  });

  it.each([0, -1000])('系统时间偏移 %i ms 时仍能保存最新快照并拒绝旧版本', async offset => {
    const previous = await service.getSession('A', projectId);
    const current = await service.getSession('A', projectId);
    assert(previous && current);
    vi.spyOn(Date, 'now').mockReturnValue(previous.updatedAt + offset);
    current.summary = '第一次';
    await service.saveSession(current);
    expect(current.updatedAt).toBeGreaterThan(previous.updatedAt);
    current.summary = '第二次';
    await service.saveSession(current);
    await expect(service.saveSession(previous)).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(await history()).toMatchObject({ summary: '第二次', updatedAt: current.updatedAt });
    await checkIndex({ A: 0 });
  });

  it('交错 12 次 addMessage，跨实例与重新加载的路由模块各保留 6 条有序历史', async () => {
    await create('B');
    vi.resetModules();
    const route = await import('../session-service');
    expect(route.AgentSessionService).not.toBe(AgentSessionService);
    const services = [service, new AgentSessionService(), route.agentSessionService];
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => {
      const id = index % 2 ? 'B' : 'A';
      return services[index % services.length]!.addMessage(id, {
        role: 'user', content: id + Math.floor(index / 2),
      }, projectId);
    }));
    expect(results.every(Boolean)).toBe(true);
    for (const id of ['A', 'B']) {
      const { messages } = await history(id);
      expect(messages.map(message => message.content)).toEqual(Array.from({ length: 6 }, (_, n) => id + n));
      expect(new Set(messages.map(message => message.id)).size).toBe(6);
    }
    await checkIndex({ A: 6, B: 6 });
    await fs.unlink(path.join(root, indexFile));
    await route.agentSessionService.listSessions(projectId);
    await checkIndex({ A: 6, B: 6 });
  });

  it('并发写任务、用户、工具和终态，重复通知与重开后的重放都不改写原回执', async () => {
    await create('B');
    const other = new AgentSessionService();
    await Promise.all(['A', 'B'].map(async sessionId => {
      const target: AssistantTurnV1 = { ...turn, sessionId };
      const complete = { ...final, content: '回答' + sessionId };
      await Promise.all([
        service.saveAssistantTurn(target, projectId, user),
        other.saveAssistantTurn(target, projectId, user),
        other.updateSession(sessionId, { taskRuntime: task(sessionId) }, projectId),
        service.saveAssistantTurn(target, projectId, tool),
        other.saveAssistantTurn(target, projectId, tool),
        service.saveAssistantTurn(target, projectId, complete),
        other.saveAssistantTurn(target, projectId, complete),
      ]);
      const stored = await history(sessionId);
      expect(stored.taskRuntime).toEqual(task(sessionId));
      expect(stored.messages.map(message => message.role)).toEqual(['user', 'toolResult', 'assistant']);
      expect(stored.messages[2]?.content).toBe(complete.content);
      expect(JSON.stringify(stored)).not.toContain('PRIVATE');
      const reopened = new AgentSessionService();
      for (const receipt of [user, tool, complete]) {
        expect((await reopened.saveAssistantTurn(target, projectId, receipt)).messages).toEqual(stored.messages);
      }
      expect(await history(sessionId)).toEqual(stored);
    }));
    expect(await service.listTaskRuntimeSessions(projectId)).toHaveLength(2);
    await checkIndex({ A: 3, B: 3 });
  });

  it('重建读取旧快照期间交错发布、删除和创建，不混用旧计数和新文件 stat', async () => {
    await create('B');
    const scanned = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const staged = Promise.withResolvers<void>();
    await fs.unlink(path.join(root, indexFile));
    const reader = new AgentSessionService();
    const getSession = reader.getSession.bind(reader);
    vi.spyOn(reader, 'getSession').mockImplementation(async (...args: Parameters<typeof getSession>) => {
      const session = await getSession(...args);
      if (args[0] === 'A') {
        scanned.resolve();
        await resume.promise;
      }
      return session;
    });
    const write = jsonStore.write.bind(jsonStore);
    vi.spyOn(jsonStore, 'write').mockImplementation(async (file, value) => {
      await write(file, value);
      if (file.includes('/A.json')) staged.resolve();
    });
    const before = reader.listSessions(projectId);
    await scanned.promise;
    const pending = Promise.all([
      service.addMessage('A', legacyMessage, projectId),
      service.deleteSession('B', projectId),
      create('C'),
    ]);
    await staged.promise;
    resume.resolve();
    expect((await before).map(item => item.messageCount)).toEqual([0, 0]);
    expect((await pending)[1]).toBe(true);
    await checkIndex({ A: 1, C: 0 });
    expect(await reader.getSession('B', projectId)).toBeNull();
    expect(await reader.listSessions(projectId)).toHaveLength(2);
  });

  it('正文半写时只能读到已提交版本，另一会话可以完成并重读', async () => {
    await create('B');
    const staged = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = jsonStore.write.bind(jsonStore);
    vi.spyOn(jsonStore, 'write').mockImplementationOnce(async (file, value) => {
      await fs.writeFile(path.join(root, file), '{"data":');
      staged.resolve();
      await resume.promise;
      await write(file, value);
    });
    const first = service.addMessage('A', legacyMessage, projectId);
    await staged.promise;
    try {
      expect((await service.getSession('A', projectId))?.messages).toEqual([]);
      await service.addMessage('B', legacyMessage, projectId);
      await checkIndex({ A: 0, B: 1 });
    } finally {
      resume.resolve();
      await first;
    }
    await checkIndex({ A: 1, B: 1 });
  });
});

describe('OS.26 T10 停止标记和可见内容', () => {
  it('重试核对附件回执，首字前停止保留无正文的文件，手写附件前缀仍是普通文本', async () => {
    const file = { name: '报告.pdf', path: '报告.pdf', size: 123 };
    const receipt = { ...user, content: '[附件: 报告.pdf (报告.pdf)]\n', chatFiles: [file] };
    await service.saveAssistantTurn(turn, projectId, receipt);
    await service.saveAssistantTurn(turn, projectId, receipt);
    await expect(service.saveAssistantTurn(turn, projectId, {
      ...receipt, chatFiles: [{ ...file, size: 456 }],
    })).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await service.saveAssistantTurn(turn, projectId, { type: 'final', state: 'stopped' });
    await service.saveAssistantTurn({ ...turn, requestId: 'request-2', streamId: 'stream-2' }, projectId,
      { ...receipt, chatFiles: [] });
    const { messages } = await restore();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ stopped: true, historyDisplay: { text: '', files: [file] } });
    expect(messages[1]?.historyDisplay).toBeUndefined();
  });

  it('没有首字时终态与已知用量只落在原用户消息上，重试不改变 ID', async () => {
    const first = await service.saveAssistantTurn(turn, projectId, user);
    const stopped = { type: 'final', state: 'stopped', usage } as const;
    await service.saveAssistantTurn(turn, projectId, stopped);
    await service.saveAssistantTurn(turn, projectId, stopped);
    const { id, timestamp } = first.messages[0]!;
    expect((await restore()).messages).toStrictEqual([{ id, timestamp, role: 'user', content: '你好', stopped: true, usage }]);
    await checkIndex({ A: 1 });
  });

  it('首字前停止只标记提问，保留图片和工具回执，不伪造答案或透露身份与推理', async () => {
    await service.saveAssistantTurn(turn, projectId, { ...user, images });
    await service.saveAssistantTurn(turn, projectId, tool);
    await service.saveAssistantTurn(turn, projectId, {
      type: 'final', state: 'stopped', content: '<thinking>PRIVATE',
    });
    const stored = await history();
    expect(stored.messages.map(message => message.content)).toEqual(['你好', '等待回答：选择']);
    expect(JSON.stringify(stored)).not.toContain('PRIVATE');
    const result = await restore();
    expect(result.messages).toMatchObject([
      { role: 'user', images, content: '你好', stopped: true },
      { role: 'toolResult', content: '等待回答：选择' },
    ]);
    expect(result.toolExecutions).toMatchObject([{ toolCallId: 'call-1', toolName: 'ask_user_question' }]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|request-1|stream-1|metadata|已停止/);
    await checkIndex({ A: 2 });
  });

  it('部分回复只标记可见片段，保留用量、图片和任务进度，重复停止不多写', async () => {
    const partial = {
      type: 'final' as const, state: 'stopped' as const,
      content: '<think>PRIVATE</think>半句<think>PRIVATE', usage, images,
      contextTokenEstimate: {
        estimated: true as const, stableSystem: 1, sessionContext: 2, turnRecall: 3, history: 4, total: 10,
        hidden: 'PRIVATE',
      },
    };
    await service.saveAssistantTurn(turn, projectId, user);
    await Promise.all([
      service.saveAssistantTurn(turn, projectId, partial),
      service.updateSession('A', { taskRuntime: task('A') }, projectId),
      service.saveAssistantTurn(turn, projectId, partial),
    ]);
    const stored = await history();
    expect(stored.taskRuntime).toEqual(task('A'));
    expect(stored.messages[1]?.content).toBe('半句');
    expect(JSON.stringify(stored)).not.toContain('PRIVATE');
    const { messages } = await restore();
    expect(messages[0]).not.toHaveProperty('stopped');
    expect(messages[1]).toMatchObject({
      role: 'assistant', content: '半句', stopped: true, usage, images, contextTokenEstimate: { total: 10 },
    });
    await checkIndex({ A: 2 });
  });
});

describe('OS.26 T11 保存失败及终态冲突', () => {
  it('用户、工具、终态的提交回执丢失时按原轮次重试，均复用已发布消息', async () => {
    const rename = fs.rename.bind(fs);
    const other = new AgentSessionService();
    for (const receipt of [user, tool, final]) {
      vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
        await rename(from, to);
        throw new Error('ACK_LOST');
      });
      await expect(service.saveAssistantTurn(turn, projectId, receipt)).rejects.toThrow('ACK_LOST');
      const committed = await history();
      const retry = await other.saveAssistantTurn(turn, projectId, receipt);
      expect(retry.messages).toEqual(committed.messages);
      expect(retry.updatedAt).toBe(committed.updatedAt);
    }
    expect((await other.listSessions(projectId))[0]?.messageCount).toBe(3);
    await checkIndex({ A: 3 });
  });

  it('半写失败保留旧正文且清理临时文件，原轮次可重试并只提交一次', async () => {
    await service.saveAssistantTurn(turn, projectId, user);
    const before = await history();
    vi.spyOn(jsonStore, 'write').mockImplementationOnce(async file => {
      await fs.writeFile(path.join(root, file), '{');
      throw new Error('ENOSPC');
    });
    await expect(service.saveAssistantTurn(turn, projectId, final)).rejects.toThrow('ENOSPC');
    expect(await history()).toEqual(before);
    expect((await fs.readdir(path.join(root, sessionsDir))).sort()).toEqual(['.sessions-index.json', 'A.json']);
    await checkIndex({ A: 1 });
    const retry = await service.saveAssistantTurn(turn, projectId, final);
    await new AgentSessionService().saveAssistantTurn(turn, projectId, final);
    expect((await history()).messages).toEqual(retry.messages);
    await checkIndex({ A: 2 });
  });

  it('索引发布失败后从已提交正文重建，重试不重复写、日志无原始错误内容', async () => {
    const rename = fs.rename.bind(fs);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(root, indexFile)) throw new Error('PRIVATE');
      await rename(from, to);
    });
    await service.saveAssistantTurn(turn, projectId, user);
    expect((await history()).messages).toHaveLength(1);
    expect(await service.listSessions(projectId)).toMatchObject([{ sessionId: 'A', messageCount: 1 }]);
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');
    vi.restoreAllMocks();
    await service.saveAssistantTurn(turn, projectId, user);
    await service.listSessions(projectId);
    await checkIndex({ A: 1 });
  });

  it('先完成的终态胜出，拒绝冲突请求、迟到写入和过期整份快照', async () => {
    const stale = await history();
    await service.saveAssistantTurn(turn, projectId, user);
    await expect(service.saveAssistantTurn({ ...turn, streamId: 'other' }, projectId, user))
      .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(service.saveAssistantTurn(turn, projectId, { ...user, content: '不同请求' }))
      .rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await service.saveAssistantTurn(turn, projectId, final);
    await service.saveAssistantTurn({ ...turn, requestId: 'request-2', streamId: 'stream-2' }, projectId, user);
    await expect(service.saveAssistantTurn(turn, projectId, { type: 'final', state: 'stopped' }))
      .rejects.toMatchObject({ code: 'STALE_EXECUTION' });
    await expect(service.saveAssistantTurn(turn, projectId, tool)).rejects.toMatchObject({ code: 'STALE_EXECUTION' });
    await expect(service.saveSession(stale)).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect((await restore()).messages.map(message => message.content)).toEqual(['你好', '回答', '你好']);
    await checkIndex({ A: 3 });
  });
});

it('OS.26 T13 旧版千条历史无需迁移，重开时无额外提示，投影在 500ms 内完成', async () => {
  const legacy: AgentSession & { storageGeneration?: string } = await history();
  delete legacy.storageGeneration;
  legacy.messages = Array.from({ length: 1000 }, (_, n) => ({
    role: n % 2 ? 'assistant' : 'user', content: String(n), timestamp: n, id: String(n),
  }));
  await jsonStore.write(`${sessionsDir}/A.json`, legacy);
  const started = performance.now();
  const result = await restore();
  expect(performance.now() - started).toBeLessThan(500);
  expect(result.messages).toEqual(legacy.messages);
  expect(await history()).toEqual(legacy);
  expect(await service.listSessions(projectId)).toMatchObject([{ messageCount: 1000, userMessageCount: 500 }]);
  const previous = await service.getSession('A', projectId);
  assert(previous);
  previous.summary = '兼容整份更新';
  await service.saveSession(previous);
  const updated = await history();
  expect(updated.summary).toBe(previous.summary);
  expect(updated).not.toHaveProperty('storageGeneration');
});

it('OS.26 T13 兼容旧会话模型回填，写消息和任务时不复制配置凭据', async () => {
  writeUserConfig({ llm: { provider: 'openai-compatible', apiKey: 'PRIVATE', model: 'test-model' } });
  expect((await service.getSession('A', projectId))?.llmConfig?.model).toBe('test-model');
  await service.saveAssistantTurn(turn, projectId, user);
  await service.updateSession('A', { taskRuntime: task('A') }, projectId);
  expect(await history()).not.toHaveProperty('llmConfig');
  expect(JSON.stringify(await restore())).not.toContain('PRIVATE');
});
