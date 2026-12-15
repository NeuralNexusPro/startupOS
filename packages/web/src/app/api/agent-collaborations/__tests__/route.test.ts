// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

import { GET, POST } from '../route';

it('round-trips a partial draft and its viewport through the same API as the desktop renderer', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acb-flow-'));
  vi.stubEnv('DATA_ROOT', root);
  try {
    const url = 'http://localhost/api/agent-collaborations';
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
    const saved = await POST(new Request(url, { method: 'POST', body: JSON.stringify(draft) }));
    expect(saved.status).toBe(201);
    const reopened = await GET(new Request(url));
    expect(await reopened.json()).toMatchObject({ data: [{ ...draft, status: 'draft' }] });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
