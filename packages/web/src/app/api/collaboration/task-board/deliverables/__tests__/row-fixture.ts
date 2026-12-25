import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { agentManager } from '@originos/core/lib/features/agent/server';
import {
  getAgentCollaborationRunDirectory, publishAgentCollaboration, saveAgentCollaboration,
} from '@originos/core/lib/features/agent-collaboration';
import {
  StandaloneItemCapacity, type StandaloneBatchToolParameters, type StandaloneDeliverablesQuery, type StandaloneItemToolParameters,
  type StandaloneRunExecutionPorts, type StandaloneRunLedger, type StandaloneWorkerResult,
} from '@originos/core/modules/collaboration-runtime/facade';
import { Agent, type AgentEvent, type AgentTool, type AgentToolResult } from '@originos/pi-agent-adapter';
import { Type } from '@sinclair/typebox';
import { expect, vi } from 'vitest';

import {
  boardStore, launchBoardRun, registerWebBoardHost, type WebBoardHostOptions,
} from '@/services/agent-collaboration/board-host';

import type { AssistantMessageEventStream } from '@originos/pi-agent-adapter/ai';

const userId = 'default';
const toolName = 'drawings';
const content = Buffer.from([0, 255, 1]);
const capabilities = { supportsForEach: true };

async function execute(_id: string, raw: unknown): Promise<AgentToolResult<unknown>> {
  const params = raw as StandaloneBatchToolParameters | StandaloneItemToolParameters;
  const { source } = params;
  if (params.mode === 'manifest-only') {
    const manifest = { schemaVersion: 1, batchId: params.batchId, entries: params.inputs, exclusions: [] };
    return { content: [], details: { source, manifest } };
  }
  const output = await params.writeOutput('model.glb', params.readInput());
  return { content: [], details: { source, input: params.input, outputs: [output] } };
}

export function boardOptions(root: string): WebBoardHostOptions {
  return {
    capabilities, onError: vi.fn(), isolatedItemTool: execute, capacity: new StandaloneItemCapacity(1),
    recordItemCompletion: vi.fn(async () => undefined),
    dependencies: {
      inspectStandaloneItemRecovery: async ({ attempt, ownerId }) => ({ state: 'unknown', attempt, ownerId }),
      standaloneItemHost: {
        userId, toolName, isIsolatedTool: fn => fn === execute,
        authorize: async scope => ({ scope, inputRoot: root, relativePath: 'input', inputBytes: content.length }),
      },
      standaloneBatchHost: {
        userId, toolName, authorize: async scope => ({
          scope, batchId: 'PRIVATE_BATCH', input: { kind: 'directory', ref: 'PRIVATE_GRANT' },
          listInputs: async () => [{
            inputRef: 'source', displayName: 'item.dwg', digest: createHash('sha256').update(content).digest('hex'),
          }],
        }),
      },
    },
  };
}

function summaryPorts(dir: string, report: string): StandaloneRunExecutionPorts {
  return {
    resolveIdentity: async item => ({ entryId: item.assignedAgentId, entryType: 'agent', agentBaseDir: dir }),
    worker: {
      async execute({ item, onSessionStarted, upstreamArtifacts, artifactRoot }): Promise<StandaloneWorkerResult> {
        const sessionId = item.workerAttempts!.at(-1)!.expectedSessionId;
        await onSessionStarted!(sessionId);
        const collection = upstreamArtifacts[0]!.collection!;
        await collection.recheck();
        expect(collection.manifest.items).toHaveLength(1);
        await writeFile(path.join(artifactRoot, item.artifactPath!), report);
        return { sessionId, evidenceText: '汇总完成' };
      },
    },
  };
}

