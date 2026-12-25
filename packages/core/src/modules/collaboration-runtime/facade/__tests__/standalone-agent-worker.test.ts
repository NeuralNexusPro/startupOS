import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Type } from '@sinclair/typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StandaloneWorkerRequest } from '../standalone-agent-worker';

const runtime = vi.hoisted(() => ({
  launch: vi.fn(),
  getAgent: vi.fn(),
}));

vi.mock('../../../../lib/features/services/launcher', () => ({ launch: runtime.launch }));
vi.mock('../../../../lib/features/agent/server', () => ({
  agentSessionService: { beginWorkerHistory: async () => ({ observe: () => undefined, flush: async () => undefined }) },
  agentManager: { getAgent: runtime.getAgent },
}));

import { buildStandaloneWorkerPrompt, originOSStandaloneWorker, standaloneWorkerSessionId } from '../standalone-agent-worker';

const roots: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

describe('standalone Agent Worker adapter', () => {
  it('does not install the host summary tool for a delivery without a batch collection', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'acb-agent-worker-')); roots.push(root);
    const summaryTool = { name: 'summary', label: 'summary', description: '', parameters: Type.Object({}), execute: vi.fn() };
    const request = { ...fixtureRequest(), artifactRoot: root, summaryTool };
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
    expect(summaryTool.execute).not.toHaveBeenCalled();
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
