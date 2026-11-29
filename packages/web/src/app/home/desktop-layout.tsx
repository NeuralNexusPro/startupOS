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
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  CirclePlus,
  FolderKanban,
  HelpCircle,
  Home,
  Layers,
  LibraryBig,
  Search,
  Settings,
  WandSparkles,
} from 'lucide-react';

import { WelcomeSection } from './welcome-section';
import type { ProjectCardProps } from './project-card';
import { ProjectCard, formatRelativeTime } from './project-card';

import AgentDialogContent from '@/components/os/agent-dialog/AgentDialogContent';
import AgentInitializer from '@/components/os/AgentInitializer';
import { DesktopOnboarding } from '@/components/os/DesktopOnboarding';
import { SettingsDialog } from '@/components/os/settings/SettingsDialog';
import { openSenseCenter, PerceptionStatusButton } from '@/components/os/sense-center';
import Dock from '@/components/os/dock';
import NotificationBell from '@/components/os/notification/NotificationBell';
import { SystemNotificationToastHost } from '@/components/os/notification/SystemNotificationToastHost';
import { ScheduleButton } from '@/components/os/schedules';
import { AppWindowContainer } from '@/components/os/window/AppWindowContainer';
import { AppCard } from '@/components/framework/AppCard';
import { Button } from '@/components/ui/button';
import { HOME_APPS } from '@/config/homeApps';
import { AppWindowManager } from '@/services/AppWindowManager';
import { openSupervisorTaskBoard } from '@/components/os/task-board';
import { usePerceptionStore } from '@/store/perceptionStore';

// ============================================================================
// Component: Top Menu Bar
// ============================================================================

