import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

it('excludes old collaboration aliases before paging but keeps same-name projects and source files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'acb-projects-'));
  vi.stubEnv('DATA_ROOT', root);
  try {
    const { projectService } = await import('../project-service-real');
    const directory = path.join(root, 'projects');
    const alias = path.join(directory, 'legacy', 'project.json');
    await mkdir(path.dirname(alias), { recursive: true });
    const old = { id: 'legacy', name: '写作', type: 'agent-collaboration', lastModified: 3 };
    await writeFile(alias, JSON.stringify(old));
    await writeFile(path.join(directory, 'flat.json'), JSON.stringify({ ...old, id: 'flat' }));
    await writeFile(path.join(directory, 'real.json'), JSON.stringify({ ...old, id: 'real', type: 'generic', lastModified: 1 }));
    expect(await projectService.listProjects({ limit: 1 })).toMatchObject([{ id: 'real', name: '写作' }]);
    expect(await projectService.listProjects({ page: 2, limit: 1 })).toEqual([]);
    await expect(projectService.createProject({ name: '写作', domain: '写作', type: 'agent-collaboration' })).rejects.toThrow('协作');
    expect(await readFile(alias, 'utf8')).toBe(JSON.stringify(old));
    expect((await readdir(directory)).sort()).toEqual(['flat.json', 'legacy', 'real.json']);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
