import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveStandaloneWorkerIdentity } from '../standalone-worker-identity';
import type { StandaloneWorkItemPlan } from '../standalone-work-item-plan';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
function root(): string { const value = mkdtempSync(path.join(os.tmpdir(), 'acb-worker-')); roots.push(value); return value; }
function item(agentType: StandaloneWorkItemPlan['agentType']): StandaloneWorkItemPlan {
  return { id: 'run-one:research', deliveryId: 'research', assignedAgentId: 'agent-a', agentType,
    dependsOn: [], externalInputs: ['目标'], inputArtifactRefs: [], outputArtifactRef: 'artifact:run-one:research',
    criteria: [], requiresHitl: false };
}

describe('standalone Worker identity', () => {
  it.each([['assistant', 'agent'], ['role-agent', 'role-agent']] as const)(
    'routes %s through its existing launcher', async (agentType, entryType) => {
      const agentsRoot = root();
      const dirPath = path.join(agentsRoot, 'agent-a');
      mkdirSync(dirPath);
      writeFileSync(path.join(dirPath, 'Agent.md'), '# Agent');
      expect(await resolveStandaloneWorkerIdentity(item(agentType), { id: 'agent-a', agentType, dirPath }, agentsRoot))
        .toEqual({ entryType, entryId: 'agent-a', agentBaseDir: realpathSync(dirPath) });
    },
  );

  it('rejects stale Agent type and a directory outside the user Agent root', async () => {
    const agentsRoot = root();
    const outside = root();
    writeFileSync(path.join(outside, 'Agent.md'), '# Outside');
    await expect(resolveStandaloneWorkerIdentity(item('assistant'), { id: 'agent-a', agentType: 'role-agent', dirPath: outside }, agentsRoot))
      .rejects.toThrow('类型已变更');
    await expect(resolveStandaloneWorkerIdentity(item('assistant'), { id: 'agent-a', agentType: 'assistant', dirPath: outside }, agentsRoot))
      .rejects.toThrow('目录无效');
  });

  it('rejects a symlinked Agent.md', async () => {
    const agentsRoot = root();
    const outside = root();
    const dirPath = path.join(agentsRoot, 'agent-a');
    mkdirSync(dirPath);
    writeFileSync(path.join(outside, 'Agent.md'), '# Outside');
    symlinkSync(path.join(outside, 'Agent.md'), path.join(dirPath, 'Agent.md'));
    await expect(resolveStandaloneWorkerIdentity(item('assistant'), { id: 'agent-a', agentType: 'assistant', dirPath }, agentsRoot))
      .rejects.toThrow('缺少 Agent.md');
  });
});
