// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { publishAgentCollaboration, type AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DefinitionError, definitions } from '@/services/agent-collaboration/definitions';

import { GET, PATCH, POST } from '../route';

const url = 'http://localhost/api/agent-collaborations';
const get = (query: string): Promise<Response> => GET(new Request(url + query));
const post = (body: unknown): Promise<Response> => POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: unknown): Promise<Response> => PATCH(new Request(url, { method: 'PATCH', body: JSON.stringify(body) }));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'acb-flow-'));
  vi.stubEnv('DATA_ROOT', root);
  const agent = path.join(root, 'agents', 'worker');
  await mkdir(agent, { recursive: true });
  await writeFile(path.join(agent, 'Agent.md'), '---\nagentType: assistant\n---\n');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function read(query = ''): Promise<unknown> {
  const response = await get(query);
  expect(response.status).toBe(200);
  return response.json();
}

async function save(body: unknown): Promise<AgentCollaborationDefinition> {
  const response = await post(body);
  expect(response.status).toBe(201);
  const { data }: { data: AgentCollaborationDefinition } = await response.json();
  return data;
}

it('round-trips a partial draft and its viewport through the same API as the desktop renderer', async () => {
  const editorLayout = {
    schemaVersion: 1, viewport: { x: 10, y: 20, zoom: 1.1 }, nodes: { first: { x: 110, y: -10 } },
  };
  const draft = {
    name: '草稿', goal: '', finalDeliverable: '', editorLayout,
    deliveries: [{
      id: 'first', title: '', agentId: 'agent-a', artifactName: '', criteria: [],
      dependsOn: [], requiresHitl: false, notificationConnectorIds: ['connector'],
    }],
  };
  await save(draft);
  expect(await read()).toMatchObject({ data: [{ ...draft, status: 'draft' }] });
});

const review = {
  agentId: 'worker', requiresHitl: true, approverName: '用户', notificationConnectorIds: [],
  criteria: [{ id: 'check', check: 'human', description: '与图纸一致' }],
};
const source = { ...review, id: 'source', title: '整理', artifactName: '清单', externalInputs: ['图纸'], dependsOn: [] };
const model = { ...review, id: 'model', title: '建模', artifactName: '模型', dependsOn: ['source'] };
const legacy = { id: 'flow', name: '建模', goal: '图纸建模', finalDeliverable: '模型', deliveries: [source, model] };
const batch = { mode: 'forEach', maxConcurrency: 4 };
const unsupported = { path: 'deliveries[1].execution.mode', message: '当前运行端暂不支持按需并发' };
const publish = { id: legacy.id, action: 'publish' };
const version = `?view=published&id=${legacy.id}&version=1`;

it('keeps ordinary write errors separate from field validation issues', async () => {
  const missing = await patch(publish);
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: '没有可发布的协作草稿' });
  await save(legacy);
  expect((await patch(publish)).status).toBe(200);
  const locked = await post(legacy);
  expect(locked.status).toBe(400);
  expect(await locked.json()).toEqual({ error: '已发布协作不可覆盖，请创建新版本' });
});

describe('ACB.7-C3 direct execution settings', () => {
  const invalid: [unknown, string][] = [
    [null, 'mode'], [{ mode: 'parallel' }, 'mode'],
    [{ mode: 'once', maxConcurrency: 1 }, 'maxConcurrency'],
    [{ mode: 'forEach' }, 'maxConcurrency'],
    [{ ...batch, supportsForEach: true }, 'supportsForEach'],
  ];
  for (const maxConcurrency of [null, '', '4', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    invalid.push([{ ...batch, maxConcurrency }, 'maxConcurrency']);
  }

  it.each(invalid)('rejects %j at execution.%s without overwriting the draft', async (execution, field) => {
    const original = await save(legacy);
    const response = await post({ ...legacy, deliveries: [source, { ...model, execution }] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: '交付契约校验未通过',
      issues: [{ path: `deliveries[1].execution.${field}`, message: expect.any(String) }],
    });
    expect(await read()).toEqual({ data: [original] });
  });

  it('rechecks stored settings on publish even when the request supplies valid deliveries', async () => {
    const saved = await save(legacy);
    const damaged = { ...saved, deliveries: [source, { ...model, execution: { ...batch, maxConcurrency: '4' } }] };
    await writeFile(path.join(root, 'agent-collaborations', 'flow.json'), JSON.stringify(damaged));
    const response = await patch({ ...publish, deliveries: legacy.deliveries });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: '交付契约校验未通过',
      issues: [{ path: 'deliveries[1].execution.maxConcurrency', message: expect.any(String) }],
    });
    expect((await get(version)).status).toBe(404);
  });

  it.each([{ dependsOn: [] }, { dependsOn: ['source', 'other'] }])(
    'saves an unfinished draft but rejects publication with sources $dependsOn', async ({ dependsOn }) => {
      const deliveries = [source, { ...model, execution: batch, dependsOn }, { ...source, id: 'other' }];
      const saved = await save({ ...legacy, deliveries });
      expect(saved.deliveries).toEqual(deliveries);
      const response = await patch(publish);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: '交付契约校验未通过',
        issues: expect.arrayContaining([
          { path: 'deliveries[1].dependsOn', message: '请为按需并发节点连接一个清单来源' },
          unsupported,
        ]),
      });
      expect((await get(version)).status).toBe(404);
    },
  );
});

