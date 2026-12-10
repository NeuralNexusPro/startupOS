'use client';
import type { ChatImageReference } from '@originos/core/types/chat-image';

import { useState, useEffect, useMemo, useRef } from 'react';
import { Loader2, Sparkles, Network, MessageSquare, FolderOpen } from 'lucide-react';
import { initializeSolution, listSolutions, getSolution } from '@originos/core/lib/integrations/electron/services/project';
import { CUIDialogPanel } from '@/components/interview/CUIDialogPanel';
import { SolutionGraphView } from './TopologyGraph';
import type { TopologyAgent, TopologySkill } from './solution-topology';
import { SolutionList } from './SolutionList';
import { WorkspaceWindow } from '@/components/os/workspace';
import { usePiAgent } from '@originos/core/lib/integrations/pi-agent/client-hooks';
import { normalizeRuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/client';
import { useSettingsStore, useSessionVision } from '@/store/settingsStore';
import { AppWindowManager } from '@/services/AppWindowManager';
import { SolutionContractPublishingContainer } from './SolutionContractPublishingContainer';
import { SolutionOutputAcceptancePanel } from './SolutionOutputAcceptancePanel';

import type { SolutionDesignStatus } from '@originos/core/lib/features/solution';

interface Message {
  images?: ChatImageReference[];
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  isStreaming?: boolean;
}

interface SolutionManifest {
  solutionId: string;
  solutionVersion: string;
  status: SolutionDesignStatus;
  modelingDimension: 'task' | 'role';
  businessGoal: string;
  agents: TopologyAgent[];
  skills?: TopologySkill[];
  topologyViews?: unknown;
}

interface SolutionDesignProps {
  projectId: string;
  projectName: string;
  ontologyId?: string;
  onCancel?: () => void;
}

export function SolutionDesign({
  projectId,
  projectName,
  onCancel,
}: SolutionDesignProps) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const initializationRef = useRef<{ projectId: string; request: ReturnType<typeof initializeSolution> } | null>(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const [manifest, setManifest] = useState<SolutionManifest | null>(null);
  const [activeTab, setActiveTab] = useState<'chat' | 'topology'>('chat');
  const [activeVersion, setActiveVersion] = useState<string | null>(null);
  const [localMessages, setLocalMessages] = useState<Message[]>([]);
  const getEffectiveConfig = useSettingsStore((state) => state.getEffectiveConfig);
  const llmConfig = useMemo(() => {
    return normalizeRuntimeLLMConfig(getEffectiveConfig());
  }, [getEffectiveConfig]);

  // Timestamp after which messages should be displayed — hides all historical
  // messages that the server returns during `initialize()`
  const displayFromRef = useRef<number>(0);

  // Track the auto-start message content so we can hide the user bubble
  const autoStartContentRef = useRef<string | null>(null);

  const {
    isThinking,
    isRunning,
    messages: piMessages,
    artifactVersion,
    initialize,
    sendMessageStream,
    workingDirectory,
    modelCapability,
    uiState,
    abort,
  } = usePiAgent();
  const supportsVision = useSessionVision(modelCapability);

  // Convert piMessages to CUIDialogPanel format, filtering out historical
  // messages and the auto-start user message bubble
  const messages: Message[] = useMemo(() => {
    const autoContent = autoStartContentRef.current;
    const cutoff = displayFromRef.current;
    const mapped = (piMessages || [])
      .filter((m) => {
        // Skip messages from before this mount (historical)
        if (m.timestamp && m.timestamp < cutoff) return false;
        // Skip the auto-start user message
        if (m.role === 'user' && autoContent && m.content === autoContent) return false;
        return true;
      })
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
        images: m.images,
        timestamp: m.timestamp || Date.now(),
        isStreaming: m.isStreaming,
      }));
    return [...localMessages, ...mapped];
  }, [localMessages, piMessages]);

  // Always create a fresh session — never restore historical ones
  useEffect(() => {
    let cancelled = false;

    setIsInitializing(true);
    setSessionId(null);
    if (initializationRef.current?.projectId !== projectId) {
      initializationRef.current = { projectId, request: initializeSolution(projectId) };
    }
    const request = initializationRef.current.request;

    const doInit = async () => {
      try {
        const result = await request;
        if (cancelled) return;

        if (!result.success || !result.data) {
          throw new Error((result as any).error?.message || 'Failed to initialize solution session');
        }

        const sid = (result.data as { sessionId: string }).sessionId;
        const baseDir = (result.data as { projectDir?: string }).projectDir || null;
        const solutionOutputDir = baseDir ? `${baseDir}/solutions` : null;

        displayFromRef.current = Date.now();

        // The auto-start effect depends on the agent being fully initialized.
        await initialize(
          sid,
          {
            projectId,
            projectName,
            entryType: 'skill',
            entryId: 'solution-design',
            ...(baseDir ? { currentPath: baseDir } : {}),
            ...(solutionOutputDir ? { outputDir: solutionOutputDir } : {}),
          },
          {
            agentType: 'skill',
            ...(baseDir ? { agentBaseDir: baseDir } : {}),
            ...(solutionOutputDir ? { outputDir: solutionOutputDir } : {}),
          },
          llmConfig,
        );

        if (cancelled) return;
        setSessionId(sid);

        // End loading only after agent initialization, so auto-start cannot race
        // with usePiAgent's internal initialized flag.
        if (!cancelled) {
          setIsInitializing(false);
        }
      } catch (err) {
        console.error('Failed to initialize solution design session:', err);
        if (!cancelled) {
          const message = err instanceof Error ? err.message : 'Unknown error';
          setLocalMessages(prev => [
            ...prev,
            {
              role: 'assistant',
              content: `AI 解决方案启动失败：${message}`,
              timestamp: Date.now(),
            },
          ]);
          setIsInitializing(false);
        }
      }
    };

    void doInit();

    return () => { cancelled = true; };
  }, [projectId, projectName, llmConfig, initialize]);

  // Send initial message once after initialization completes (fires on every mount)
  const autoStartSentRef = useRef(false);

  useEffect(() => {
    if (isInitializing || !sessionId) return;
    if (autoStartSentRef.current) return;

    (async () => {
      try {
        autoStartSentRef.current = true;

        // Check existing solutions to pick the right opening prompt
        const solutionsResult = await listSolutions(projectId);
        const hasVersions = solutionsResult?.success && Array.isArray(solutionsResult.data) && solutionsResult.data.length > 0;

        const initialPrompt = hasVersions
          ? '项目已有方案版本，请总结当前方案状态，包括版本数量、各版本的建模维度和Agent数量，并询问用户是否需要创建新版本或调整已有方案。'
          : '请开始 AI 解决方案设计流程。请先读取项目本体文件，分析业务特征，然后推荐建模维度（事的维度 vs 人的维度），并给出推荐理由。';

        // Store the prompt content so the useMemo filter can hide the user bubble
        autoStartContentRef.current = initialPrompt;
        await sendMessageStream(initialPrompt);
      } catch (error) {
        console.error('Failed to send initial message:', error);
        const message = error instanceof Error ? error.message : 'Unknown error';
        setLocalMessages(prev => [
          ...prev,
          {
            role: 'assistant',
            content: `AI 解决方案自动启动失败：${message}`,
            timestamp: Date.now(),
          },
        ]);
      }
    })();
  }, [isInitializing, sessionId, projectId, sendMessageStream]);

  const tryFetchBundle = async (version: string): Promise<{ manifest: SolutionManifest; skills: SolutionManifest['skills'] } | null> => {
    try {
      const result = await getSolution(projectId, version);
      if (!result.success || !result.data) return null;

      const { manifest: m, agents, skills, solutionVersion } = result.data as { manifest: Record<string, unknown>; agents: unknown[]; skills: unknown[]; solutionVersion: string };
      const normalized: SolutionManifest = {
        solutionId:
          typeof m['solutionId'] === 'string' ? m['solutionId'] : projectId,
        solutionVersion: solutionVersion,
        topologyViews: m['topologyViews'],
        status:
          m['status'] === 'reviewing' || m['status'] === 'confirmed'
            ? m['status']
            : 'draft',
        modelingDimension: (m as any).modeling?.dimension === 'role' ? 'role' : 'task',
        businessGoal: (m as any).businessModelSummary?.goal || '',
        agents: agents as SolutionManifest['agents'],
        skills: skills as SolutionManifest['skills'],
      };
      return { manifest: normalized, skills: skills as SolutionManifest['skills'] };
    } catch {
      return null;
    }
  };

  const normalizeManifest = (manifest: SolutionManifest): SolutionManifest => {
    return {
      ...manifest,
      agents: manifest.agents.map(agent => ({
        ...agent,
        collaborations: (agent.collaborations || []).map(c => ({
          targetAgentId: c.targetAgentId || c.target,
          targetAgentName: c.targetAgentName || c.target || '',
          type: c.type,
          description: c.description,
        })),
      })),
    };
  };

  const handleSelectVersion = async (version: string) => {
    setActiveVersion(version);
    const bundle = await tryFetchBundle(version);
    if (bundle) {
      setManifest(normalizeManifest(bundle.manifest));
      setActiveTab('topology');
    }
  };

  const handleSendMessage = async (content: string, images?: ChatImageReference[]) => {
    try {
      await sendMessageStream(content, images);
    } catch (error) {
      console.error('Failed to send message:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      setLocalMessages(prev => [...prev, { role: 'assistant', content: `消息发送失败：${message}`, timestamp: Date.now() }]);
      throw error;
    }
  };

  // Detect manifest path from Skill output and fetch topology
  useEffect(() => {
    const lastMsg = piMessages?.[piMessages.length - 1];
    if (!lastMsg || lastMsg.role !== 'assistant') return;

    // Match new folder format: solutions/{version}/manifest.json
    const folderMatch = lastMsg.content.match(/solutions\/([^/\s]+)\/manifest\.json/);
    if (folderMatch) {
      const version = folderMatch[1]!;
      tryFetchBundle(version).then(bundle => {
        if (bundle) {
          setManifest(normalizeManifest(bundle.manifest));
          setActiveTab('topology');
        }
      });
      return;
    }

    // Fallback: match legacy single-file format: solutions/solution-{version}.json
    const legacyMatch = lastMsg.content.match(/solutions\/solution-([^\s]+\.json)/);
    if (legacyMatch) {
      const version = legacyMatch[1]!.replace('solution-', '').replace('.json', '');
      tryFetchBundle(version).then(bundle => {
        if (bundle) {
          setManifest(normalizeManifest(bundle.manifest));
          setActiveTab('topology');
        }
      });
    }
  }, [piMessages]);

  // 监听主进程 artifact_changed 事件，刷新解决方案拓扑
  // 解决 piMessages useEffect 只检查最后一条消息的缺陷
  useEffect(() => {
    if (artifactVersion === 0) return;

    // 扫描最近的消息寻找解决方案文件路径
    const recentMessages = piMessages?.slice(-5) ?? [];
    for (const msg of [...recentMessages].reverse()) {
      if (msg.role !== 'assistant') continue;
      const folderMatch = msg.content.match(/solutions\/([^/\s]+)\/manifest\.json/);
      if (folderMatch) {
        tryFetchBundle(folderMatch[1]!).then(bundle => {
          if (bundle) {
            setManifest(normalizeManifest(bundle.manifest));
            setActiveTab('topology');
          }
        });
        return;
      }
      const legacyMatch = msg.content.match(/solutions\/solution-([^\s]+\.json)/);
      if (legacyMatch) {
        const version = legacyMatch[1]!.replace('solution-', '').replace('.json', '');
        tryFetchBundle(version).then(bundle => {
          if (bundle) {
            setManifest(normalizeManifest(bundle.manifest));
            setActiveTab('topology');
          }
        });
        return;
      }
    }
  }, [artifactVersion, piMessages]);

  if (isInitializing) {
    return (
      <div className="light solution-light-surface flex h-full min-h-[400px] items-center justify-center bg-background text-foreground">
        <div className="text-center space-y-4">
          <Loader2 className="w-8 h-8 animate-spin mx-auto text-primary" />
          <p className="text-sm text-muted-foreground">正在读取业务模型，分析中...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="light solution-light-surface flex h-full min-h-[500px] min-h-0 flex-col overflow-hidden bg-background text-foreground">
      {/* Header */}
      <div className="native-drag-region flex items-center gap-2 border-b border-border bg-card px-4 py-3">
        <Sparkles className="w-4 h-4 text-primary" />
        <span className="text-sm font-medium text-foreground">AI 解决方案设计</span>

        <div className="native-no-drag flex items-center gap-1 ml-4">
          <button
            onClick={() => setActiveTab('chat')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-xs transition-colors ${
              activeTab === 'chat'
                ? 'bg-primary/20 text-primary font-medium'
                : 'text-muted-foreground hover:text-foreground hover:bg-muted'
            }`}
          >
            <MessageSquare className="w-3 h-3" />
            对话
          </button>
          {manifest && (
            <button
              onClick={() => setActiveTab('topology')}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md text-xs transition-colors ${
                activeTab === 'topology'
                  ? 'bg-primary/20 text-primary font-medium'
                  : 'text-muted-foreground hover:text-foreground hover:bg-muted'
              }`}
            >
              <Network className="w-3 h-3" />
              拓扑图
            </button>
          )}
        </div>

        <span className="ml-auto text-xs font-medium text-foreground">{projectName}</span>

        <button
          onClick={() => {
            const windowManager = AppWindowManager.getInstance();
            windowManager.openComponentWindow(
              `workspace-project-${projectId}`,
              `${projectName} 的工作区`,
              WorkspaceWindow,
              {
                projectId,
                projectName,
                basePath: `data/projects/${projectId}`,
                entryType: 'project' as const,
                entryId: projectId,
              },
              {
                position: {
                  width: 1200,
                  height: 800,
                },
                constraints: {
                  minWidth: 800,
                  minHeight: 600,
                },
              }
            );
          }}
          className="native-no-drag rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label="打开工作区"
          title="打开工作区"
        >
          <FolderOpen className="w-4 h-4" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left sidebar: Solution list */}
        <SolutionList
          projectId={projectId}
          onSelect={handleSelectVersion}
          activeVersion={activeVersion}
        />

        {/* Main content */}
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {/* Chat Tab */}
          {activeTab === 'chat' && (
            <div className="flex min-h-0 flex-col h-full">
              <div className="min-h-0 flex-1 overflow-hidden">
                <CUIDialogPanel
                  sessionId={sessionId}
                  messages={messages}
                  isLoading={isThinking}
                  onSendMessage={handleSendMessage}
                  uploadBasePath={workingDirectory}
                  supportsVision={supportsVision}
                  onStop={abort}
                  isGenerating={isRunning || isThinking}
                />
              </div>

              {uiState.errorMessage && <div role="alert" className="px-4 py-2 text-sm text-red-600">{uiState.errorMessage}</div>}
              {onCancel && (
                <div className="px-4 pb-3">
                  <button
                    onClick={onCancel}
                    className="text-sm text-muted-foreground transition-colors hover:text-foreground"
                  >
                    取消设计
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Topology Tab */}
          {activeTab === 'topology' && manifest && (
            <div
              aria-label="解决方案拓扑内容"
              className="solution-scrollbar absolute inset-0 overflow-y-scroll bg-slate-50 p-6 pb-10"
            >
              <div className="mb-4">
                <h3 className="mb-1 text-sm font-semibold text-foreground">
                  {manifest.businessGoal || 'Agent 协作拓扑'}
                </h3>
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  <span>版本 {manifest.solutionVersion}</span>
                  <span>·</span>
                  <span>{manifest.modelingDimension === 'task' ? '事的维度' : '人的维度'}</span>
                  <span>·</span>
                  <span>{manifest.agents.length} 个 Agent</span>
                </div>
              </div>

              <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
                <SolutionGraphView
                  agents={manifest.agents}
                  skillDefs={manifest.skills}
                  topologyViews={manifest.topologyViews}
                  solutionVersion={manifest.solutionVersion}
                />
              </div>

              <div className="mt-4">
                <SolutionOutputAcceptancePanel
                  key={`acceptance:${manifest.solutionId}:${manifest.solutionVersion}`}
                  projectId={projectId}
                  solutionId={manifest.solutionId}
                  solutionVersion={manifest.solutionVersion}
                  agents={manifest.agents}
                  skills={manifest.skills ?? []}
                  onCreateVersion={() => {
                    setActiveTab('chat');
                    void handleSendMessage(
                      `请基于方案 ${manifest.solutionVersion} 创建一个新版本。`
                    ).catch(console.error);
                  }}
                />
              </div>

              <div className="mt-4">
                <SolutionContractPublishingContainer
                  key={`${manifest.solutionId}:${manifest.solutionVersion}`}
                  projectId={projectId}
                  solutionId={manifest.solutionId}
                  solutionVersion={manifest.solutionVersion}
                  designStatus={manifest.status}
                  onCreateVersion={() => {
                    setActiveTab('chat');
                    void handleSendMessage(
                      `请基于方案 ${manifest.solutionVersion} 创建一个新版本。`
                    ).catch(console.error);
                  }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// --- Story P2.7: Workflow / Team 视图双模式集成 ---

export const ExtendedSolutionDesign = ({ projectId, projectName }: SolutionDesignProps) => {
  const [manifest, setManifest] = useState<SolutionManifest | null>(null);

  useEffect(() => {
    listSolutions(projectId).then(async (result) => {
      if (result?.success && Array.isArray(result.data) && result.data.length > 0) {
        const latest = result.data[0];
        const bundleResult = await getSolution(projectId, latest.version);
        if (bundleResult?.success && bundleResult.data) {
          const { manifest: m, agents, skills, solutionVersion } = bundleResult.data as { manifest: Record<string, unknown>; agents: unknown[]; skills: unknown[]; solutionVersion: string };
          setManifest({
            solutionId:
              typeof m['solutionId'] === 'string' ? m['solutionId'] : projectId,
            solutionVersion: solutionVersion,
            topologyViews: m['topologyViews'],
            status:
              m['status'] === 'reviewing' || m['status'] === 'confirmed'
                ? m['status']
                : 'draft',
            modelingDimension: (m as any).modeling?.dimension === 'role' ? 'role' : 'task',
            businessGoal: (m as any).businessModelSummary?.goal || '',
            agents: agents as SolutionManifest['agents'],
            skills: skills as SolutionManifest['skills'],
          });
        }
      }
    });
  }, [projectId]);

  if (!manifest) {
    return (
      <div className="light flex items-center justify-center bg-background py-10 text-muted-foreground">
        <Loader2 className="animate-spin mr-2" /> 加载解决方案数据中...
      </div>
    );
  }

  return (
    <div className="light space-y-4 bg-background text-foreground">
      <h2 className="text-lg font-semibold">AI 解决方案协作图谱 — {projectName}</h2>
      <SolutionGraphView
        agents={manifest.agents}
        skillDefs={manifest.skills}
        topologyViews={manifest.topologyViews}
        solutionVersion={manifest.solutionVersion}
      />
    </div>
  );
};
