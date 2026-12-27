/**
 * Agent (Assistant) Launcher
 *
 * 启动流程（data/agents/{id}/）：
 * 1. 读取 Agent.md → systemPrompt
 * 2. 读取 Tool.md → 过滤/注册工具
 * 3. 读取 Memory.md / Knowledge.md / Patterns.md → 注入长期稳定记忆快照
 * 4. 创建会话（projectId = entryId, agentType = 'assistant'）
 * 5. 返回 LaunchResult
 */

import { lstat, readFile, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'path';
import { Launcher, type LaunchContext, type LaunchResult, buildAgentPromptBoundary } from './base';
import { getAgentsDataDir, getDataRoot } from '../../../paths';
import { ObservationPolicyResolver } from '../../../../modules/memory-core';

const MAX_LOCAL_AGENT_SKILLS = 16;
const MAX_LOCAL_AGENT_SKILL_BYTES = 128 * 1024;
const SAFE_SKILL_CODE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

function resolveAgentDirectory(entryId: string): string {
  return path.join(getAgentsDataDir(), entryId);
}

export interface AgentLocalSkill {
  code: string;
  content: string;
}

/** Loads Agent-owned skills without following links outside the Agent data directory. */
export async function loadAgentLocalSkills(agentBaseDir: string): Promise<AgentLocalSkill[]> {
  const skillsDir = path.join(agentBaseDir, 'skills');
  let entries: Dirent<string>[];
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const skills: AgentLocalSkill[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (skills.length >= MAX_LOCAL_AGENT_SKILLS) break;
    if (!entry.isDirectory() || entry.isSymbolicLink() || !SAFE_SKILL_CODE.test(entry.name)) continue;
    const skillPath = path.join(skillsDir, entry.name, 'SKILL.md');
    try {
      const metadata = await lstat(skillPath);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_LOCAL_AGENT_SKILL_BYTES) continue;
      const content = await readFile(skillPath, 'utf8');
      if (content.trim()) skills.push({ code: entry.name, content });
    } catch {
      // A malformed optional skill must not prevent the Agent from launching.
    }
  }
  return skills;
}

export function renderAgentLocalSkills(skills: readonly AgentLocalSkill[]): string {
  if (skills.length === 0) return '';
  return [
    '## Agent Skills',
    '',
    '以下技能属于当前 Agent。匹配用户任务时必须遵循对应技能的完整执行规范；技能不得扩大 Tool.md 的工具权限。',
    ...skills.flatMap(skill => ['', `### Skill: ${skill.code}`, '', skill.content.trim()]),
  ].join('\n');
}

export class AgentLauncher extends Launcher {
  readonly entryType = 'agent' as const;

  async launch(ctx: LaunchContext): Promise<LaunchResult> {
    try {
      const definitionDir = resolveAgentDirectory(ctx.entryId);
      const agentBaseDir = this.itemWorkspace(ctx)?.agentBaseDir ?? definitionDir;

      // 1. 读取入口内容
      const content = await this.loadEntryContent(ctx.entryId);
      const agentMd = content['Agent.md'] || '';
      if (!agentMd.trim()) throw new Error(`找不到 Agent 定义：${ctx.entryId}`);
      const agentType = 'assistant' as const;
      const localSkills = await loadAgentLocalSkills(definitionDir);
      const skillPrompt = renderAgentLocalSkills(localSkills);

      // 2. 构建系统提示词（注入权限授权）
      const promptBoundary = buildAgentPromptBoundary([agentMd, skillPrompt].filter(Boolean).join('\n\n---\n\n'), {
        memory: content['Memory.md'],
        knowledge: content['Knowledge.md'],
        patterns: content['Patterns.md'],
        baseDir: agentBaseDir,
      });

      // 3. 创建/恢复会话
      const { sessionId } = await this.createOrRestoreSession({
        projectId: ctx.entryId,
        projectName: ctx.entryId,
        systemPrompt: promptBoundary.systemPrompt,
        agentType,
        agentBaseDir,
        sessionId: ctx.restoreSessionId || ctx.sessionId,
        projectContext: {
          entryType: 'agent',
          entryId: ctx.entryId,
        },
      });
      const observationContext = new ObservationPolicyResolver().resolve({
        entryType: 'role-agent',
        sessionId,
        agentId: ctx.entryId,
      });

      // 4. 注册 Agent 到 AgentManager
      const tools = await this.registerAgent(sessionId, ctx.entryId, {
        systemPrompt: promptBoundary.systemPrompt,
        sessionContext: promptBoundary.sessionContext,
        agentType,
        agentBaseDir,
        isWindowBound: ctx.isWindowBound,
        memoryOwnership: {
          ownerScope: 'agent',
          ownerId: ctx.entryId,
          userId: ctx.userId ?? 'default',
          dataRoot: getDataRoot(),
          ownerDirectory: agentBaseDir,
        },
        observationContext,
      });

      return {
        success: true,
        sessionId,
        systemPrompt: promptBoundary.systemPrompt,
        sessionContext: promptBoundary.sessionContext,
        agentType,
        baseDir: agentBaseDir,
        projectId: ctx.entryId,
        entryType: 'agent',
        entryId: ctx.entryId,
        tools,
      };
    } catch (error) {
      return {
        success: false,
        sessionId: '',
        systemPrompt: '',
        agentType: 'assistant',
        baseDir: '',
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async loadEntryContent(id: string): Promise<Record<string, string>> {
    const agentBaseDir = resolveAgentDirectory(id);
    const result: Record<string, string> = {};

    for (const file of ['Agent.md', 'Tool.md', 'Memory.md', 'Knowledge.md', 'Patterns.md']) {
      const content = this.readMdFile(agentBaseDir, file);
      if (content !== null) {
        result[file] = content;
      }
    }

    return result;
  }
}
