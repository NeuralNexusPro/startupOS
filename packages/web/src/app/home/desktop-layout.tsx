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
  Wifi,
  WifiOff,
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
import { parseBatchIssueTarget, type BatchIssueTarget } from '@/services/agent-collaboration/batch-notification';
import { AppWindowManager } from '@/services/AppWindowManager';
import { SupervisorTaskBoardWindow } from '@/components/os/task-board';
import { MemoryCenter } from '@/components/os/memory';
import useDockStore from '@/store/dockStore';
import { AgentCollaborationBuilder } from '@/components/os/agent-collaboration/AgentCollaborationBuilder';
import { usePerceptionStore } from '@/store/perceptionStore';
import { useSpotlightStore } from '@/store/spotlightStore';
import { useThemeStore } from '@/store/themeStore';

// ============================================================================
// Component: Top Menu Bar
// ============================================================================

type HomeSection = 'projects' | 'apps' | 'agents' | 'skills' | 'memory' | 'agent-collaboration' | 'task-board' | 'sense-center' | 'automation';

const homeItems: Array<{ id: Exclude<HomeSection, 'task-board' | 'sense-center' | 'automation'>; label: string; icon: typeof FolderKanban }> = [
  { id: 'projects', label: '项目', icon: FolderKanban },
  { id: 'apps', label: '应用', icon: Library },
  { id: 'agents', label: '我的助手（角色）', icon: Bot },
  { id: 'agent-collaboration', label: '构建 Agent 协作', icon: Network },
  { id: 'skills', label: '自定义技能', icon: Wand2 },
  { id: 'memory', label: '我的记忆', icon: BrainCircuit },
];

