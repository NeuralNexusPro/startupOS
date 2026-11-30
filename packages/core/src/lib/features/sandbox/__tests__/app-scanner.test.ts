// @vitest-environment node

import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { listSandboxApps } from '../app-scanner';

function createFile(root: string, relativePath: string, content = '<html><body>demo</body></html>'): string {
  const filePath = path.join(root, ...relativePath.split('/'));
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

describe('Sandbox app scanner', () => {
  it('discovers global and project-scoped frontend outputs with URL-safe ids', () => {
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'originos-sandbox-apps-'));
    createFile(dataRoot, 'skills/demo/index.html');
    createFile(dataRoot, 'agents/researcher/dashboard.html');
    createFile(dataRoot, 'projects/project-1/skills/brief-builder/output/index.html');
    createFile(dataRoot, 'projects/project-2/agents/designer/artifacts/preview.html');

    const apps = listSandboxApps({ dataRoot });
    const byId = new Map(apps.map((app) => [app.id, app]));

    expect([...byId.keys()]).toEqual(expect.arrayContaining([
      'skills/demo',
      'agents/researcher/dashboard.html',
      'projects/project-1/skills/brief-builder/output',
      'projects/project-2/agents/designer/artifacts/preview.html',
    ]));
    expect(byId.get('projects/project-1/skills/brief-builder/output')).toMatchObject({
      path: 'data/projects/project-1/skills/brief-builder/output',
      name: 'output',
    });
  });

  it('sorts newest apps first without duplicating an index.html entry', () => {
    const dataRoot = mkdtempSync(path.join(tmpdir(), 'originos-sandbox-order-'));
    const older = createFile(dataRoot, 'skills/older/index.html');
    const newer = createFile(dataRoot, 'projects/project-1/output/report.html');
    const now = new Date();
    utimesSync(older, new Date(now.getTime() - 10_000), new Date(now.getTime() - 10_000));
    utimesSync(path.dirname(older), new Date(now.getTime() - 10_000), new Date(now.getTime() - 10_000));

    const apps = listSandboxApps({ dataRoot });

    expect(apps.map((app) => app.id)).toEqual([
      'projects/project-1/output/report.html',
      'skills/older',
    ]);
    expect(apps.filter((app) => app.id === 'skills/older')).toHaveLength(1);
    expect(newer).toBeTruthy();
  });
});
