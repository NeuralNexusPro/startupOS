/**
 * Launcher 基类与通用接口
 *
 * 定义 4 种入口类型的统一启动协议：
 * - Project: 带本体知识图谱的知识来源
 * - Agent (Assistant): 消化本体后内化为指令的智能体
 * - Role Agent: 具有专业角色背景和生命周期的智能体
 * - Skill: 符合 Anthropic Agent Skills 标准的可复用工作流
 */

import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { agentSessionService } from '../../agent/server/index';
import {
  agentManager,
  type AgentMemoryOwnership,
} from '../../agent/server/index';
import { loadToolConfig } from '../../../../lib/integrations/pi-agent/tool-config-loader';
import type { RuntimeLLMConfig } from '../../../../lib/integrations/pi-agent/llm-config';
import { appendGlobalUserPreferencesPrompt } from '../../../../lib/integrations/pi-agent/user-preferences';
import { buildAgentSessionContext, createAgentPromptBoundary, type AgentPromptBoundary } from '../../../../lib/integrations/pi-agent/prompt-boundary';
import { readUserConfigWithProductDefaults, userLLMConfigToRuntimeLLMConfig } from '../../user-config';
import type { CreateSessionRequest } from '../../../../types/agent';
import type { ObservationContext } from '../../../../modules/memory-core';

// ============ 通用接口 ============

import type { EntryType } from '../../../../types/agent-entry';
export type { EntryType } from '../../../../types/agent-entry';

// ============ Agent 权限授权提示词 ============

import { AGENT_PERMISSION_PROMPT } from '../../../shared/agent-permissions';
export { AGENT_PERMISSION_PROMPT } from '../../../shared/agent-permissions';

/**
 * 构建 Agent 系统提示词，注入权限授权段落
 */
export function buildAgentSystemPrompt(
  baseContent: string,
  options?: {
    memory?: string;
    knowledge?: string;
    patterns?: string;
    role?: string;
    taste?: string;
    baseDir?: string;
  },
): string {
  const boundary = buildAgentPromptBoundary(baseContent, options);
  return [boundary.systemPrompt, boundary.sessionContext].filter(Boolean).join('\n\n---\n\n');
}

export function buildAgentPromptBoundary(
  baseContent: string,
  options?: {
    memory?: string;
    knowledge?: string;
    patterns?: string;
    role?: string;
    taste?: string;
    baseDir?: string;
    additionalSessionContext?: string;
  },
): AgentPromptBoundary {
  const lines: string[] = [];

  // 基础内容（Agent.md）
  if (baseContent) {
    lines.push(baseContent);
  }

  // 注入风格偏好
  if (options?.taste) {
    lines.push('\n## 风格偏好\n\n' + options.taste);
  }

  // 注入权限授权
  lines.push(AGENT_PERMISSION_PROMPT);

  return createAgentPromptBoundary(
    appendGlobalUserPreferencesPrompt(lines.join('\n')),
    buildAgentSessionContext(options),
  );
}

export interface LaunchContext {
  /** 入口唯一标识（agent id, project id, skill code 等） */
  entryId: string;
  /** 入口类型 */
  entryType: EntryType;
  /** 会话 ID（可选，不传则自动生成） */
  sessionId?: string;
  /** 前端传入的可选会话 ID（用于恢复已有会话） */
  restoreSessionId?: string;
  /** 覆盖默认的 agentBaseDir（如 skill 运行在项目目录下） */
  agentBaseDir?: string;
  /** 覆盖默认的 projectId（如 skill 运行在项目上下文中） */
  projectId?: string;
  /** 是否绑定窗口生命周期（窗口关闭时销毁 agent，不参与 idle cleanup） */
  isWindowBound?: boolean;
  /** 用户配置的 LLM 参数（覆盖环境变量默认值） */
  llmConfig?: RuntimeLLMConfig;
  /** 当前用户的稳定标识；未提供时使用本地单用户默认值。 */
  userId?: string;
  /** 仅由调用方显式传递；Skill 不得从工作目录或 projectId 猜测认知归属。 */
  cognitionOwner?: { kind: 'project' | 'role-agent'; id: string };
}

export interface LaunchResult {
  success: boolean;
  sessionId: string;
  systemPrompt: string;
  sessionContext?: string;
  agentType: string;
  baseDir: string;
  projectId?: string;
  entryType?: EntryType;
  entryId?: string;
  tools?: string[];
  error?: string;
}