function TopMenuBar({
  activeSection,
  onNavigate,
  onOpenGuide,
  onOpenSenseCenter,
  onOpenSettings,
  isSidebarCollapsed,
  isMacElectron,
}: {
  activeSection: HomeSection;
  onNavigate: (section: HomeSection) => void;
  onOpenGuide: () => void;
  onOpenSenseCenter: () => void;
  onOpenSettings: () => void;
  isSidebarCollapsed: boolean;
  isMacElectron: boolean;
}) {
  // Keep the server render and the first client render identical. Reading the
  // wall clock in the state initializer can cross a minute boundary during
  // hydration and make React replace the whole desktop document.
  const [currentTime, setCurrentTime] = React.useState<Date | null>(null);
  const [isOnline, setIsOnline] = React.useState<boolean>(true);
  const connectors = usePerceptionStore((state) => state.connectors);
  const health = usePerceptionStore((state) => state.health);
  const eventTraces = usePerceptionStore((state) => state.eventTraces);
  const perceptionLoading = usePerceptionStore((state) => state.loading);
  const perceptionError = usePerceptionStore((state) => state.error);
  const loadPerception = usePerceptionStore((state) => state.load);
  const theme = useThemeStore((state) => state.theme);
  const initializeTheme = useThemeStore((state) => state.initialize);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);
  const openSpotlight = useSpotlightStore((state) => state.open);

  React.useEffect(() => {
    setCurrentTime(new Date());
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  React.useEffect(() => {
    const syncNetworkStatus = () => setIsOnline(navigator.onLine);
    syncNetworkStatus();
    window.addEventListener('online', syncNetworkStatus);
    window.addEventListener('offline', syncNetworkStatus);
    return () => {
      window.removeEventListener('online', syncNetworkStatus);
      window.removeEventListener('offline', syncNetworkStatus);
    };
  }, []);

  React.useEffect(() => { void loadPerception(); }, [loadPerception]);
  React.useEffect(() => { initializeTheme(); }, [initializeTheme]);

  return (
    <>
    <div className={`native-drag-region fixed top-0 right-0 z-40 flex h-14 items-center justify-between border-b border-border bg-background/95 px-2 sm:px-5 backdrop-blur-xl transition-[left] duration-200 ${isMacElectron ? 'pl-20 lg:pl-5' : ''} ${isSidebarCollapsed ? 'left-0 lg:left-20' : 'left-0 lg:left-64'}`}>
      {/* Left side */}
      <div className="flex items-center gap-2 lg:gap-4">
        <div className="flex items-center gap-2" aria-label="OriginOS">
          <span className="originos-mark h-6 w-6" aria-hidden="true"><img src={originosIcon.src} alt="" /></span>
          <span className="originos-wordmark hidden sm:inline">OriginOS</span>
        </div>
        <select
          aria-label="首页导航"
          value={activeSection}
          onChange={(event) => onNavigate(event.currentTarget.value as HomeSection)}
          className="native-no-drag h-9 rounded-md border border-border bg-background px-2 text-xs text-foreground focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
        >
          {homeItems.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          <option value="task-board">任务看板</option>
          <option value="sense-center">感知与连接</option>
          <option value="automation">自动化</option>
        </select>
        <div className="hidden items-center gap-2 text-xs text-muted-foreground lg:flex">
          <Layers className="h-3.5 w-3.5" />
          工作台
        </div>
      </div>

      {/* Right side */}
      <div className="native-no-drag flex items-center gap-1 sm:gap-2 lg:gap-4">
        <button
          type="button"
          onClick={openSpotlight}
          title={isMacElectron ? '打开 Spotlight (⌘K)' : '打开 Spotlight (Ctrl+K)'}
          className="hidden cursor-pointer items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground shadow-sm transition-colors hover:bg-secondary/70 hover:text-foreground lg:flex"
        >
          <Search className="h-3.5 w-3.5" />
          Spotlight
        </button>
        {/* Network status */}
        <div
          className={`topbar-status-icon hidden sm:inline-flex ${isOnline ? 'text-muted-foreground' : 'text-amber-500'}`}
          title={isOnline ? '网络已连接' : '网络已离线'}
          aria-label={isOnline ? '网络已连接' : '网络已离线'}
        >
          {isOnline ? <Wifi className="h-4 w-4" /> : <WifiOff className="h-4 w-4" />}
        </div>

        {/* Time */}
        <div className="hidden items-center gap-2 text-xs text-muted-foreground md:flex">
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

function HomeSidebar({
  activeSection,
  isCollapsed,
  isMacElectron,
  onCreateProject,
  onNavigate,
  onToggle,
}: {
  activeSection: HomeSection;
  isCollapsed: boolean;
  isMacElectron: boolean;
  onCreateProject: () => void;
  onNavigate: (section: HomeSection) => void;
  onToggle: () => void;
}) {
  return (
    <aside className={`fixed inset-y-0 left-0 z-50 hidden flex-col overflow-hidden border-r border-border bg-secondary/45 px-3 pb-4 text-foreground transition-[width] duration-200 lg:flex ${isMacElectron ? 'pt-12' : 'pt-4'} ${isCollapsed ? 'w-20' : 'w-64'}`}>
      {isMacElectron && (
        <div className="native-drag-region absolute inset-x-0 top-0 h-11" aria-hidden="true" />
      )}
      <div className="native-drag-region mb-8 flex h-9 items-center gap-3 overflow-hidden whitespace-nowrap px-2">
        <div className="originos-mark h-9 w-9 shrink-0" aria-hidden="true"><img src={originosIcon.src} alt="" /></div>
        {!isCollapsed && <span className="originos-wordmark whitespace-nowrap text-base">OriginOS</span>}
      </div>

      <button
        type="button"
        onClick={onCreateProject}
        className={`brand-gradient mb-6 flex items-center justify-center gap-2 overflow-hidden whitespace-nowrap rounded-lg px-3 py-2.5 text-sm font-medium transition-[filter,transform] hover:-translate-y-px ${isCollapsed ? 'px-0' : ''}`}
        title="创建项目"
      >
        <PlusCircle className="h-4 w-4 shrink-0" />
        {!isCollapsed && <span className="whitespace-nowrap">新建项目</span>}
      </button>

      <nav className="space-y-1" aria-label="首页导航">
        {homeItems.map((item) => {
          const Icon = item.icon;
          const active = item.id === activeSection;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onNavigate(item.id)}
              aria-current={active ? 'page' : undefined}
              title={isCollapsed ? item.label : undefined}
              className={`flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${active ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!isCollapsed && <span className="whitespace-nowrap">{item.label}</span>}
            </button>
          );
        })}
      </nav>

      <div className="mt-6 border-t border-border pt-4">
        {!isCollapsed && <p className="mb-2 overflow-hidden whitespace-nowrap px-3 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">系统</p>}
        <div className="space-y-1">
          <button
            type="button"
            onClick={() => onNavigate('task-board')}
            aria-current={activeSection === 'task-board' ? 'page' : undefined}
            title={isCollapsed ? '任务看板' : undefined}
            className={`flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'task-board' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <TableProperties className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span className="whitespace-nowrap">任务看板</span>}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sense-center')}
            aria-current={activeSection === 'sense-center' ? 'page' : undefined}
            title={isCollapsed ? '感知与连接' : undefined}
            className={`flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'sense-center' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <Radio className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span className="whitespace-nowrap">感知与连接</span>}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('automation')}
            aria-current={activeSection === 'automation' ? 'page' : undefined}
            title={isCollapsed ? '自动化' : undefined}
            className={`flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${isCollapsed ? 'justify-center px-0' : ''} ${activeSection === 'automation' ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'}`}
          >
            <CalendarClock className="h-4 w-4 shrink-0" />
            {!isCollapsed && <span className="whitespace-nowrap">自动化</span>}
          </button>
        </div>
      </div>

      <div className="mt-auto space-y-3">
        <button
          type="button"
          onClick={onToggle}
          className={`flex w-full items-center gap-3 overflow-hidden whitespace-nowrap rounded-xl px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-card hover:text-foreground ${isCollapsed ? 'justify-center px-0' : ''}`}
          title={isCollapsed ? '展开导航' : '收起导航'}
        >
          {isCollapsed ? <ChevronRight className="h-4 w-4 shrink-0" /> : <ChevronLeft className="h-4 w-4 shrink-0" />}
          {!isCollapsed && <span className="whitespace-nowrap">收起导航</span>}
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
  agentsLoading?: boolean;
  agentLoadError?: boolean;
  reloadAgents?: () => void;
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
  const isMacElectron = isElectronEnv && typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
  const [taskBoardRun, setTaskBoardRun] = React.useState<{
    definitionId: string; runId: string; batchItem?: BatchIssueTarget; activation?: number;
  }>();
  const activation = React.useRef(0);

  const collaborationLeave = React.useRef<((proceed: () => void) => void) | null>(null);
  const afterLeaving = React.useCallback((proceed: () => void) => {
    if (collaborationLeave.current) collaborationLeave.current(proceed);
    else proceed();
  }, []);

  const openCollaborationNotification = React.useCallback((target: { entryId: string; runId?: string; batchItem?: BatchIssueTarget }) => {
    const { entryId: definitionId, runId } = target;
    if (!runId) return;
    afterLeaving(() => {
      setTaskBoardRun({ definitionId, runId, batchItem: target.batchItem, activation: ++activation.current });
      setActiveSection('task-board');
    });
  }, [afterLeaving]);

  React.useEffect(() => {
    const activate = (event: Event) => {
      const target = (event as CustomEvent<unknown>).detail;
      if (!target || typeof target !== 'object') return;
      const value = target as Record<string, unknown>;
      if (value['entryType'] === 'agent-collaboration' && typeof value['entryId'] === 'string'
        && typeof value['runId'] === 'string') {
        void openCollaborationNotification({ entryId: value['entryId'], runId: value['runId'],
          batchItem: parseBatchIssueTarget(value['batchItem']) });
      }
    };
    window.addEventListener('originos:notification-activate', activate);
    return () => window.removeEventListener('originos:notification-activate', activate);
  }, [openCollaborationNotification]);

  const navigateToSection = React.useCallback((section: HomeSection) => {
    if (section === 'agent-collaboration' && section === activeSection) return;
    afterLeaving(() => {
      if (section === 'task-board') setTaskBoardRun(undefined);
      setActiveSection(section);
    });
  }, [activeSection, afterLeaving]);
  const building = activeSection === 'agent-collaboration';
  const dockSide = useDockStore(state => state.dockSide);
  const board = activeSection === 'task-board';
  const reserveDock = (building || board) && !isElectronEnv && dockSide !== 'bottom';
  const inset = reserveDock && dockSide === 'right' ? 'pl-4 pr-16 md:pl-8'
    : reserveDock ? 'pl-16 pr-4 md:pr-8 lg:pr-10' : 'px-4 md:px-8 lg:pr-10';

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
      description: '发起协作任务，跟进项目进展，查看并验收交付物。',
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
        isMacElectron={isMacElectron}
        onCreateProject={() => void handleCreateProject()}
        onNavigate={navigateToSection}
        onToggle={() => setIsSidebarCollapsed((collapsed) => !collapsed)}
      />
      {/* Top Menu Bar */}
      <TopMenuBar
        activeSection={activeSection}
        onNavigate={navigateToSection}
        onOpenGuide={() => setShowDesktopOnboarding(true)}
        onOpenSenseCenter={() => navigateToSection('sense-center')}
        onOpenSettings={() => setShowSettings(true)}
        isSidebarCollapsed={isSidebarCollapsed}
        isMacElectron={isMacElectron}
      />

      {/* Main Content - a calm, navigable work surface */}
      <div data-tour="main-content" className={`absolute inset-0 ${inset} ${(building || board) && (isElectronEnv || reserveDock) ? 'pb-4' : isElectronEnv ? 'pb-10' : 'pb-24'} pt-16 transition-[padding] duration-200 ${isSidebarCollapsed ? 'lg:pl-28' : 'lg:pl-72'}`}>
        <div className="h-full overflow-y-auto">
          <div className={board ? 'flex h-full w-full flex-col' : building ? 'h-full w-full pt-3' : 'w-full py-6'}>
            <section id={`home-${activeSection}`} data-tour="desktop-overview" className={board ? 'mb-5 pt-3 [@media(max-height:620px)]:sr-only' : building ? 'sr-only' : 'mb-6'}>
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
                          } else if (app.type === 'agent' && app.agentId && app.agentType) {
                            AppWindowManager.getInstance().openComponentWindow(
                              `agent-dialog-${app.agentId}`,
                              app.name,
                              AgentDialogContent,
                              { agentId: app.agentId, agentName: app.name, agentType: app.agentType },
                              {
                                position: { width: 1100, height: 720 },
                                constraints: { minWidth: 700, minHeight: 480 },
                                metadata: { entryType: 'agent', entryId: app.agentId, sessionId: app.agentId, projectId: app.agentId },
                              },
                            );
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
                              { position: { width: 1200, height: 800 }, metadata: { entryType: 'role-agent', entryId: agent.id, sessionId: agent.id, projectId: agent.id } }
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
                        <Button size="sm" className="brand-gradient rounded-xl" onClick={() => handleSkillLaunch('role-agent-creator', '创建角色')}>
                          <PlusCircle className="mr-1.5 h-3.5 w-3.5" />新增角色
                        </Button>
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
                          icon={'🤖'}
                          color={'from-cyan-500'}
                          onClick={() => {
                            const windowManager = AppWindowManager.getInstance();
                            windowManager.openComponentWindow(
                              `agent-dialog-${agent.id}`,
                              agent.name,
                              AgentDialogContent,
                              { agentId: agent.id, agentName: agent.name, agentType: agent.agentType },
                              { position: { width: 1200, height: 800 }, metadata: { entryType: 'agent', entryId: agent.id, sessionId: agent.id, projectId: agent.id } }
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
              <section className="workspace-panel h-full min-h-[27rem] overflow-hidden">
                <AgentCollaborationBuilder agents={userAgents} leaveGuard={collaborationLeave}
                  agentsLoading={input.agentsLoading} agentLoadError={input.agentLoadError} reloadAgents={input.reloadAgents}
                  onManageAgents={() => navigateToSection('agents')} onOpenTaskBoard={(selection) => {
                  if (selection) void openCollaborationNotification({ entryId: selection.definition.id, runId: selection.runId });
                  else navigateToSection('task-board');
                }} />
              </section>
            )}

            {activeSection === 'task-board' && (
              <section className="workspace-panel min-h-0 flex-1 overflow-hidden">
                <SupervisorTaskBoardWindow key={taskBoardRun ? JSON.stringify(taskBoardRun) : 'all'}
                  initialRun={taskBoardRun && { definitionId: taskBoardRun.definitionId, runId: taskBoardRun.runId }}
                  initialItem={taskBoardRun?.batchItem}
                  onBuild={() => navigateToSection('agent-collaboration')} />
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