// The original row fixture ends at its parent. Add a real collection consumer only for summary tests.
async function submitBatch(root: string, report?: string): Promise<StandaloneRunLedger> {
  const agentId = 'worker';
  const definitionId = `rows-${randomUUID()}`;
  const deliveries = report ? ['list', 'model', 'report'] : ['list', 'model'];
  const dir = path.join(root, 'agents', agentId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'Agent.md'), '---\nagentType: assistant\n---\n');
  await writeFile(path.join(root, 'input'), content);
  await saveAgentCollaboration({
    id: definitionId, name: '制图', goal: '建模', finalDeliverable: report ? '汇总' : '模型', status: 'draft',
    deliveries: deliveries.map((id, i, ids) => ({
      id, agentId, title: id, artifactName: id, externalInputs: i ? [] : ['图纸'], requiresHitl: false,
      dependsOn: i ? [ids[i - 1]!] : [], notificationConnectorIds: [], artifactPath: `output/${id}.json`,
      criteria: [{ id: 'check', check: 'artifact_exists' as const, description: '检查产物' }],
      ...(id === 'model' ? { execution: { mode: 'forEach' as const, maxConcurrency: 1 } } : {}),
      ...(id === 'report' ? { artifactPath: 'output/report.html', artifactDisplay: 'html' as const } : {}),
    })),
  }, root);
  await publishAgentCollaboration(definitionId, root, new Set([agentId]), capabilities);
  type Session = NonNullable<ReturnType<typeof agentManager.getAgent>>;
  const sessions = new Map<string, Session>();
  vi.spyOn(agentManager, 'getAgent').mockImplementation(id => sessions.get(id) ?? null);
  vi.spyOn(agentManager, 'getOrCreateAgent').mockImplementation(async sessionId => {
    const tool = { name: toolName, label: toolName, description: '', parameters: Type.Object({}), execute };
    const pi = new Agent({
      sessionId, initialState: { tools: [tool] },
      streamFn: (): AssistantMessageEventStream => ({
        async *[Symbol.asyncIterator]() { yield { type: 'done' }; },
        result: async () => ({
          role: 'assistant', stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'call', name: toolName, arguments: {} }],
        }),
      } as unknown as AssistantMessageEventStream),
    });
    const session = {
      getSessionState: async () => ({ sessionId, messages: pi.state.messages }),
      getTools: () => pi.state.tools, setTools: (tools: AgentTool[]) => { pi.state.tools = tools; },
      isBusy: () => pi.state.isStreaming, subscribe: (fn: (event: AgentEvent) => void) => pi.subscribe(fn),
      prompt: (prompt: string) => pi.prompt(prompt),
    } as unknown as Session;
    sessions.set(sessionId, session);
    return session;
  });
  const options = boardOptions(root);
  const registration = registerWebBoardHost({ ...options, ports: report ? summaryPorts(dir, report) : undefined });
  try {
    const { ledger: { runId } } = await launchBoardRun({
      definitionId, requestId: randomUUID(), version: 1, message: 'PRIVATE_MESSAGE',
    }, userId);
    await registration.drain();
    expect(options.onError).not.toHaveBeenCalled();
    const ledger = await boardStore(root).inspectStandaloneRun(definitionId, runId);
    expect(ledger.status).toBe('completed');
    return ledger;
  } finally { registration.close(); }
}

export async function submitRow(root: string): Promise<{
  query: StandaloneDeliverablesQuery; content: Buffer; ledger: string;
}> {
  const { scope: { definitionId }, runId, workItems } = await submitBatch(root);
  const parent = workItems[1]!;
  const row = parent.batch!.items[0]!;
  expect(row.status).toBe('submitted');
  return {
    query: { definitionId, runId, workItemId: parent.id, itemId: row.itemId }, content,
    ledger: path.join(getAgentCollaborationRunDirectory(definitionId, runId, root), 'ledger.json'),
  };
}

export async function submitSummary(root: string): Promise<{
  summary: StandaloneDeliverablesQuery; report: string; ledger: string; target: string;
}> {
  const report = '<!doctype html><html><body>已核验一份模型</body></html>';
  const { scope: { definitionId }, runId, workItems } = await submitBatch(root, report);
  const directory = getAgentCollaborationRunDirectory(definitionId, runId, root);
  const summary = workItems[2]!;
  return {
    summary: { definitionId, runId, workItemId: summary.id }, report,
    target: path.join(directory, 'artifacts', summary.artifactPath!), ledger: path.join(directory, 'ledger.json'),
  };
}
