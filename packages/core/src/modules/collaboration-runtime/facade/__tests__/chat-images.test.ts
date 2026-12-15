// @vitest-environment node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collaborationImageRoot, persistCollaborationRunImages, readCollaborationRunImages } from '../chat-images';
import { sendMessageToSupervisor, setStartDag } from '../hitl-dispatcher';
import { sessions, eventStores, takeSessionMessages } from '../session-store';
import { updateUserConfig } from '../../../../lib/features/user-config';
import type { CollaborationSession } from '../../session/types';
import { FsEventStore } from '../../session/fs-event-store';
import { AgentManagerContractRuntime } from '../../../../lib/features/project/composition/contract-artifact-runtime';
import type { ProjectContractRuntimeHostCapabilities } from '../../../../lib/features/project/composition/contract-runtime-types';
import type { ContractBoundRuntimeRequest } from '../../../../lib/features/agent/server/contract-bound-worker';
let root: string;
let previous: string | undefined;
const image = { path: 'image.png', mimeType: 'image/png' as const };
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
let session: CollaborationSession;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'os24-collab-'));
  previous = process.env['DATA_ROOT']; process.env['DATA_ROOT'] = root;
  sessions.clear(); eventStores.clear(); takeSessionMessages('s');
  session = { id: 's', projectId: 'p', status: 'greeting', createdAt: '2026-12-10', updatedAt: '2026-12-10', config: { llmConfig: { provider: 'openai-compatible', model: 'vision' } } };
  sessions.set('s', session);
  eventStores.set('s', new FsEventStore(path.join(root, 'events')));
  const uploadRoot = collaborationImageRoot('p', 's');
  await fs.mkdir(uploadRoot, { recursive: true }); await fs.writeFile(path.join(uploadRoot, image.path), bytes);
  updateUserConfig({ llm: { provider: 'openai-compatible', model: 'vision', supportsVision: true } });
});
afterEach(async () => { setStartDag(null as never); sessions.clear(); eventStores.clear(); takeSessionMessages('s'); if (previous === undefined) delete process.env['DATA_ROOT']; else process.env['DATA_ROOT'] = previous; await fs.rm(root, { recursive: true, force: true }); });

it('validates image-only collaboration input before starting a run and stores typed references', async () => {
  const start = vi.fn(async () => ({ status: 'running', result: null })); setStartDag(start);
  await expect(sendMessageToSupervisor('s', '', undefined, undefined, 'auto', [image])).resolves.toEqual({ success: true });
  expect(session.inputImages).toEqual([image]); expect(start).toHaveBeenCalledOnce();
  updateUserConfig({ llm: { supportsVision: false } });
  await expect(sendMessageToSupervisor('s', 'again', undefined, undefined, 'auto', [image])).rejects.toMatchObject({ code: 'VISION_NOT_SUPPORTED' });
  expect(start).toHaveBeenCalledOnce();
});

it('freezes run image ownership and never uses another session upload root', async () => {
  session.inputImages = [image];
  await persistCollaborationRunImages(session, 'run-1');
  const input = await readCollaborationRunImages('p', 'run-1');
  expect(input).toMatchObject({ root: collaborationImageRoot('p', 's'), images: [image] });
  expect(await readCollaborationRunImages('other', 'run-1')).toBeUndefined();
  expect(await readCollaborationRunImages('p', 'run-2')).toBeUndefined();
});

it('delivers frozen image references and actual session model to a formal Skill worker', async () => {
  session.inputImages = [image]; await persistCollaborationRunImages(session, 'run-1');
  await fs.mkdir(path.join(root, 'projects/p/skills/reader'), { recursive: true });
  const agent = { abort: vi.fn(), setChatImageRoot: vi.fn(), prompt: vi.fn(async () => undefined), getSessionState: vi.fn(async () => ({ messages: [{ role: 'assistant', content: '{"result":"success","summary":"read"}' }] })) };
  const agents = { getOrCreateAgent: vi.fn(async () => agent), removeAgent: vi.fn() };
  const runtime = new AgentManagerContractRuntime(root, agents as unknown as ProjectContractRuntimeHostCapabilities['agents']);
  const request = { executionKey: 'execution-1', idempotencyKey: 'id-1', requestId: 'request-1', payloadHash: 'hash', runId: 'run-1', workItemId: 'item-1', attemptId: 'attempt-1', leaseEpoch: 1, parentTaskId: 'task-1', parentStepId: 'step-1', projectId: 'p', contractId: 'contract-1', contractHash: 'hash', designNodeId: 'reader', target: { kind: 'skill', targetId: 'reader', contract: { skillId: 'reader', ontology: { ontologyId: 'o', ontologyVersion: '1' }, inputs: [], outputs: [], actions: [], permissions: [] } }, semanticContext: {}, requiredPermissions: [], inputRefs: { all: [], artifactRefs: [], factRefs: [], unresolvedRefs: [] }, expectedOutputRefs: [] } as unknown as ContractBoundRuntimeRequest;
  await runtime.execute(request, new AbortController().signal);
  expect(agents.getOrCreateAgent).toHaveBeenCalledWith('execution-1', 'p', expect.objectContaining({ llmConfig: session.config.llmConfig }));
  expect(agent.setChatImageRoot).toHaveBeenCalledWith(collaborationImageRoot('p', 's'));
  expect(agent.prompt).toHaveBeenCalledWith(expect.any(String), [image], { completionPolicy: 'task_runtime' });
});
