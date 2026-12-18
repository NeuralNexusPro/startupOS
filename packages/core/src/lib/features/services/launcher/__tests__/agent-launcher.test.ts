import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AgentLauncher, loadAgentLocalSkills, renderAgentLocalSkills } from '../agent';

describe('AgentLauncher local skills', () => {
  it('rejects missing Agent assets without depending on a frontend registry', async () => {
    const launcher = new AgentLauncher();
    vi.spyOn(launcher, 'loadEntryContent').mockResolvedValue({});
    const result = await launcher.launch({ entryId: 'missing-agent', entryType: 'agent' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('找不到 Agent 定义：missing-agent');
  });
  it('loads regular skills stored below the Agent directory in stable order', async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), 'originos-agent-skills-'));
    await mkdir(path.join(agentDir, 'skills', 'second'), { recursive: true });
    await mkdir(path.join(agentDir, 'skills', 'first'), { recursive: true });
    await writeFile(path.join(agentDir, 'skills', 'second', 'SKILL.md'), '---\nname: second\ndescription: second skill\n---\n\n# Second');
    await writeFile(path.join(agentDir, 'skills', 'first', 'SKILL.md'), '---\nname: first\ndescription: first skill\n---\n\n# First');

    const skills = await loadAgentLocalSkills(agentDir);

    expect(skills.map(skill => skill.code)).toEqual(['first', 'second']);
    expect(renderAgentLocalSkills(skills)).toContain('## Agent Skills');
    expect(renderAgentLocalSkills(skills)).toContain('### Skill: first');
    expect(renderAgentLocalSkills(skills)).toContain('# Second');
  });

  it('ignores symlinks and unsafe skill directory names', async () => {
    const agentDir = await mkdtemp(path.join(os.tmpdir(), 'originos-agent-skills-'));
    const external = await mkdtemp(path.join(os.tmpdir(), 'originos-external-skill-'));
    await writeFile(path.join(external, 'SKILL.md'), 'external');
    await mkdir(path.join(agentDir, 'skills'), { recursive: true });
    try {
      await symlink(external, path.join(agentDir, 'skills', 'linked'), 'dir');
    } catch (error) {
      // Windows CI commonly runs without Developer Mode/symlink privileges.
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    await mkdir(path.join(agentDir, 'skills', 'Unsafe Name'), { recursive: true });
    await writeFile(path.join(agentDir, 'skills', 'Unsafe Name', 'SKILL.md'), 'unsafe');

    expect(await loadAgentLocalSkills(agentDir)).toEqual([]);
  });
});