/**
 * Launcher 抽象基类
 * 每种入口类型实现自己的加载和启动逻辑
 */
export abstract class Launcher {
  abstract readonly entryType: EntryType;

  /**
   * 启动入口：读取配置 → 构建提示词 → 创建/恢复会话 → 注册 Agent
   */
  abstract launch(ctx: LaunchContext): Promise<LaunchResult>;

  protected itemWorkspace(ctx: Pick<LaunchContext, 'sessionId'>) {
    // Ordinary launcher adapters do not need to implement item reservations.
    return ctx.sessionId ? agentManager.initializingItemWorkspace?.(ctx.sessionId) : undefined;
  }

  /**
   * 读取入口内容（Agent.md, SKILL.md, 本体文件等）
   * 返回 key-value 对，key 为文件名（不含扩展名），value 为文件内容
   */
  abstract loadEntryContent(id: string): Promise<Record<string, string>>;

  /**
   * 通用：读取指定目录下的 .md 文件
   */
  protected readMdFile(dir: string, fileName: string): string | null {
    const filePath = path.join(dir, fileName);
    if (!existsSync(filePath)) return null;
    try {
      return readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }
  }

  /**
   * 通用：创建或恢复会话
   * 自动注入 projectContext.currentPath = agentBaseDir，确保工具工作目录统一由创建方管理
   */
  protected async createOrRestoreSession(
    params: CreateSessionRequest & { agentType: string; agentBaseDir?: string; llmConfig?: LaunchContext['llmConfig'] },
  ): Promise<{ sessionId: string; isNew: boolean }> {
    params.llmConfig = this.resolveLLMConfig(params.llmConfig);
    const item = this.itemWorkspace(params);
    if (item) {
      // Always create. A persisted Worker session is history, never a fresh execution grant.
      params.projectContext = { ...params.projectContext, userId: item.userId };
      const session = await agentSessionService.createSession(params);
      return { sessionId: session.sessionId, isNew: true };
    }
    // 自动设置工作目录，确保工具使用正确的当前路径
    if (params.agentBaseDir) {
      params.projectContext = {
        ...params.projectContext,
        currentPath: params.agentBaseDir,
      };
    }

    // 如果提供了 restoreSessionId，尝试恢复
    if (params.sessionId) {
      const existing = await agentSessionService.getSession(
        params.sessionId,
        params.projectId,
      );
      if (existing) {
        if ('itemWorker' in existing) throw new Error('Worker history is read-only');
        return { sessionId: existing.sessionId, isNew: false };
      }
    }

    const session = await agentSessionService.createSession(params);
    return { sessionId: session.sessionId, isNew: true };
  }

  /**
   * 通用：注册 Agent 实例到 AgentManager
   */
  protected async registerAgent(
    sessionId: string,
    projectId: string,
    options: {
      systemPrompt?: string;
      sessionContext?: string;
      agentType?: string;
      toolScopes?: readonly string[];
      agentBaseDir?: string;
      isWindowBound?: boolean;
      llmConfig?: LaunchContext['llmConfig'];
      memoryOwnership?: AgentMemoryOwnership;
      observationContext?: ObservationContext;
    },
  ): Promise<string[]> {
    await agentManager.getOrCreateAgent(sessionId, projectId, {
      systemPrompt: options.systemPrompt,
      sessionContext: options.sessionContext,
      agentType: options.agentType,
      toolScopes: options.toolScopes,
      agentBaseDir: options.agentBaseDir,
      isWindowBound: options.isWindowBound,
      llmConfig: this.resolveLLMConfig(options.llmConfig),
      memoryOwnership: options.memoryOwnership,
      observationContext: options.observationContext,
    });

    // Agent is created with tools already registered via AgentManager.getOrCreateAgent
    // Tools are filtered by Tool.md config inside the AgentManager
    return [];
  }

  private resolveLLMConfig(config?: RuntimeLLMConfig): RuntimeLLMConfig | undefined {
    return config ?? userLLMConfigToRuntimeLLMConfig(readUserConfigWithProductDefaults().llm);
  }

  /**
   * 通用：加载 Tool.md 并获取已启用的工具列表
   */
  protected getEnabledToolNames(baseDir: string): string[] {
    const config = loadToolConfig(baseDir);
    if (!config?.disabledTools?.length) return [];
    return config.disabledTools;
  }
}
