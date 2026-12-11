/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable no-console */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable prefer-template */
/* eslint-disable curly */
// 首页桌面布局 JSX（顶栏/系统概览/工作队列/主内容区块/窗体容器挂载）的展示组件。
'use client';

import * as React from 'react';
import originosIcon from '../../../../../resources/icons/icon.png';
import {
  Bot,
  BrainCircuit,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  PlusCircle,
  Clock3,
  FolderKanban,
  HelpCircle,
  Layers,
  Network,
  Library,
  Moon,
  Radio,
  Search,
  Settings,
  Sun,
  TableProperties,
  Wand2,
} from 'lucide-react';

import { WelcomeSection } from './welcome-section';
import type { ProjectCardProps } from './project-card';
import { ProjectCard, formatRelativeTime } from './project-card';

import AgentDialogContent from '@/components/os/agent-dialog/AgentDialogContent';
import AgentInitializer from '@/components/os/AgentInitializer';
import { DesktopOnboarding } from '@/components/os/DesktopOnboarding';
import { SettingsDialog } from '@/components/os/settings/SettingsDialog';
import { PerceptionStatusButton, SenseCenter } from '@/components/os/sense-center';
import Dock from '@/components/os/dock';
import NotificationBell from '@/components/os/notification/NotificationBell';
import { SystemNotificationToastHost } from '@/components/os/notification/SystemNotificationToastHost';
import { ScheduleButton, ScheduleDialog } from '@/components/os/schedules';
import { AppWindowContainer } from '@/components/os/window/AppWindowContainer';
import { AppCard } from '@/components/framework/AppCard';
import { Button } from '@/components/ui/button';
import { HOME_APPS } from '@/config/homeApps';
import { AppWindowManager } from '@/services/AppWindowManager';
import { SupervisorTaskBoardWindow } from '@/components/os/task-board';
import { MemoryCenter } from '@/components/os/memory';
import { AgentCollaborationBuilder } from '@/components/os/agent-collaboration/AgentCollaborationBuilder';
import { AgentCollaborationRunPanel } from '@/components/os/agent-collaboration/AgentCollaborationRunPanel';
import { StandaloneCollaborationTaskList } from '@/components/os/agent-collaboration/StandaloneCollaborationTaskList';
import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import { usePerceptionStore } from '@/store/perceptionStore';
import { useThemeStore } from '@/store/themeStore';

// ============================================================================
// Component: Top Menu Bar
// ============================================================================