function TopMenuBar({
  onOpenGuide,
  onOpenSettings,
  isSidebarCollapsed,
}: {
  onOpenGuide: () => void;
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

  React.useEffect(() => {
    setCurrentTime(new Date());
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  React.useEffect(() => { void loadPerception(); }, [loadPerception]);

  return (
    <>
    <div className={`fixed top-0 right-0 z-40 flex h-14 items-center justify-between border-b border-slate-200/80 bg-[#fbfaf7]/90 px-5 backdrop-blur-xl transition-[left] duration-200 ${isSidebarCollapsed ? 'left-0 lg:left-20' : 'left-0 lg:left-64'}`}>
      {/* Left side */}
      <div className="flex items-center gap-4">
        <span className="rounded-full bg-slate-900 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-white">OriginOS</span>
        <div className="hidden items-center gap-2 text-xs text-slate-500 md:flex">
          <Layers className="h-3.5 w-3.5" />
          工作台
        </div>
      </div>

      {/* Right side */}
      <div className="flex items-center gap-4">
        <div className="hidden items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs text-slate-500 shadow-sm md:flex">
          <Search className="h-3.5 w-3.5" />
          Spotlight
        </div>
        {/* Network status */}
        <div className="flex items-center text-slate-400" title="离线">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="M1 1 L15 15" />
            <path d="M2 4 L6 8" />
            <path d="M6 7 L10 11" />
            <path d="M10 10 L14 14" />
          </svg>
        </div>

        {/* Time */}
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <Clock3 className="h-3.5 w-3.5" />
          <span>{currentTime ? currentTime.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit' }) : '--/--'}</span>
          <span>{currentTime ? currentTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '--:--'}</span>
        </div>

        {/* Notifications */}
        <PerceptionStatusButton connectors={connectors} health={health} eventTraces={eventTraces} loading={perceptionLoading} error={perceptionError} onManage={openSenseCenter} />
        <NotificationBell />

        {/* System icons */}
        <div className="flex items-center gap-3">
          <ScheduleButton />
          <button data-tour="settings-button" className="text-slate-500 transition-colors hover:text-slate-950" title="设置" onClick={onOpenSettings}>
            <Settings className="w-3.5 h-3.5" />
          </button>
          <button data-tour="help-guide" className="text-slate-500 transition-colors hover:text-slate-950" title="桌面引导" onClick={onOpenGuide}>
            <HelpCircle className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
    </>
  );
}

type HomeSection = 'overview' | 'projects' | 'apps' | 'agents' | 'skills';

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
  const items: Array<{ id: HomeSection; label: string; icon: typeof Home }> = [
    { id: 'overview', label: '工作概览', icon: Home },
    { id: 'projects', label: '项目', icon: FolderKanban },
    { id: 'apps', label: '工具与能力', icon: LibraryBig },
    { id: 'agents', label: '我的助手', icon: Bot },
    { id: 'skills', label: '自定义技能', icon: WandSparkles },
  ];

  return (
    <aside className={`fixed inset-y-0 left-0 z-50 hidden flex-col border-r border-slate-200/80 bg-[#f8f7f3] px-3 py-4 text-slate-700 transition-[width] duration-200 lg:flex ${isCollapsed ? 'w-20' : 'w-64'}`}>
      <div className="mb-8 flex h-9 items-center gap-3 px-2">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-900 text-sm font-bold text-white shadow-sm">O</div>
        {!isCollapsed && <span className="text-sm font-semibold tracking-tight text-slate-900">OriginOS</span>}
      </div>

      <button
        type="button"
        onClick={onCreateProject}
        className={`mb-6 flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-3 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-800 ${isCollapsed ? 'px-0' : ''}`}
        title="创建项目"
      >
        <CirclePlus className="h-4 w-4 shrink-0" />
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
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${active ? 'bg-white font-medium text-slate-950 shadow-sm ring-1 ring-slate-200/80' : 'text-slate-500 hover:bg-white/70 hover:text-slate-900'}`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!isCollapsed && <span>{item.label}</span>}
            </button>
          );
        })}
      </nav>

      <div className="mt-auto space-y-3">
        {!isCollapsed && (
          <div className="rounded-xl border border-slate-200 bg-white/80 p-3 text-xs leading-relaxed text-slate-500">
            从项目到交付，把 AI 能力放进日常工作。
          </div>
        )}
        <button
          type="button"
          onClick={onToggle}
          className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-sm text-slate-500 transition-colors hover:bg-white hover:text-slate-900 ${isCollapsed ? 'justify-center px-0' : ''}`}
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
  const [activeSection, setActiveSection] = React.useState<HomeSection>('overview');

  const navigateToSection = React.useCallback((section: HomeSection) => {
    setActiveSection(section);
    (document.getElementById(`home-${section}`) ?? document.getElementById('home-overview'))
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#f4f3ee] text-slate-900">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_100%_0%,rgba(208,224,216,0.5),transparent_28%),radial-gradient(circle_at_0%_100%,rgba(231,222,204,0.55),transparent_32%)]" />
      <div className="pointer-events-none absolute inset-0 opacity-45 [background-image:linear-gradient(rgba(100,116,139,0.06)_1px,transparent_1px),linear-gradient(90deg,rgba(100,116,139,0.06)_1px,transparent_1px)] [background-size:32px_32px]" />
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
        onOpenSettings={() => setShowSettings(true)}
        isSidebarCollapsed={isSidebarCollapsed}
      />

      {/* Main Content - a calm, navigable work surface */}
      <div data-tour="main-content" className={`absolute inset-0 px-4 pb-24 pt-16 transition-[padding] duration-200 md:px-8 lg:pr-10 ${isSidebarCollapsed ? 'lg:pl-28' : 'lg:pl-72'} ${isElectronEnv ? 'pt-16' : 'pt-16'}`}>
        <div className="h-full overflow-y-auto">
          <div className="mx-auto max-w-[1600px] py-6">
            <section id="home-overview" data-tour="desktop-overview" className="mb-6 grid gap-4 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">你的工作台</p>
                <h1 className="text-3xl font-semibold tracking-tight text-slate-950 md:text-4xl">今天从哪里开始？</h1>
                <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500">项目、AI 助手和已沉淀的工作能力都在同一处，按需要进入，不打断正在进行的工作。</p>
              </div>
              <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-2xl border border-slate-200/90 bg-white/80 px-4 py-3 shadow-sm backdrop-blur-sm">
                <div className="px-3"><div className="text-xl font-semibold text-slate-900">{projectCount}</div><div className="text-xs text-slate-500">项目</div></div>
                <div className="px-3"><div className="text-xl font-semibold text-slate-900">{userAgents.length}</div><div className="text-xs text-slate-500">助手</div></div>
                <div className="px-3"><div className="text-xl font-semibold text-slate-900">{userSkills.length + HOME_APPS.length}</div><div className="text-xs text-slate-500">能力</div></div>
              </div>
            </section>
            {/* Welcome Section - Show when no projects */}
            {!isLoadingProjects && projects.length === 0 && (
              <div id="home-projects" data-tour="welcome-section" className="scroll-mt-20">
                <WelcomeSection onCreateProject={handleCreateProject} />
              </div>
            )}

            {/* Projects Section */}
            {!isLoadingProjects && projects.length > 0 && (
              <>
                <section id="home-projects" data-tour="projects-section" className="mb-6 scroll-mt-20 overflow-hidden rounded-2xl border border-slate-200/90 bg-white/85 p-6 shadow-sm backdrop-blur-xl md:p-8">
                  <div className="mb-8 flex flex-col gap-6 xl:flex-row xl:items-end xl:justify-between">
                    <div>
                      <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium uppercase tracking-[0.18em] text-slate-500">
                        <FolderOpen className="h-3.5 w-3.5" />
                        Workspace Hub
                      </div>
                      <h2 className="text-2xl font-semibold tracking-tight text-slate-950 md:text-3xl">
                        我的项目桌面
                      </h2>
                      <p className="mt-2 text-slate-500">
                        {projects.length} 个项目已加载。选择一个项目继续工作，或创建新的工作空间。
                      </p>
                    </div>
                    <Button onClick={handleCreateProject} variant="default" size="lg" className="rounded-2xl px-6">
                      + 创建新项目
                    </Button>
                  </div>

                  <div className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-3">
                    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-5">
                      <div className="text-xs font-medium uppercase tracking-[0.18em] text-slate-400">活跃项目</div>
                      <div className="mt-3 text-3xl font-semibold text-slate-950">{activeProjectCount}</div>
                      <div className="mt-2 text-sm text-slate-500">已完成访谈并可进入工作区</div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-5">
                      <div className="text-xs font-medium uppercase tracking-[0.18em] text-slate-400">待继续访谈</div>
                      <div className="mt-3 text-3xl font-semibold text-slate-950">{draftProjectCount}</div>
                      <div className="mt-2 text-sm text-slate-500">草稿项目仍会保留在桌面上</div>
                    </div>
                    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-5">
                      <div className="text-xs font-medium uppercase tracking-[0.18em] text-slate-400">最近更新</div>
                      <div className="mt-3 text-xl font-semibold text-slate-950">{recentProject?.name ?? '暂无项目'}</div>
                      <div className="mt-2 text-sm text-slate-500">{recentProject ? formatRelativeTime(recentProject.lastModified) : '创建后将显示在这里'}</div>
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

            {!isLoadingProjects && (
              <>
                {/* Home Apps Section */}
                <section id="home-apps" data-tour="apps-section" className="mb-6 scroll-mt-20 rounded-2xl border border-slate-200/90 bg-white/85 p-6 shadow-sm backdrop-blur-xl md:p-8">
                  <div className="mb-6 flex items-center justify-between">
                    <div>
                      <h2 className="text-xl font-semibold text-slate-950">
                        工具与能力
                      </h2>
                      <p className="mt-1 text-sm text-slate-500">选择需要的能力直接开始，不必记住入口位置。</p>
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
                          } else if (app.action === 'open-sense-center') {
                            openSenseCenter();
                          } else if (app.action === 'open-task-board') {
                            openSupervisorTaskBoard();
                          }
                        }}
                        action="launch"
                        tourId={app.id}
                      />
                    ))}
                  </div>
                </section>

                {/* User-created Agents Section */}
                {userAgents.filter(a => a.agentType === 'assistant' || a.agentType === 'unknown').length > 0 && (
                  <section id="home-agents" data-tour="agents-section" className="mb-6 scroll-mt-20 rounded-2xl border border-slate-200/90 bg-white/85 p-6 shadow-sm backdrop-blur-xl md:p-8">
                    <div className="flex items-center justify-between mb-6">
                      <h2 className="text-xl font-semibold text-slate-950">
                        AI 助手
                      </h2>
                      <span className="text-sm text-muted-foreground">
                        {userAgents.filter(a => a.agentType === 'assistant' || a.agentType === 'unknown').length} 个助手
                      </span>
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
                              { position: { width: 800, height: 600 }, metadata: { entryType: agent.agentType || 'agent', entryId: agent.id, sessionId: agent.id, projectId: agent.id } }
                            );
                          }}
                          action="launch"
                          onDelete={() => handleDeleteAgent(agent.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {/* User-created Role Agents Section */}
                {userAgents.filter(a => a.agentType === 'role-agent').length > 0 && (
                  <section data-tour="agents-section" className="mb-6 rounded-2xl border border-slate-200/90 bg-white/85 p-6 shadow-sm backdrop-blur-xl md:p-8">
                    <div className="flex items-center justify-between mb-6">
                      <h2 className="text-xl font-semibold text-slate-950">
                        角色助手
                      </h2>
                      <span className="text-sm text-muted-foreground">
                        {userAgents.filter(a => a.agentType === 'role-agent').length} 个角色
                      </span>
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

                {/* User-created Skills Section */}
                {userSkills.length > 0 && (
                  <section id="home-skills" data-tour="skills-section" className="mb-6 scroll-mt-20 rounded-2xl border border-slate-200/90 bg-white/85 p-6 shadow-sm backdrop-blur-xl md:p-8">
                    <div className="flex items-center justify-between mb-6">
                      <h2 className="text-xl font-semibold text-slate-950">
                        自定义技能
                      </h2>
                      <span className="text-sm text-muted-foreground">
                        {userSkills.length} 个技能
                      </span>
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
              </>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Dock - Fixed at center (web only; Electron uses dedicated BrowserWindow) */}
      {!isElectronEnv && <Dock forceExpanded={dockGuideHighlight} />}

      {/* App Window Container */}
      <AppWindowContainer />
      <SystemNotificationToastHost onActivate={handleNotificationActivation} />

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