it('ACB.7-C6 ignores forged host capabilities and allows correction to a legacy draft', async () => {
  const forged = { supportsForEach: true, capabilities: { supportsForEach: true } };
  const deliveries = [source, { ...model, execution: batch }];
  const saved = await save({ ...legacy, status: 'published', ...forged, deliveries });
  expect(saved.status).toBe('draft');
  expect(saved.deliveries).toEqual(deliveries);
  expect(saved).not.toHaveProperty('supportsForEach');
  expect(saved).not.toHaveProperty('capabilities');

  const response = await patch({ ...publish, ...forged });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: '交付契约校验未通过',
    issues: [unsupported],
  });
  expect((await get(version)).status).toBe(404);
  expect(await read()).toEqual({ data: [saved] });

  const corrected = await save(legacy);
  expect(corrected.deliveries).toEqual(legacy.deliveries);
  const published = await patch(publish);
  expect(published.status).toBe(200);
  const snapshot = await published.json();
  expect(snapshot).toMatchObject({ data: { ...legacy, status: 'published', version: 1 } });
  expect(await read(version)).toEqual(snapshot);
});

it('ACB.7-C6 exposes only host capabilities and keeps unsupported snapshots readable but unlaunchable', async () => {
  const capabilities = await get('?view=capabilities');
  expect(capabilities.status).toBe(200);
  expect(capabilities.headers.get('cache-control')).toContain('no-store');
  expect(await capabilities.json()).toEqual({ data: { supportsForEach: false } });
  for (const view of ['capabilities', 'launchable']) {
    expect((await get(`?view=${view}&supportsForEach=true`)).status).toBe(400);
  }

  await save(legacy);
  expect((await patch(publish)).status).toBe(200);
  expect((await patch({ ...publish, action: 'revise' })).status).toBe(200);
  const deliveries = [source, { ...model, execution: batch, capabilities: { supportsForEach: true } }];
  const draft = await save({ ...legacy, deliveries });
  expect(draft.deliveries[1]).toEqual({ ...model, execution: batch });
  const forged = await PATCH(new Request(`${url}?supportsForEach=true`, {
    method: 'PATCH', body: JSON.stringify({ ...publish, capabilities: { supportsForEach: true } }),
  }));
  expect(forged.status).toBe(400);
  expect(await forged.json()).toMatchObject({ issues: [unsupported] });

  // Simulate a newer snapshot from a different host that can run per-item deliveries.
  const newer = await publishAgentCollaboration(legacy.id, root, undefined, { supportsForEach: true });
  expect(newer.version).toBe(2);
  expect(await read(`?view=published&id=${legacy.id}&version=2`)).toEqual({ data: newer });
  expect(await read('?view=launchable')).toMatchObject({ data: [{ id: legacy.id, version: 1 }] });
});

it('ACB.7-C3/C6 passes execution and field issues through the service and accepts corrected submissions', async () => {
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const request = new Request(new URL(input, url), init);
    if (request.method === 'POST') {return POST(request);}
    if (request.method === 'PATCH') {return PATCH(request);}
    return GET(request);
  });
  const { signal } = new AbortController();
  await expect(definitions.capabilities(signal)).resolves.toEqual({ supportsForEach: false });
  const draft = await save(legacy);
  const delivery = draft.deliveries[1]!;
  delivery.execution = { mode: 'forEach', maxConcurrency: 0 };
  const invalid = definitions.save(draft);
  await expect(invalid).rejects.toBeInstanceOf(DefinitionError);
  await expect(invalid).rejects.toMatchObject({
    issues: [{ path: 'deliveries[1].execution.maxConcurrency', message: expect.any(String) }],
  });

  delivery.execution.maxConcurrency = 4;
  delivery.dependsOn = [];
  await definitions.save(draft);
  await expect(definitions.version(draft.id, 'publish')).rejects.toMatchObject({
    issues: expect.arrayContaining([
      { path: 'deliveries[1].dependsOn', message: '请为按需并发节点连接一个清单来源' },
      unsupported,
    ]),
  });

  delivery.dependsOn = ['source'];
  const saved = await definitions.save(draft);
  expect(saved.deliveries).toEqual([source, { ...model, execution: batch }]);
  await expect(definitions.version(draft.id, 'publish')).rejects.toMatchObject({ issues: [unsupported] });
  await expect(definitions.list(signal)).resolves.toEqual([saved]);
  delivery.execution = { mode: 'once' };
  await definitions.save(draft);
  await expect(definitions.version(draft.id, 'publish')).resolves.toMatchObject({
    status: 'published', deliveries: [source, { ...model, execution: { mode: 'once' } }],
  });
});
