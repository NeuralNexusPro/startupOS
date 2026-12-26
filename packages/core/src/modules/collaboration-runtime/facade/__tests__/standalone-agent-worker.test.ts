import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StandaloneWorkerRequest } from '../standalone-agent-worker';
import { reserveWorkerAttempt } from '../standalone-worker-attempt';
import { installAgent } from './standalone-batch-fixture';

const runtime = vi.hoisted(() => ({
  launch: vi.fn(),
  getAgent: vi.fn(),
}));

vi.mock('../../../../lib/features/services/launcher', () => ({ launch: runtime.launch }));
vi.mock('../../../../lib/features/agent/server', () => ({
  agentSessionService: { beginWorkerHistory: async () => ({ observe: () => undefined, flush: async () => undefined }) },
  agentManager: { getAgent: runtime.getAgent, getOrCreateAgent: vi.fn() },
}));

import { buildStandaloneWorkerPrompt, originOSStandaloneWorker, standaloneWorkerSessionId } from '../standalone-agent-worker';

const roots: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

describe('standalone Agent Worker adapter', () => {
  it('F4 installs a temporary ordinal reader that supplies the selected bytes to the Pi loop', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-read-')); roots.push(root);
    const base = fixtureRequest();
    const item = { ...base.item, dependsOn: [], claimOperationId: base.operationId };
    const read = vi.fn(async () => Buffer.from('第二份资料'));
    const request: StandaloneWorkerRequest = {
      ...base, artifactRoot: root, upstreamArtifacts: [], boardRequest: { requestId: 'req', message: '整理' },
      item: { ...item, workerAttempts: [reserveWorkerAttempt(base.runId, item, base.operationId)] },
      onSessionStarted: vi.fn(async () => {}),
      boardInputs: {
        attachments: ['private-id-1', 'private-id-2'].map(id => ({ id, name: '说明.txt', size: 15, sha256: 'a'.repeat(64) })),
        read,
      },
    };
    const sessionId = standaloneWorkerSessionId(request);
    runtime.launch.mockResolvedValue({ success: true, sessionId });
    const { pi, seen, session, tools } = await installAgent(sessionId, 'normal', {
      name: 'read_board_attachment', arguments: { number: 2 },
    });
    await originOSStandaloneWorker.execute(request);
    expect(request.onSessionStarted).toHaveBeenCalledWith(sessionId);
    expect(seen[0]).toEqual([...tools.map(tool => tool.name), 'read_board_attachment']);
    expect(read).toHaveBeenCalledWith('private-id-2');
    expect(JSON.stringify(pi.state.messages)).toContain('第二份资料');
    expect(JSON.stringify(pi.state.messages)).not.toContain('private-id');
    expect(session.getTools()).toEqual(tools);
    await expect(originOSStandaloneWorker.execute({ ...request, item: base.item })).rejects.toThrow('普通首步');
  });

  it('preserves the ordinary tool set and prompt for a single delivery', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-agent-worker-')); roots.push(root);
    const request = { ...fixtureRequest(), artifactRoot: root };
    const sessionId = standaloneWorkerSessionId(request);
    const messages: { role: string; content: string }[] = [];
    const prompt = vi.fn(async () => { messages.push({ role: 'assistant', content: '普通交付' }); });
    const setTools = vi.fn();
    runtime.launch.mockResolvedValue({ success: true, sessionId });
    runtime.getAgent.mockReturnValue({
      getSessionState: async () => ({ sessionId, messages }), subscribe: () => () => undefined, prompt, setTools,
    });
    expect(await originOSStandaloneWorker.execute(request)).toEqual({ sessionId, evidenceText: '普通交付' });
    expect(prompt).toHaveBeenCalledWith(buildStandaloneWorkerPrompt(request));
    expect(setTools).not.toHaveBeenCalled();
  });

  it('launches the assigned Agent, captures its answer, and reuses the same session on duplicate execution', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-agent-worker-')); roots.push(root);
    const request: StandaloneWorkerRequest = {
      runId: 'run-one', operationId: 'claim-one', goal: '写一句话', finalDeliverable: '一句话',
      item: {
        id: 'run-one:outline', deliveryId: 'outline', assignedAgentId: 'agent-one', agentType: 'assistant',
        dependsOn: [], externalInputs: ['冬天的清晨'], inputArtifactRefs: [], outputArtifactRef: 'artifact:run-one:outline',
        criteria: [{ id: 'criterion-one', check: 'human', description: '主题一致' }], requiresHitl: true,
        approverName: '用户', status: 'running', revision: 1,
      },
      artifactRoot: path.join(root, 'artifacts'), upstreamArtifacts: [],
      identity: { entryId: 'agent-one', entryType: 'agent', agentBaseDir: root },
    };
    const sessionId = standaloneWorkerSessionId(request);
    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    const prompt = vi.fn(async (content: string): Promise<void> => {
      messages.push({ role: 'user', content }, { role: 'assistant', content: '提纲：清晨的薄雾。' });
    });
    runtime.launch.mockResolvedValue({ success: true, sessionId });
    runtime.getAgent.mockReturnValue({ getSessionState: async () => ({ messages }), subscribe: () => () => undefined, prompt });

    const first = await originOSStandaloneWorker.execute(request);
    expect(first).toEqual({ sessionId, evidenceText: '提纲：清晨的薄雾。' });
    expect(runtime.launch).toHaveBeenCalledWith({
      entryId: 'agent-one', entryType: 'agent', sessionId, isWindowBound: false,
    });
    expect(prompt).toHaveBeenCalledWith(buildStandaloneWorkerPrompt(request));
    expect(await originOSStandaloneWorker.execute(request)).toEqual(first);
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});

function fixtureRequest(): StandaloneWorkerRequest {
  return {
    runId: 'run-one', operationId: 'claim-one', goal: '整理发布方案', finalDeliverable: '可审核的方案',
    item: {
      id: 'run-one:plan', deliveryId: 'plan', assignedAgentId: 'agent-a', agentType: 'assistant',
      dependsOn: ['run-one:research'], externalInputs: [], inputArtifactRefs: ['artifact:run-one:research'],
      outputArtifactRef: 'artifact:run-one:plan', artifactPath: 'plans/release.md',
      criteria: [{ id: 'criterion-one', check: 'artifact_exists', description: '方案文件存在' }],
      requiresHitl: false, status: 'running', revision: 1,
    },
    artifactRoot: path.join(path.sep, 'tmp', 'acb', 'artifacts'),
    upstreamArtifacts: [{ name: '研究报告', path: path.join(path.sep, 'tmp', 'acb', 'artifacts', 'research.md') }],
    identity: { entryType: 'agent', entryId: 'agent-a', agentBaseDir: path.join(path.sep, 'tmp', 'agents', 'agent-a') },
  };
}

describe('standalone Agent Worker request', () => {
  it('builds an exact delivery prompt with accepted upstream artifacts', () => {
    const prompt = buildStandaloneWorkerPrompt(fixtureRequest());
    expect(prompt).toContain('交付位置：' + path.join(path.sep, 'tmp', 'acb', 'artifacts', 'plans', 'release.md'));
    expect(prompt).toContain('已验收上游交付：研究报告');
    expect(prompt).toContain('方案文件存在');
  });

  it('uses a stable session per claim and a new session after retry', () => {
    const first = fixtureRequest();
    expect(standaloneWorkerSessionId(first)).toBe(standaloneWorkerSessionId(first));
    expect(standaloneWorkerSessionId({ ...first, operationId: 'claim-two' })).not.toBe(standaloneWorkerSessionId(first));
  });
});