function TopMenuBar({
  onOpenGuide,
  onOpenSenseCenter,
  onOpenSettings,
  isSidebarCollapsed,
}: {
  onOpenGuide: () => void;
  onOpenSenseCenter: () => void;
  onOpenSettings: () => void;
  isSidebarCollapsed: boolean;
}) {
  // Keep the server render and the first client render identical. Reading the
  // wall clock in the state initializer can cross a minute boundary during
  // hydration and make React replace the whole desktop document.
  const [currentTime, setCurrentTime] = React.useState<Date | null>(null);
  const connectors = usePerceptionStore((state) => state.connectors);
  const health = usePerceptionStore((state) => state.health);
  const eventTraces = usePerceptionStore((state) => state.eventTraces);
  const perceptionLoading = usePerceptionStore((state) => state.loading);
  const perceptionError = usePerceptionStore((state) => state.error);
  const loadPerception = usePerceptionStore((state) => state.load);
  const theme = useThemeStore((state) => state.theme);
  const initializeTheme = useThemeStore((state) => state.initialize);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);

  React.useEffect(() => {
    setCurrentTime(new Date());
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  React.useEffect(() => { void loadPerception(); }, [loadPerception]);
  React.useEffect(() => { initializeTheme(); }, [initializeTheme]);

  return (
    <>
    <div className={`fixed top-0 right-0 z-40 flex h-14 items-center justify-between border-b border-border bg-background/95 px-5 backdrop-blur-xl transition-[left] duration-200 ${isSidebarCollapsed ? 'left-0 lg:left-20' : 'left-0 lg:left-64'}`}>
      {/* Left side */}
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2" aria-label="OriginOS">
          <span className="originos-mark h-6 w-6" aria-hidden="true"><img src={originosIcon.src} alt="" /></span>
          <span className="originos-wordmark">OriginOS</span>
        </div>
        <div className="hidden items-center gap-2 text-xs text-muted-foreground md:flex">
          <Layers className="h-3.5 w-3.5" />
          工作台
        </div>
      </div>

      {/* Right side */}
      <div className="flex items-center gap-4">
        <div className="hidden items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm md:flex">
          <Search className="h-3.5 w-3.5" />
          Spotlight
        </div>
        {/* Network status */}
        <div className="topbar-status-icon" title="离线">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M1 1 L15 15" />
            <path d="M2 4 L6 8" />
            <path d="M6 7 L10 11" />
            <path d="M10 10 L14 14" />
          </svg>
        </div>

        {/* Time */}
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Clock3 className="h-3.5 w-3.5" />
          <span>{currentTime ? currentTime.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit' }) : '--/--'}</span>
          <span>{currentTime ? currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '--:--'}</span>
        </div>

        {/* Notifications */}
        <PerceptionStatusButton connectors={connectors} health={health} eventTraces={eventTraces} loading={perceptionLoading} error={perceptionError} onManage={onOpenSenseCenter} />
        <NotificationBell />

        {/* System icons */}
        <div className="flex items-center gap-1">
          <ScheduleButton />
          <button
            className="topbar-icon-button"
            title={theme === 'light' ? '切换为深色模式' : '切换为浅色模式'}
            onClick={toggleTheme}
          >
            {theme === 'light' ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
          </button>
          <button data-tour="settings-button" className="topbar-icon-button" title="设置" onClick={onOpenSettings}>
            <Settings className="w-3.5 h-3.5" />
          </button>
          <button data-tour="help-guide" className="topbar-icon-button" title="桌面引导" onClick={onOpenGuide}>
            <HelpCircle className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
    </>
  );
}

type HomeSection = 'projects' | 'apps' | 'agents' | 'skills' | 'memory' | 'agent-collaboration' | 'task-board' | 'sense-center' | 'automation';

function HomeSidebar({
  activeSection,
  isCollapsed,
  onCreateProject,
  onNavigate,
  onToggle,
}: {
  activeSection: HomeSection;
  isCollapsed: boolean;
  onCreateProject: () => void;
  onNavigate: (section: HomeSection) => void;
  onToggle: () => void;
}) {
  const items: Array<{ id: Exclude<HomeSection, 'task-board' | 'sense-center' | 'automation'>; label: string; icon: typeof FolderKanban }> = [
    { id: 'projects', label: '项目', icon: FolderKanban },
    { id: 'apps', label: '应用', icon: Library },
    { id: 'agents', label: '我的助手（角色）', icon: Bot },
    { id: 'agent-collaboration', label: '构建 Agent 协作', icon: Network },
    { id: 'skills', label: '自定义技能', icon: Wand2 },
    { id: 'memory', label: '我的记忆', icon: BrainCircuit },
  ];

  return (
    <aside className={`fixed inset-y-0 left-0 z-50 hidden flex-col border-r border-border bg-secondary/45 px-3 py-4 text-foreground transition-[width] duration-200 lg:flex ${isCollapsed ? 'w-20' : 'w-64'}`}>
      <div className="mb-8 flex h-9 items-center gap-3 px-2">
        <div className="originos-mark h-9 w-9 shrink-0" aria-hidden="true"><img src={originosIcon.src} alt="" /></div>
        {!isCollapsed && <span className="originos-wordmark text-base">OriginOS</span>}
      </div>

      <button
        type="button"
        onClick={onCreateProject}
        className={`brand-gradient mb-6 flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-medium transition-[filter,transform] hover:-translate-y-px ${isCollapsed ? 'px-0' : ''}`}
        title="创建项目"
      >
        <PlusCircle className="h-4 w-4 shrink-0" />
        {!isCollapsed && <span>新建项目</span>}
      </button>

      <nav className="space-y-1" aria-label="首页导航">
        {items.map((item) => {
          const Icon = item.icon;
          const active = item.id === activeSection;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              aria-current={active ? 'page' : undefined}
              title={isCollapsed ? item.label : undefined}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${active ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!isCollapsed && <span>{item.label}</span>}
            </button>
          );
        })}
      </nav>

      <div className="mt-6 border-t border-border pt-4">
        {!isCollapsed && <p className="mb-2 px-3 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">系统</p>}
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => onNavigate('task-board')}
            aria-current={activeSection === 'task-board' ? 'page' : undefined}
            title={isCollapsed ? '任务看板' : undefined}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'task-board' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <TableProperties className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span>任务看板</span>}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sense-center')}
            aria-current={activeSection === 'sense-center' ? 'page' : undefined}
            title={isCollapsed ? '感知与连接' : undefined}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'sense-center' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <Radio className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span>感知与连接</span>}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('automation')}
            aria-current={activeSection === 'automation' ? 'page' : undefined}
            title={isCollapsed ? '自动化' : undefined}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'automation' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <CalendarClock className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span>自动化</span>}
          </button>
        </div>
      </div>

      <div className="mt-auto space-y-3">
        <button
          type="button"
          onClick={onToggle}
          className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-card hover:text-foreground ${isCollapsed ? 'justify-center px-0' : ''}`}
          title={isCollapsed ? '展开导航' : '收起导航'}
        >
          {isCollapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
          {!isCollapsed && <span>收起导航</span>}
        </button>
      </div>
    </aside>
  );
}

// ============================================================================
// Component: Desktop Layout
// ============================================================================

export function DesktopLayout(input: {
  isElectronEnv: boolean;
  dockGuideHighlight: boolean;
  projectCount: number;
  activeProjectCount: number;
  draftProjectCount: number;
  recentProject?: { id: string; name: string; lastModified: number };
  projects: Array<ProjectCardProps & { id: string }>;
  userAgents: Array<{ id: string; name: string; description: string; agentType: 'assistant' | 'role-agent' | 'unknown' }>;
  userSkills: Array<{ id: string; name: string; description: string; icon: string; color: string; skillName: string }>;
  llmConfigured: boolean;
  showDesktopOnboarding: boolean;
  setShowDesktopOnboarding: (open: boolean) => void;
  showSettings: boolean;
  setShowSettings: (open: boolean) => void;
  handleDismissOnboarding: () => void | Promise<void>;
  isLoadingProjects: boolean;
  handleCreateProject: () => void | Promise<void>;
  handleDeleteAgent: (agentId: string) => void | Promise<void>;
  handleDeleteSkill: (skillId: string) => void | Promise<void>;
  handleSkillLaunch: (skillName: string, name: string, initialMessage?: string) => void;
  handleOpenWorkspace: (projectId: string) => void | Promise<void>;
  handleNotificationActivation: (target: { entryType: string; entryId: string; title?: string; initialMessage?: string }) => void;
  handleOpenProjectInterview: (projectId: string) => void | Promise<void>;
  handleOpenSolutionDesign: (projectId: string) => void;
  handleOpenCollaboration: (projectId: string) => void;
  handleDeleteProject: (projectId: string) => void | Promise<void>;
}) {
  const {
    isElectronEnv,
    dockGuideHighlight,
    projectCount,
    activeProjectCount,
    draftProjectCount,
    recentProject,
    projects,
    userAgents,
    userSkills,
    llmConfigured,
    showDesktopOnboarding,
    setShowDesktopOnboarding,
    showSettings,
    setShowSettings,
    handleDismissOnboarding,
    isLoadingProjects,
    handleCreateProject,
    handleDeleteAgent,
    handleDeleteSkill,
    handleSkillLaunch,
    handleOpenWorkspace,
    handleNotificationActivation,
    handleOpenProjectInterview,
    handleOpenSolutionDesign,
    handleOpenCollaboration,
    handleDeleteProject,
  } = input;

  const [isSidebarCollapsed, setIsSidebarCollapsed] = React.useState(false);
  const [activeSection, setActiveSection] = React.useState<HomeSection>('projects');
  const [standaloneReview, setStandaloneReview] = React.useState<{
    definition: AgentCollaborationDefinition; runId: string;
  } | null>(null);

  const openCollaborationNotification = React.useCallback(async (target: { entryId: string; runId?: string }) => {
    if (!target.runId) return;
    const runResponse = await fetch(`/api/agent-collaborations/runs?${new URLSearchParams({ definitionId: target.entryId, runId: target.runId })}`);
    if (!runResponse.ok) return;
    const run = await runResponse.json() as { data?: { definitionVersion: number } };
    if (!run.data?.definitionVersion) return;
    const definitionResponse = await fetch(`/api/agent-collaborations?${new URLSearchParams({
      view: 'published', id: target.entryId, version: String(run.data.definitionVersion),
    })}`);
    if (!definitionResponse.ok) return;
    const { data: definition } = await definitionResponse.json() as { data?: AgentCollaborationDefinition };
    if (!definition) return;
    setStandaloneReview({ definition, runId: target.runId });
    setActiveSection('task-board');
  }, []);

  React.useEffect(() => {
    const activate = (event: Event) => {
      const target = (event as CustomEvent<unknown>).detail;
      if (!target || typeof target !== 'object') return;
      const value = target as Record<string, unknown>;
      if (value['entryType'] === 'agent-collaboration' && typeof value['entryId'] === 'string'
        && typeof value['runId'] === 'string') {
        void openCollaborationNotification({ entryId: value['entryId'], runId: value['runId'] });
      }
    };
    window.addEventListener('originos:notification-activate', activate);
    return () => window.removeEventListener('originos:notification-activate', activate);
  }, [openCollaborationNotification]);

  const navigateToSection = React.useCallback((section: HomeSection) => {
    if (section === 'task-board') setStandaloneReview(null);
    setActiveSection(section);
  }, []);

  const sectionCopy: Record<HomeSection, { title: string; description: string }> = {
    projects: {
      title: '项目',
      description: '在这里继续访谈、查看业务模型，并进入项目工作区。',
    },
    apps: {
      title: '应用',
      description: '从常用工具和内置能力中直接开始一项工作。',
    },
    agents: {
      title: '我的助手',
      description: '管理通用 AI 助手和按角色配置的智能伙伴。',
    },
    'agent-collaboration': {
      title: '构建 Agent 协作',
      description: '定义交付物、完成标准和人工确认，再让助手协作。',
    },
    skills: {
      title: '自定义技能',
      description: '查看并启动由你沉淀的可复用工作流。',
    },
    memory: {
      title: '我的记忆',
      description: '查看从日常工作中提炼出的事实、经验与偏好。',
    },
    'task-board': {
      title: '任务看板',
      description: '集中查看 Supervisor 在各项目中派发给 Agent 的任务、进展与产出。',
    },
    'sense-center': {
      title: '感知与连接',
      description: '管理外部消息来源、授权目标与自动触发规则。',
    },
    automation: {
      title: '自动化',
      description: '安排重复工作，让助手、技能和提醒按计划运行。',
    },
  };

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-background text-foreground">
      <HomeSidebar
        activeSection={activeSection}
        isCollapsed={isSidebarCollapsed}
        onCreateProject={() => void handleCreateProject()}
        onNavigate={navigateToSection}
        onToggle={() => setIsSidebarCollapsed((collapsed) => !collapsed)}
      />
      {/* Top Menu Bar */}
      <TopMenuBar
        onOpenGuide={() => setShowDesktopOnboarding(true)}
        onOpenSenseCenter={() => setActiveSection('sense-center')}
        onOpenSettings={() => setShowSettings(true)}
        isSidebarCollapsed={isSidebarCollapsed}
      />

      {/* Main Content - a calm, navigable work surface */}
      <div data-tour="main-content" className={`absolute inset-0 px-4 pb-24 pt-16 transition-[padding] duration-200 md:px-8 lg:pr-10 ${isSidebarCollapsed ? 'lg:pl-28' : 'lg:pl-72'} ${isElectronEnv ? 'pt-16' : 'pt-16'}`}>
        <div className="h-full overflow-y-auto">
          <div className="w-full py-6">
            <section id={`home-${activeSection}`} data-tour="desktop-overview" className="mb-6">
              <div>
                <h1 className="text-3xl font-semibold tracking-tight text-foreground md:text-4xl">{sectionCopy[activeSection].title}</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">{sectionCopy[activeSection].description}</p>
              </div>
            </section>
            {/* Welcome Section - Show when no projects */}
            {activeSection === 'projects' && !isLoadingProjects && projects.length === 0 && (
              <div data-tour="welcome-section">
                <WelcomeSection onCreateProject={handleCreateProject} />
              </div>
            )}

            {/* Projects Section */}
            {activeSection === 'projects' && !isLoadingProjects && projects.length > 0 && (
              <>
                <section data-tour="projects-section" className="workspace-panel workspace-section overflow-hidden">
                  <div className="mb-8 flex flex-col gap-6 xl:flex-row xl:items-end xl:justify-between">
                    <div>
                      <h2 className="text-2xl font-semibold tracking-tight text-foreground md:text-3xl">
                        我的项目桌面
                      </h2>
                      <p className="mt-2 text-muted-foreground">
                        {projects.length} 个项目已加载。选择一个项目继续工作，或创建新的工作空间。
                      </p>
                    </div>
                    <Button onClick={handleCreateProject} variant="default" size="lg" className="brand-gradient gap-2 rounded-xl px-6">
                      <PlusCircle className="h-4 w-4" />
                      创建新项目
                    </Button>
                  </div>

                  <div className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-3">
                    <div className="rounded-xl border border-border bg-secondary/40 p-5">
                      <div className="text-xs font-medium text-muted-foreground">活跃项目</div>
                      <div className="mt-3 text-3xl font-semibold text-foreground">{activeProjectCount}</div>
                      <div className="mt-2 text-sm text-muted-foreground">已完成访谈并可进入工作区</div>
                    </div>
                    <div className="rounded-xl border border-border bg-secondary/40 p-5">
                      <div className="text-xs font-medium text-muted-foreground">待继续访谈</div>
                      <div className="mt-3 text-3xl font-semibold text-foreground">{draftProjectCount}</div>
                      <div className="mt-2 text-sm text-muted-foreground">草稿项目仍会保留在桌面上</div>
                    </div>
                    <div className="rounded-xl border border-border bg-secondary/40 p-5">
                      <div className="text-xs font-medium text-muted-foreground">最近更新</div>
                      <div className="mt-3 text-xl font-semibold text-foreground">{recentProject?.name ?? '暂无项目'}</div>
                      <div className="mt-2 text-sm text-muted-foreground">{recentProject ? formatRelativeTime(recentProject.lastModified) : '创建后将显示在这里'}</div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                    {projects.map((project) => (
                      <ProjectCard
                        key={project.id}
                        project={project as ProjectCardProps}
                        onClick={() => handleOpenProjectInterview(project.id)}
                        onDelete={handleDeleteProject}
                        onSolutionDesign={handleOpenSolutionDesign}
                        onCollaborate={handleOpenCollaboration}
                      />
                    ))}
                  </div>
                </section>
              </>
            )}

            {activeSection === 'apps' && !isLoadingProjects && (
              <>
                {/* Home Apps Section */}
                <section data-tour="apps-section" className="workspace-panel workspace-section">
                  <div className="mb-6 flex items-center justify-between">
                    <div>
                      <h2 className="text-xl font-semibold text-foreground">应用</h2>
                      <p className="mt-1 text-sm text-muted-foreground">选择常用工具直接开始，不必记住入口位置。</p>
                    </div>
                    <span className="text-sm text-muted-foreground">
                      {HOME_APPS.length} 个应用
                    </span>
                  </div>

                  <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
                    {HOME_APPS.map((app) => (
                      <AppCard
                        key={app.id}
                        id={app.id}
                        name={app.name}
                        description={app.description}
                        icon={app.icon}
                        color={app.color}
                        dockType={app.type}
                        skillName={app.skillName}
                        onClick={() => {
                          if (app.type === 'skill' && app.skillName) {
                            handleSkillLaunch(app.skillName, app.name);
                          } else if (app.action === 'create-agent') {
                            handleCreateProject();
                          } else if (app.action === 'open-workspace') {
                            const firstProject = projects[0];
                            if (firstProject) {
                              handleOpenWorkspace(firstProject.id);
                            }
                          }
                        }}
                        action="launch"
                        tourId={app.id}
                      />
                    ))}
                  </div>
                </section>

              </>
            )}

            {activeSection === 'agents' && !isLoadingProjects && (
              <>
                {/* User-created Role Agents / Experts Section */}
                {userAgents.filter(a => a.agentType === 'role-agent').length > 0 && (
                  <section data-tour="agents-section" className="workspace-panel workspace-section">
                    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
                      <h2 className="text-xl font-semibold text-foreground">
                        我的专家
                      </h2>
                      <div className="flex items-center gap-3">
                        <span className="text-sm text-muted-foreground">
                          {userAgents.filter(a => a.agentType === 'role-agent').length} 位专家
                        </span>
                        <Button size="sm" className="brand-gradient rounded-xl" onClick={() => handleSkillLaunch('role-agent-creator', '创建专家')}>
                          <PlusCircle className="mr-1.5 h-3.5 w-3.5" />新增专家
                        </Button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      {userAgents.filter(a => a.agentType === 'role-agent').map((agent) => (
                        <AppCard
                          key={agent.id}
                          id={agent.id}
                          name={agent.name}
                          description={agent.description}
                          icon="🎭"
                          color="from-violet-500"
                          onClick={() => {
                            const windowManager = AppWindowManager.getInstance();
                            windowManager.openComponentWindow(
                              `agent-dialog-${agent.id}`,
                              agent.name,
                              AgentDialogContent,
                              { agentId: agent.id, agentName: agent.name, agentType: 'role-agent' },
                              { position: { width: 800, height: 600 }, metadata: { entryType: 'role-agent', entryId: agent.id, sessionId: agent.id, projectId: agent.id } }
                            );
                          }}
                          action="launch"
                          onDelete={() => handleDeleteAgent(agent.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {/* User-created Agents Section */}
                {userAgents.filter(a => a.agentType === 'assistant' || a.agentType === 'unknown').length > 0 && (
                  <section data-tour="agents-section" className="workspace-panel workspace-section">
                    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
                      <h2 className="text-xl font-semibold text-foreground">
                        AI 助手
                      </h2>
                      <div className="flex items-center gap-3">
                        <span className="text-sm text-muted-foreground">
                          {userAgents.filter(a => a.agentType === 'assistant' || a.agentType === 'unknown').length} 个助手
                        </span>
                        <Button size="sm" variant="outline" className="rounded-xl" onClick={() => handleSkillLaunch('agent-creator', '创建 Agent')}>
                          <PlusCircle className="mr-1.5 h-3.5 w-3.5" />新增助手
                        </Button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      {userAgents.filter(a => a.agentType === 'assistant' || a.agentType === 'unknown').map((agent) => (
                        <AppCard
                          key={agent.id}
                          id={agent.id}
                          name={agent.name}
                          description={agent.description}
                          icon="🤖"
                          color="from-cyan-500"
                          onClick={() => {
                            const windowManager = AppWindowManager.getInstance();
                            windowManager.openComponentWindow(
                              `agent-dialog-${agent.id}`,
                              agent.name,
                              AgentDialogContent,
                              { agentId: agent.id, agentName: agent.name, agentType: agent.agentType },
                              { position: { width: 800, height: 600 }, metadata: { entryType: 'agent', entryId: agent.id, sessionId: agent.id, projectId: agent.id } }
                            );
                          }}
                          action="launch"
                          onDelete={() => handleDeleteAgent(agent.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}
                {userAgents.length === 0 && (
                  <section className="workspace-panel workspace-empty-state">
                    <Bot className="mx-auto h-6 w-6 text-primary" />
                    <h2 className="mt-4 text-lg font-semibold text-foreground">还没有助手</h2>
                    <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-muted-foreground">从这里直接创建专家或 Agent，配置一个贴合你工作方式的智能伙伴。</p>
                    <div className="mt-5 flex justify-center gap-3">
                      <Button className="brand-gradient rounded-xl" onClick={() => handleSkillLaunch('role-agent-creator', '创建专家')}>新增专家</Button>
                      <Button className="rounded-xl" variant="outline" onClick={() => handleSkillLaunch('agent-creator', '创建 Agent')}>新增助手</Button>
                    </div>
                  </section>
                )}
              </>
            )}

            {activeSection === 'skills' && !isLoadingProjects && (
              <>
                {/* User-created Skills Section */}
                {userSkills.length > 0 && (
                  <section data-tour="skills-section" className="workspace-panel workspace-section">
                    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
                      <h2 className="text-xl font-semibold text-foreground">
                        自定义技能
                      </h2>
                      <div className="flex items-center gap-3">
                        <span className="text-sm text-muted-foreground">
                          {userSkills.length} 个技能
                        </span>
                        <Button size="sm" className="brand-gradient rounded-xl" onClick={() => handleSkillLaunch('skill-creator-app', '创建技能')}>
                          <PlusCircle className="mr-1.5 h-3.5 w-3.5" />新增技能
                        </Button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      {userSkills.map((skill) => (
                        <AppCard
                          key={skill.id}
                          id={skill.id}
                          name={skill.name}
                          description={skill.description}
                          icon={skill.icon}
                          color={skill.color}
                          onClick={() => handleSkillLaunch(skill.skillName, skill.name)}
                          action="launch"
                          onDelete={() => handleDeleteSkill(skill.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}
                {userSkills.length === 0 && (
                  <section className="workspace-panel workspace-empty-state">
                    <Wand2 className="mx-auto h-6 w-6 text-primary" />
                    <h2 className="mt-4 text-lg font-semibold text-foreground">还没有自定义技能</h2>
                    <p className="mx-auto mt-2 max-w-md text-sm leading-6 text-muted-foreground">把高频流程沉淀成技能，让下一次工作从一个清晰的入口开始。</p>
                    <Button className="brand-gradient mt-5 rounded-xl" onClick={() => handleSkillLaunch('skill-creator-app', '创建技能')}>新增技能</Button>
                  </section>
                )}
              </>
            )}

            {activeSection === 'memory' && <MemoryCenter />}

            {activeSection === 'agent-collaboration' && (
              <section className="workspace-panel workspace-system-surface">
                <AgentCollaborationBuilder agents={userAgents} onOpenTaskBoard={(selection) => {
                  setStandaloneReview(selection ?? null);
                  setActiveSection('task-board');
                }} />
              </section>
            )}

            {activeSection === 'task-board' && (
              <section className="workspace-panel workspace-system-surface">
                <StandaloneCollaborationTaskList onOpen={(definitionId, runId) => {
                  void openCollaborationNotification({ entryId: definitionId, runId });
                }} />
                {standaloneReview ? <div className="space-y-4">
                  <button type="button" onClick={() => setStandaloneReview(null)} className="text-sm font-medium text-primary">返回原任务看板</button>
                  <AgentCollaborationRunPanel key={`${standaloneReview.definition.id}:${standaloneReview.runId}`} definition={standaloneReview.definition} preferredRunId={standaloneReview.runId} reviewMode />
                </div> : <SupervisorTaskBoardWindow />}
              </section>
            )}

            {activeSection === 'sense-center' && (
              <section className="workspace-panel workspace-system-surface">
                <SenseCenter />
              </section>
            )}

            {activeSection === 'automation' && (
              <section className="workspace-system-surface">
                <ScheduleDialog open onClose={() => setActiveSection('projects')} variant="embedded" />
              </section>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Dock - Fixed at center (web only; Electron uses dedicated BrowserWindow) */}
      {!isElectronEnv && <Dock forceExpanded={dockGuideHighlight} />}

      {/* App Window Container */}
      <AppWindowContainer />
      <SystemNotificationToastHost onActivate={(target) => {
        if (target.entryType === 'agent-collaboration') void openCollaborationNotification(target);
        else handleNotificationActivation(target);
      }} />

      <DesktopOnboarding
        open={showDesktopOnboarding}
        projectCount={projectCount}
        agentCount={userAgents.length}
        skillCount={userSkills.length + HOME_APPS.filter(app => app.type === 'skill').length}
        llmConfigured={llmConfigured}
        isElectron={isElectronEnv}
        onOpenSettings={() => setShowSettings(true)}
        onClose={() => setShowDesktopOnboarding(false)}
        onDismiss={handleDismissOnboarding}
      />

      <SettingsDialog open={showSettings} onClose={() => setShowSettings(false)} />
      <AgentInitializer />
    </div>
  );
}
