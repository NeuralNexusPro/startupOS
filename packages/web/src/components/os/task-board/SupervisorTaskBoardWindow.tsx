'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { openLocalFile } from '@originos/core/lib/integrations/electron/local-fs';
import { getCollaborationTopology, createCollaborationSession, executeCollaborationSession } from '@originos/core/lib/integrations/electron/services/collaboration';
import { normalizeRuntimeLLMConfig } from '@originos/core/lib/integrations/pi-agent/client';
import { sanitizeAgentDisplayContent } from '@originos/core/lib/integrations/pi-agent/display-content';
import { MultiAgentLauncher, type FormalHitlReplyRequest } from '@originos/core/modules/collaboration-runtime/ui/MultiAgentLauncher';
import { useCollaborationUi } from '@originos/core/modules/collaboration-runtime/ui/store';
import { TopologyGraph } from '@originos/core/modules/collaboration-runtime/ui/TopologyGraph';
import {
  Database,
  FileText,
  FolderKanban,
  History,
  Loader2,
  MessageSquare,
  Network,
  PanelLeftClose,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';

import { useFileUpload } from '@/lib/hooks/use-file-upload';
import { boardApi, expiredTask, type BoardProjection, type BoardTask, type BoardRun, type RunRef } from '@/services/agent-collaboration/board';
import { AppWindowManager } from '@/services/AppWindowManager';
import { useSettingsStore } from '@/store/settingsStore';

import { ProjectWorkspace, WorkspaceWindow } from '@/components/os/workspace';
import { Button } from '@/components/ui/button';
import { ChatComposerLayout, ChatComposerSpacer } from '@/components/ui/chat-composer-layout';
import { ChatInputBar } from '@/components/ui/chat-input-bar';
import { MarkdownContent, AskUserQuestionComponent, parseAskUserQuestion, removeYamlBlock } from '@/components/ui/chat-message';
import { DeliverableFiles } from '@/components/workbench/DeliverableFiles';
import { ReadOnlyMarkdown } from '@/components/workbench/DeliverableWorkbench';

import { BatchItems, useBatchParent } from './BatchItems';
import { boardTasks, canRetryTask, deliveryCards, type MainTask } from './boardTasks';
import { RunReceipt } from './RunReceipt';
import { TaskConversation } from './TaskConversation';
import { BatchCounts, TaskKanban, formatTime, runLabel, taskStatus } from './TaskKanban';
import { useBoardRuns, runKey, problem, lostRunAccess } from './useBoardRuns';
import { collaborationKey, useCollaborationCatalog, useCollaborationHistory } from './useCollaborationCatalog';
import { batchFor, useTaskDrawer } from './useTaskDrawer';
import { WorkerSessionEntry, WorkerSessionPanel } from './WorkerSession';

import type { BatchIssueTarget } from '@/services/agent-collaboration/batch-notification';
import type { SupervisorTaskBoardProject, SupervisorTaskBoardTask } from '@originos/core/modules/collaboration-runtime/facade';
import type { CollaborationTopology, RuntimeEvent } from '@originos/core/modules/collaboration-runtime/session/types';

function taskValue(value: unknown, empty: string): string {
  if (value === undefined || value === null || value === '') {return empty;}
  if (typeof value === 'string') {return value;}
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const request = record['request'];
    const acceptance = record['acceptanceCriteria'];
    if (typeof request === 'string') {
      return [request, typeof acceptance === 'string' ? `\n验收标准：${acceptance}` : ''].join('');
    }
  }
  return JSON.stringify(value, null, 2);
}

export function resolveProjectArtifactPath(ref: string, projectId: string): string | null {
  const normalized = ref.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/');
  const projectMarker = `/data/projects/${projectId}/`;
  const markerIndex = normalized.indexOf(projectMarker);
  const relative = markerIndex >= 0
    ? normalized.slice(markerIndex + projectMarker.length)
    : normalized.startsWith(`data/projects/${projectId}/`)
      ? normalized.slice(`data/projects/${projectId}/`.length)
      : normalized.startsWith(`projects/${projectId}/`)
        ? normalized.slice(`projects/${projectId}/`.length)
      : normalized.replace(/^\.\//u, '');
  if (!relative || relative.startsWith('/') || /^[a-zA-Z]:\//u.test(relative) || relative.split('/').some((segment) => segment === '..')) {return null;}
  return relative;
}

function productWindowKey(value: string): string {
  let hash = 0;
  for (const character of value) {hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0;}
  return Math.abs(hash).toString(36);
}

export async function openTaskArtifact(task: SupervisorTaskBoardTask, ref: string): Promise<boolean> {
  let resolvedRef = ref;
  if (ref.startsWith('artifact://')) {
    const response = await fetch('/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resolve-artifact', projectId: task.projectId, artifactRef: ref }),
    });
    const payload = await response.json() as { path?: string; error?: string };
    if (!response.ok || !payload.path) {throw new Error(payload.error ?? '无法解析任务产物');}
    resolvedRef = payload.path;
  }
  const filePath = resolveProjectArtifactPath(resolvedRef, task.projectId);
  if (!filePath) {return false;}
  if (!filePath.toLowerCase().endsWith('.md')) {
    await openLocalFile(`projects/${task.projectId}/${filePath}`);
    return true;
  }
  AppWindowManager.getInstance().openComponentWindow(
    `task-artifact-${task.projectId}-${productWindowKey(filePath)}`,
    `${task.projectName} · ${filePath.split('/').at(-1) ?? '任务产物'}`,
    WorkspaceWindow,
    {
      projectId: task.projectId,
      projectName: task.projectName,
      entryType: 'project',
      entryId: task.projectId,
      ontologyId: `ontology-${task.projectId}`,
      initialFilePath: filePath,
    },
    {
      position: { width: 1100, height: 760 },
      constraints: { minWidth: 800, minHeight: 600 },
      metadata: { entryType: 'project-file', entryId: filePath, projectId: task.projectId },
    },
  );
  return true;
}

export function openTaskData(task: SupervisorTaskBoardTask): void {
  AppWindowManager.getInstance().openComponentWindow(
    `project-data-${task.projectId}`,
    `${task.projectName} · 数据`,
    ProjectWorkspace,
    { projectId: task.projectId, projectName: task.projectName, ontologyId: `ontology-${task.projectId}` },
    {
      position: { width: 1200, height: 800 },
      constraints: { minWidth: 800, minHeight: 600 },
      metadata: { entryType: 'project-workspace', entryId: task.projectId, projectId: task.projectId },
    },
  );
}

interface SupervisorTaskBoardWindowProps {
  initialProjectId?: string;
  initialProjectName?: string;
  initialRun?: RunRef;
  initialItem?: BatchIssueTarget;
  onBuild?: () => void;
}

export function restoredConversationEvents(project: SupervisorTaskBoardProject | undefined): {
  sessionId?: string;
  events: RuntimeEvent[];
} {
  if (!project) {return { events: [] };}
  const pending = project.tasks.find((task) => task.status === 'waiting_hitl' && task.acceptance);
  const conversation = pending
    ? project.conversations.find((item) => item.sessionId === pending.sessionId)
    : project.conversations[0];
  const sessionId = pending?.sessionId ?? conversation?.sessionId ?? project.tasks[0]?.sessionId;
  if (!sessionId) {return { events: [] };}
  const events: RuntimeEvent[] = (conversation?.entries ?? []).map((entry, index) => ({
    id: `restored:${entry.id}`,
    sessionId,
    seq: index + 1,
    type: entry.role === 'user' ? 'USER_INPUT' : entry.role === 'supervisor' ? 'ASSISTANT_MESSAGE' : 'AGENT_THINKING',
    source: entry.role === 'user' ? 'user' : 'supervisor',
    payload: entry.role === 'user' ? { message: entry.content } : entry.role === 'supervisor' ? { content: entry.content } : { message: entry.content },
    timestamp: entry.timestamp,
  }));
  for (const task of project.tasks) {
    if (task.sessionId !== sessionId || task.status !== 'waiting_hitl' || !task.acceptance || !task.runId) {continue;}
    events.push({
      id: `formal-hitl:${task.acceptance.requestId}`,
      sessionId,
      seq: events.length + 1,
      type: 'HUMAN_REVIEW_REQUEST',
      source: 'supervisor',
      payload: {
        question: task.acceptance.question,
        agentId: task.assignedTo,
        runId: task.runId,
        requestId: task.acceptance.requestId,
        attemptId: task.acceptance.attemptId,
        leaseEpoch: task.acceptance.leaseEpoch,
        options: task.acceptance.options,
      },
      timestamp: task.createdAt,
    });
  }
  return { sessionId, events };
}

export const SupervisorTaskBoardWindow = ({ initialProjectId, initialProjectName, initialRun, initialItem, onBuild }: SupervisorTaskBoardWindowProps): React.ReactElement => {
  const [projection, setProjection] = useState<BoardProjection>();
  const [accessLost, setAccessLost] = useState(false);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [parentKey, setParentKey] = useState<string>();
  const [definitionFilter, setDefinitionFilter] = useState<string>();
  const [projectFilter, setProjectFilter] = useState(initialProjectId ?? 'all');
  const [activeView, setActiveView] = useState<'board' | 'topology'>('board');
  const [topology, setTopology] = useState<CollaborationTopology | null>(null);
  const [topologyLoading, setTopologyLoading] = useState(false);
  const [topologyError, setTopologyError] = useState<string>();
  const [conversationCollapsed, setConversationCollapsed] = useState(false);
  const [compose, setCompose] = useState(false);
  const [notice, setNotice] = useState<RunRef>();
  const [receipt, setReceipt] = useState('');
  const [history, setHistory] = useState<BoardRun[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [paging, setPaging] = useState(false);
  const pages = useRef(1);
  const sequence = useRef(0);
  const generation = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    if (!root.current || typeof ResizeObserver === 'undefined') {return;}
    const observer = new ResizeObserver(([entry]) => { if (entry) {setCompact(entry.contentRect.width < 860);} });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  const currentProject = projection?.projects.find(project => project.projectId === projectFilter);
  const standaloneProject = currentProject?.source === 'standalone' || Boolean(currentProject?.standaloneRun)
    || (!currentProject?.source && currentProject?.tasks.some(task => task.source === 'standalone'));
  const supervisorId = projection && !standaloneProject && projectFilter !== 'all' ? currentProject?.projectId ?? initialProjectId : undefined;
  const getEffectiveConfig = useSettingsStore((state) => state.getEffectiveConfig);
  const loadSettings = useSettingsStore((state) => state.loadFromServer);
  const activities = useCollaborationUi((state) => state.activities);
  const recentlyActiveAgents = useCollaborationUi((state) => state.recentlyActiveAgents);
  const topologyActivities = useMemo(() => {
    const merged = { ...activities };
    const tasks = projection?.projects.find((project) => project.projectId === supervisorId)?.tasks ?? [];
    for (const task of tasks) {
      if (!task.assignedTo || merged[task.assignedTo]) {continue;}
      if (task.status === 'running' || task.status === 'assigned') {
        merged[task.assignedTo] = { agentId: task.assignedTo, status: 'running', lastUpdated: task.createdAt, message: task.title };
      } else if (task.status === 'blocked' || task.status === 'waiting_hitl') {
        merged[task.assignedTo] = { agentId: task.assignedTo, status: 'waiting', lastUpdated: task.createdAt, message: task.title };
      }
    }
    return merged;
  }, [activities, supervisorId, projection]);
  const restoredConversation = useMemo(() => restoredConversationEvents(supervisorId ? currentProject : undefined), [currentProject, supervisorId]);

  const load = useCallback(async (): Promise<void> => {
    const id = ++sequence.current;
    setLoading(true);
    try {
      const page = await boardApi.projection(initialProjectId ? { projectId: initialProjectId } : {});
      if (id !== sequence.current) {return;}
      let next = page.nextCursor;
      const extra: BoardRun[] = [];
      for (let index = 1; next && index < pages.current; index++) {
        const older = await boardApi.projection({ cursor: next });
        if (id !== sequence.current) {return;}
        extra.push(...older.standaloneRuns ?? []);
        next = older.nextCursor;
      }
      setProjection(page); setHistory(extra); setCursor(next); setError(undefined); setAccessLost(false);
    } catch (reason) {
      if (id === sequence.current) {
        setError(problem(reason));
        if (lostRunAccess(reason)) {setAccessLost(true);}
      }
    } finally {
      if (id === sequence.current) {setLoading(false);}
    }
  }, [initialProjectId]);
  const runs = useBoardRuns(initialRun, load);
  const selectedRun = runs.detail ?? (!runs.selected && currentProject?.standaloneRun ? { ...currentProject.standaloneRun, tasks: currentProject.tasks } : undefined);
  const denied = runs.selected ? runs.accessLost : accessLost;
  const drawer = useTaskDrawer(selectedRun, projection, denied);
  const selectedTask = drawer.task;
  const activeBatch = selectedRun?.tasks.find(task => task.status === 'running' && task.standalone?.items?.length);
  const batchParent = useBatchParent(denied ? undefined : drawer.batchDetail ?? batchFor(selectedRun, activeBatch));
  const unconfirmed = batchParent.state?.parent?.unconfirmedItems;
  const catalog = useMemo(() => {
    const converted = new Set(projection?.projects.flatMap(project => project.standaloneRun ? [runKey(project.standaloneRun)] : []));
    return [...(projection?.standaloneRuns ?? []), ...history].filter(run => {
      const key = runKey(run);
      if (converted.has(key)) {return false;}
      converted.add(key); return true;
    });
  }, [history, projection]);
  const collaborationId = !initialProjectId && projectFilter === 'all' ? runs.selected?.definitionId ?? definitionFilter : undefined;
  const directory = useCollaborationCatalog(!initialProjectId, catalog, runs.detail);
  const historyScope = useCollaborationHistory(collaborationId, catalog, Boolean(cursor));
  const more = cursor;
  const allTasks = useMemo(() => boardTasks(projection?.projects ?? [], catalog), [projection, catalog]);
  const taskCount = allTasks.length;
  async function nextPage(): Promise<void> {
    if (!more || paging) {return;}
    setPaging(true);
    pages.current++;
    await load();
    setPaging(false);
  }
  function navigate(id: string, ref?: RunRef, definitionId?: string): void {
    ++generation.current;
    if (supervisorId && supervisorId !== id) {useCollaborationUi.getState().reset();}
    pendingIssue.current = undefined; setStaleIssue(false);
    setNotice(undefined); setTopologyLoading(false);
    if (drawer.selection) {drawer.close();}
    setParentKey(undefined); setDefinitionFilter(definitionId); setProjectFilter(id); setQuery(''); setCompose(false); setReceipt('');
    setConversationCollapsed(false); setActiveView('board'); setTopology(null); setTopologyError(undefined);
    runs.select(ref);
  }
  function accepted(ref: RunRef, message: string, owner: number): void {
    if (generation.current === owner) {
      navigate('all', ref, definitionFilter === ref.definitionId ? definitionFilter : undefined); setReceipt(message); setNotice(undefined);
    } else {setNotice(ref);}
    void runs.advance(ref); void load();
  }
  const preferred = selectedRun?.definitionId ?? runs.selected?.definitionId ?? definitionFilter ?? currentProject?.tasks[0]?.standalone?.definitionId;
  const closeConversation = (): void => {
    setCompose(false); setConversationCollapsed(true); trigger.current?.focus();
  };
  const loadTopology = useCallback(async (): Promise<void> => {
    if (!supervisorId) {return;}
    const owner = generation.current;
    setTopologyLoading(true);
    setTopologyError(undefined);
    try {
      const result = await getCollaborationTopology(supervisorId);
      if (owner !== generation.current) {return;}
      if (!result.success) {
        throw new Error(result.error?.message || '尚未生成多 Agent 协同图');
      }
      setTopology(result.data as CollaborationTopology);
    } catch (reason) {
      if (owner !== generation.current) {return;}
      setTopology(null);
      setTopologyError(reason instanceof Error ? reason.message : '无法加载多 Agent 协同图');
    } finally {
      if (owner === generation.current) {setTopologyLoading(false);}
    }
  }, [supervisorId]);

  useEffect(() => {
    void loadSettings();
    void load();
  }, [load, loadSettings]);

  useEffect(() => {
    if (activeView !== 'topology' || !supervisorId || topology || topologyLoading || topologyError) {return;}
    void loadTopology();
  }, [activeView, supervisorId, loadTopology, topology, topologyError, topologyLoading]);

  const visibleProjects = runs.selected || selectedRun || collaborationId ? [] : (projection?.projects ?? [])
    .filter(project => projectFilter === 'all' || project.projectId === projectFilter);
  const scopeRuns = collaborationId ? historyScope.runs : catalog;
  const visibleRuns = projectFilter === 'all' && !runs.selected ? scopeRuns : [];
  const hasActiveTasks = !runs.selected && (visibleRuns.some(run => run.tasks.some(task => task.status === 'running')) || visibleProjects.some(project =>
    project.tasks.some((task) => ['planned', 'pending', 'assigned', 'running', 'verifying', 'waiting_hitl', 'reported', 'revision', 'blocked', 'needs_review'].includes(task.status)),
  ));
  useEffect(() => {
    if (!hasActiveTasks) {return;}
    const interval = window.setInterval(() => { if (!document.hidden) {void load();} }, 3000);
    return () => window.clearInterval(interval);
  }, [hasActiveTasks, load]);

  const refreshTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(refreshTimer.current), [supervisorId]);
  const refreshFromRuntimeEvent = useCallback((): void => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => { void load(); }, 200);
  }, [load]);

  const resolveFormalHitl = useCallback(async (request: FormalHitlReplyRequest, answer: string, projectId = supervisorId, sessionId = restoredConversation.sessionId): Promise<boolean> => {
    if (!projectId) {return false;}
    const owner = generation.current;
    setError(undefined);
    const response = await fetch('/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, ...request, answer }),
    });
    const payload = await response.json() as { error?: string };
    if (owner !== generation.current) {return false;}
    if (!response.ok) {
      setError(payload.error ?? '无法提交人工确认');
      return false;
    }
    if (projectId === supervisorId && sessionId && sessionId === restoredConversation.sessionId) {useCollaborationUi.getState().addEvent({
      id: `formal-hitl-response:${request.requestId}:${Date.now()}`,
      sessionId: restoredConversation.sessionId,
      seq: Date.now(),
      type: 'HUMAN_REVIEW_RESPONSE',
      source: 'user',
      payload: { response: answer, requestId: request.requestId },
      timestamp: new Date().toISOString(),
    });}
    await load();
    return true;
  }, [supervisorId, load, restoredConversation.sessionId]);

  const retryFormalRun = useCallback(async (runId: string, projectId = supervisorId): Promise<boolean> => {
    if (!projectId) {return false;}
    const owner = generation.current;
    setError(undefined);
    const response = await fetch('/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'retry-run', projectId, runId }),
    });
    const payload = await response.json() as { error?: string };
    if (owner !== generation.current) {return false;}
    if (!response.ok) {
      setError(payload.error ?? '无法重试任务');
      return false;
    }
    await load();
    return true;
  }, [supervisorId, load]);

  const scoped = Boolean(runs.selected || selectedRun);
  const mainTasks = !collaborationId && projectFilter === 'all' ? allTasks : boardTasks(visibleProjects, visibleRuns);
  const parent = mainTasks.find((item): item is MainTask => 'children' in item && item.key === parentKey);
  const childCards = selectedRun ? deliveryCards(selectedRun.tasks, selectedRun.name, selectedRun) : [];
  // Read the current projection before opening a reminder. Never follow it into a replacement attempt.
  const pendingIssue = useRef(initialItem);
  const [staleIssue, setStaleIssue] = useState(false);
  useEffect(() => {
    const issue = pendingIssue.current;
    if (!issue || !initialRun || !selectedRun || drawer.selection || runKey(selectedRun) !== runKey(initialRun)) { return; }
    pendingIssue.current = undefined;
    const card = childCards.find(entry => entry.task.id === issue.workItemId && entry.task.source === 'standalone'
      && entry.task.runId === initialRun.runId && entry.task.standalone?.definitionId === initialRun.definitionId);
    const row = card?.task.standalone?.items?.find(item => item.itemId === issue.itemId);
    if (!card || row?.attemptId !== issue.attemptId
      || (!row.resumeAction && row.status !== 'unknown' && row.status !== 'running')) {
      setStaleIssue(true);
      return;
    }
    drawer.open(card, row.itemId);
  }, [childCards, drawer, initialRun, selectedRun]);
  const items = scoped ? childCards : parent?.children ?? mainTasks;
  function openParent(item: MainTask): void {
    if (item.run) {navigate('all', item.run, collaborationId); return;}
    setParentKey(item.key); setQuery('');
  }
  const historyLabel = historyScope.runs.length ? '历史运行' : '暂无运行';
  const selectedKey = runs.selected ? runKey(runs.selected) : '';
  const scopeValue = collaborationId ? collaborationKey(collaborationId) : projectFilter;
  function changeScope(id: string): void {
    const flow = directory.options.find(item => collaborationKey(item.id) === id);
    if (flow) {navigate('all', undefined, flow.id); return;}
    const known = projection?.projects.find(project => project.projectId === id);
    navigate(id, known?.standaloneRun);
  }
  function changeRun(key: string): void {
    const run = historyScope.runs.find(item => runKey(item) === key);
    navigate('all', run, collaborationId);
  }
  function refreshBoard(): void {
    directory.refresh();
    if (runs.selected) {void runs.refresh();}
    else if (activeView === 'topology') {void loadTopology();}
    else {void load();}
  }
  const boardContent = <>
    {directory.failed && <p role="alert" className="px-3 py-2 text-sm text-muted-foreground">协作目录加载失败，刷新后重试。</p>}
    {historyScope.error && <p role="alert" className="px-3 py-2 text-sm text-destructive">{historyScope.error}</p>}
    {historyScope.loading && !scoped && <p role="status" className="px-3 py-2 text-sm text-muted-foreground">正在读取协作任务…</p>}
    {staleIssue && <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
      这条提醒对应的执行状态已变化，请查看最新进度。
    </p>}
    {runs.error && <p role="alert" className="px-3 py-2 text-sm text-destructive">{runs.error}</p>}
    {selectedRun && <RunReceipt unconfirmed={unconfirmed} run={selectedRun} advancing={runs.advancing} error={runs.actionError}
      onAdvance={() => void runs.advance(selectedRun)} />}
    {runs.selected && !selectedRun && !runs.error && <p role="status" className="max-h-16 overflow-auto break-words px-3 py-2 text-sm">
      {receipt ? `${receipt} · 任务已受理，正在获取进度…` : '正在读取运行记录…'}
    </p>}
    {loading && !projection && !scoped && <p role="status" className="px-3 py-2 text-sm">正在整理任务…</p>}
    {parent && <div className="flex items-center gap-3 border-b border-border bg-card px-4 py-2 text-sm">
      <h2 className="truncate font-medium">{parent.title}</h2>
      <span className="shrink-0 text-xs text-muted-foreground">子任务 {parent.children.filter(child => child.task.status === 'completed').length}/{parent.children.length}</span>
    </div>}
    <TaskKanban unconfirmed={selectedRun ? unconfirmed : undefined} items={items} onOpen={openParent} query={query}
      selected={drawer.selection?.key} selectedRef={drawer.origin} onSelect={drawer.open} />
  </>;

  const board = (
    <div hidden={Boolean(drawer.viewer)} className={drawer.viewer ? undefined : 'contents'}>
      <div className={!compose ? 'hidden' : compact ? 'absolute inset-0 z-20' : 'w-80 shrink-0'}>
        <TaskConversation open={compose} scope={initialProjectId} preferred={preferred} onClose={closeConversation} onBuild={onBuild}
          onAccepted={accepted} generation={generation.current} />
      </div>
      {supervisorId && (
        <CollaborationConversationPanel
          key={supervisorId}
          compact={compact}
          projectId={supervisorId}
          projectName={initialProjectName ?? currentProject?.projectName ?? '当前项目'}
          collapsed={conversationCollapsed}
          onToggleCollapsed={() => { setConversationCollapsed(current => !current);
            if (!conversationCollapsed) {trigger.current?.focus();}
          }}
          llmConfig={normalizeRuntimeLLMConfig(getEffectiveConfig())}
          onSessionCreated={() => { void load(); }}
          onRuntimeEvent={refreshFromRuntimeEvent}
          initialSessionId={restoredConversation.sessionId}
          initialEvents={restoredConversation.events}
          onFormalHitlReply={resolveFormalHitl}
        />
      )}

      <section className="flex min-w-0 flex-1 flex-col">
        <header className="flex max-h-[50%] shrink-0 flex-wrap items-center gap-2 overflow-auto border-b border-border bg-card p-3 [@media(max-height:440px)]:gap-1 [@media(max-height:440px)]:p-1.5">
          {parent && <Button variant="ghost" size="sm" onClick={() => {setParentKey(undefined); setQuery(''); drawer.close();}}>返回主任务</Button>}
          {runs.selected && <Button variant="ghost" size="sm" onClick={() => navigate(initialProjectId ?? 'all', undefined, definitionFilter)}>
            {initialProjectId ? '返回当前项目' : definitionFilter ? '返回主任务' : '返回全部任务'}
          </Button>}
          {!initialProjectId ? <label className="flex h-9 min-w-0 max-w-60 items-center gap-1.5 rounded-lg border border-border bg-background px-2 text-sm focus-within:ring-2 focus-within:ring-ring [@media(max-height:440px)]:max-w-32">
            <FolderKanban aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="shrink-0 text-xs text-muted-foreground [@media(max-height:440px)]:hidden">{collaborationId ? '协作' : '选择范围'}</span>
            <select aria-label="筛选范围" title="选择项目或 Agent 协作" className="h-full min-w-0 truncate bg-transparent outline-none"
              value={scopeValue} onChange={event => changeScope(event.target.value)}>
              <option value="all">全部任务 · {taskCount}</option>
              {Boolean(projection?.projects.length) && <optgroup label="项目">
                {projection?.projects.map(project => <option key={project.projectId} value={project.projectId}>{project.projectName}</option>)}
              </optgroup>}
              {Boolean(directory.options.length || collaborationId) && <optgroup label="Agent 协作">
                {collaborationId && !directory.options.some(item => item.id === collaborationId) &&
                  <option value={scopeValue}>当前协作</option>}
                {directory.options.map(item => <option key={item.id} value={collaborationKey(item.id)}>{item.name}</option>)}
              </optgroup>}
            </select>
          </label> : !runs.selected && <div>
            <h2 className="max-w-48 truncate text-sm font-semibold">{currentProject?.projectName ?? initialProjectName ?? '当前项目'}</h2>
            <p className="text-xs text-muted-foreground">当前项目 · {taskCount} 个任务</p>
          </div>}
          {collaborationId && <label className="flex h-9 min-w-0 max-w-60 items-center gap-1.5 rounded-lg border border-border bg-background px-2 text-sm focus-within:ring-2 focus-within:ring-ring [@media(max-height:440px)]:max-w-36">
            <History aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <select aria-label="历史运行" title="历史运行" className="h-full min-w-0 truncate bg-transparent outline-none"
              disabled={!selectedKey && !historyScope.runs.length} value={selectedKey} onChange={event => changeRun(event.target.value)}>
              <option value="">{runs.selected ? '全部主任务' : historyLabel}</option>
              {runs.selected && !historyScope.runs.some(run => runKey(run) === selectedKey) &&
                <option value={runKey(runs.selected)}>{selectedRun ? runLabel(selectedRun) : '当前运行'}</option>}
              {historyScope.runs.map(run => <option key={runKey(run)} value={runKey(run)}>{runLabel(run)}</option>)}
            </select>
          </label>}
          {collaborationId && historyScope.more && <Button variant="ghost" size="sm" disabled={historyScope.loading} onClick={historyScope.nextPage}>加载更多运行</Button>}
          {!parent && !collaborationId && !scoped && projectFilter === 'all' && more && <Button variant="ghost" size="sm" disabled={paging} onClick={() => void nextPage()}>加载更多运行</Button>}
          {supervisorId && (
            <div role="tablist" aria-label="项目协作视图" className="flex h-9 items-center rounded-lg bg-slate-100 p-1">
              <button type="button" role="tab" aria-selected={activeView === 'board'} onClick={() => setActiveView('board')}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition ${activeView === 'board' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
                <FolderKanban className="h-3.5 w-3.5" />任务看板
              </button>
              <button type="button" role="tab" aria-selected={activeView === 'topology'} onClick={() => setActiveView('topology')}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition ${activeView === 'topology' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
                <Network className="h-3.5 w-3.5" />协同图
              </button>
            </div>
          )}
          <div className="relative mr-auto min-w-28 flex-1 basis-36 sm:max-w-sm [@media(max-height:440px)]:min-w-9 [@media(max-height:440px)]:basis-9 [@media(max-height:440px)]:focus-within:basis-full">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input aria-label="搜索任务" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索任务、Agent 或来源"
              disabled={activeView === 'topology'}
              className="h-9 w-full rounded-lg border border-border bg-background pl-9 pr-3 text-sm outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50" />
          </div>
          <button type="button" onClick={refreshBoard} disabled={activeView === 'topology' ? topologyLoading : loading}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-sm hover:bg-secondary disabled:opacity-50 [@media(max-height:440px)]:px-2">
            <RefreshCw className={`h-3.5 w-3.5 ${(activeView === 'topology' ? topologyLoading : loading) ? 'animate-spin' : ''}`} /><span className="[@media(max-height:440px)]:sr-only">刷新</span>
          </button>
          <Button ref={trigger} variant={compose ? 'outline' : 'default'} className={`gap-1.5 [@media(max-height:440px)]:px-2 ${compose ? '' : 'brand-gradient'}`} aria-expanded={supervisorId ? !conversationCollapsed : compose}
            onClick={() => supervisorId ? setConversationCollapsed(false) : setCompose(true)}>
            <MessageSquare className="size-4" />{supervisorId ? '发布任务' : runs.selected ? '发起新任务' : '发起任务'}
          </Button>
        </header>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {notice && <Button variant="outline" className="mb-3" onClick={() => navigate('all', notice)}>任务已受理，查看运行</Button>}
          {error && <p role="alert" className="p-3 text-sm text-destructive">{error}</p>}
          {activeView === 'topology' && supervisorId ? (
            <section className="h-full overflow-auto rounded-xl border border-slate-200 bg-white shadow-sm" aria-label="多 Agent 协同图">
              <div className="flex items-center gap-3 border-b border-slate-100 px-4 py-3">
                <span className="grid h-8 w-8 place-items-center rounded-lg bg-violet-50 text-violet-600"><Network className="h-4 w-4" /></span>
                <div className="min-w-0 flex-1"><h2 className="text-sm font-semibold text-slate-800">多 Agent 协同图</h2><p className="mt-0.5 text-[11px] text-slate-500">查看 Supervisor 与 Worker 之间的触发、依赖和通知关系</p></div>
              </div>
              <div className="h-[calc(100%_-_3.75rem)] min-h-[28rem] bg-slate-50">
                {topologyLoading ? <BoardState icon={<Loader2 className="h-5 w-5 animate-spin" />} title="正在加载协同图" />
                  : topology ? <TopologyGraph topology={topology} activities={topologyActivities} recentlyActiveAgents={recentlyActiveAgents} />
                    : <BoardState icon={<Network className="h-5 w-5" />} title="尚未生成协同图" detail={topologyError} />}
              </div>
            </section>
          ) : boardContent}
        </div>
      </section>

      {drawer.selection && !selectedTask && <aside aria-label="任务详情" onKeyDown={event => {if (event.key === 'Escape') {drawer.close();}}} className="absolute inset-y-0 right-0 z-30 w-full max-w-md overflow-auto border-l border-border bg-card p-4 shadow-xl">
        <header className="flex items-center justify-between gap-2">
          <h2 className="font-medium">{drawer.selection.task.title}</h2>
          <Button size="icon" autoFocus variant="ghost" aria-label="关闭任务详情" onClick={drawer.close}><X className="size-4" /></Button>
        </header>
        {drawer.error ? <><p role="alert" className="my-3 text-sm text-destructive">{drawer.error}</p>
          <Button variant="outline" onClick={() => { if (drawer.selection) {drawer.open(drawer.selection);} }}>重新加载</Button></>
          : <p role="status" className="pt-3 text-sm text-muted-foreground">正在读取交付证据…</p>}
      </aside>}
      {selectedTask && (
        <TaskDetail
          key={drawer.selection?.key}
          task={selectedTask}
          run={drawer.selection?.run}
          unconfirmed={unconfirmed}
          readable={Boolean(drawer.sessionTask && !drawer.reviewChanged)}
          workerEntry={selectedTask.source === 'standalone' && <div className="space-y-3">
            {drawer.batchDetail
              ? <BatchItems batch={drawer.batchDetail} parentState={batchParent.state} viewing={Boolean(drawer.viewer)} onView={drawer.showSession}
                initialItemId={drawer.initialItemId}
                onRefresh={() => { batchParent.reload(); void runs.refresh(); void load(); }} />
              : !selectedTask.standalone?.items && selectedTask.status !== 'planned' &&
                <WorkerSessionEntry task={drawer.sessionTask} viewing={Boolean(drawer.viewer)} onView={drawer.showSession} />}
            {drawer.reviewChanged && <p role="status" className="text-xs text-yellow-600">结果已更新，请关闭详情并重新打开核对。</p>}
          </div>}
          onClose={drawer.close}
          onResolveHitl={async (answer, isNote) => {
            if (!selectedTask.runId) {return false;}
            if (selectedTask.standalone) {
              const decision = isNote ? 'revise' : answer === 'approve' ? 'approve' : 'reject';
              await runs.deliver(selectedTask, decision, isNote ? answer : undefined);
            } else {
              const confirmation = selectedTask.acceptance;
              if (!confirmation || !await resolveFormalHitl({
                eventId: `formal-hitl:${confirmation.requestId}`,
                runId: selectedTask.runId,
                requestId: confirmation.requestId,
                attemptId: confirmation.attemptId,
                leaseEpoch: confirmation.leaseEpoch,
                options: confirmation.options,
              }, answer, selectedTask.projectId, selectedTask.sessionId)) {return false;}
            }
            drawer.closeIfCurrent();
            return true;
          }}
          onRetry={async () => {
            if (!selectedTask.runId) {return false;}
            if (selectedTask.standalone) {await runs.deliver(selectedTask);}
            else if (!await retryFormalRun(selectedTask.runId, selectedTask.projectId)) {return false;}
            drawer.closeIfCurrent();
            return true;
          }}
        />
      )}
    </div>
  );
  return (
    <main ref={root} className="task-board-surface relative flex h-full min-h-0 overflow-hidden bg-background text-foreground" aria-label="任务看板">
      {board}
      {drawer.viewer && <WorkerSessionPanel view={drawer.viewer} onBack={drawer.back} />}
    </main>
  );
}

const CollaborationConversationPanel = ({ compact, projectId, projectName, collapsed, onToggleCollapsed, llmConfig, onSessionCreated, onRuntimeEvent, initialSessionId, initialEvents, onFormalHitlReply }: {
  projectId: string;
  projectName: string;
  compact: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  llmConfig: ReturnType<typeof normalizeRuntimeLLMConfig>;
  onSessionCreated: (sessionId: string) => void;
  onRuntimeEvent: () => void;
  initialSessionId?: string;
  initialEvents: readonly RuntimeEvent[];
  onFormalHitlReply: (request: FormalHitlReplyRequest, answer: string) => Promise<boolean>;
}): React.ReactElement => {
  const [session, setSession] = useState(initialSessionId);
  const [launchError, setLaunchError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const fresh = useRef(false);
  const started = useRef(false);
  const alive = useRef(true);
  const config = useRef(llmConfig);
  useEffect(() => {
    alive.current = true;
    let active = true;
    if (!session) {
      setLaunchError('');
      void createCollaborationSession({ projectId, mode: 'system', llmConfig: config.current ?? undefined }).then(result => {
        if (!active) {return;}
        if (!result.success) {throw new Error(result.error?.message ?? '无法准备项目会话');}
        const id = typeof result.data === 'object' && result.data !== null && 'id' in result.data
          ? String((result.data as Record<string, unknown>)['id'] ?? '') : '';
        if (!id) {throw new Error('项目会话未返回标识');}
        fresh.current = true;
        setSession(id);
      }).catch((reason: unknown) => { if (active) {setLaunchError(problem(reason));} });
    }
    return () => {active = false; alive.current = false;};
  // The config belongs to the selected project mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, attempt]);
  const connected = (id: string): void => {
    if (!alive.current) {return;}
    onSessionCreated(id);
    if (!fresh.current || started.current) {return;}
    started.current = true;
    void executeCollaborationSession(id).then(result => {
      if (!alive.current) {return;}
      if (!result.success) {throw new Error(result.error?.message ?? '无法启动项目会话');}
      onRuntimeEvent();
    }).catch((reason: unknown) => { if (alive.current) {setLaunchError(problem(reason));} });
  };
  return (
    <aside className={`flex ${collapsed ? 'w-11' : compact ? 'absolute inset-0 z-20' : 'w-[390px]'} shrink-0 flex-col border-r border-slate-200 bg-white transition-[width] duration-200`} aria-label="协作对话">
      {collapsed && (
        <header className="border-b border-slate-200 px-1.5 py-3">
          <button type="button" onClick={onToggleCollapsed} aria-label="展开协作对话" aria-expanded={false}
            className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700">
            <PanelLeftClose className="h-4 w-4 rotate-180" />
          </button>
        </header>
      )}
      <div className={collapsed ? 'hidden' : 'min-h-0 flex-1'}>
        {(!session || launchError) && <header className="flex items-center justify-between border-b border-border p-3 text-sm">
          <span className="font-medium">{projectName}</span><Button size="icon" variant="ghost" aria-label="收起协作对话" onClick={onToggleCollapsed}><X className="size-4" /></Button>
        </header>}
        {launchError && <div role="alert" className="space-y-2 p-3 text-sm text-destructive">
          <p>{launchError}</p><Button variant="outline" onClick={() => { started.current = false; setLaunchError('');
            if (session) {connected(session);} else {setAttempt(n => n + 1);}
          }}>重试连接</Button>
        </div>}
        {!session && !launchError && <p role="status" className="p-3 text-sm text-muted-foreground">正在准备项目会话…</p>}
        {session && <MultiAgentLauncher
          projectId={projectId}
          projectName={projectName}
          llmConfig={llmConfig ?? undefined}
          conversationOnly
          onCollapse={onToggleCollapsed}
          onSessionCreated={connected}
          onRuntimeEvent={onRuntimeEvent}
          initialSessionId={session}
          initialEvents={initialEvents}
          onFormalHitlReply={onFormalHitlReply}
          uiDeps={{
            MarkdownContent,
            ChatInputBar,
            ChatComposerLayout,
            ChatComposerSpacer,
            AskUserQuestionComponent,
            parseAskUserQuestion,
            removeYamlBlock,
            useFileUpload,
          }}
        />}
      </div>
    </aside>
  );
};

const TaskDeliverables = ({ task, readable }: { task: BoardTask; readable: boolean }): React.ReactElement => {
  const delivery: (BoardTask['standalone'] & { hasFileDelivery?: true }) | undefined = task.standalone;
  const name = delivery?.artifactName ?? '';
  if (delivery?.hasFileDelivery !== true || !task.runId || delivery.items) {
    return <DetailBlock title="交付物" value={name} />;
  }
  const submitted = task.status === 'waiting_hitl' || task.status === 'completed';
  return <section aria-label="交付物" className="space-y-2 text-xs">
    <h3 className="font-semibold">交付物</h3>
    <div className="space-y-2 rounded-xl border bg-muted/30 p-3">
      <p className="break-words">{name}</p>
      {!submitted && <p className="text-muted-foreground">等待交付</p>}
      {submitted && !readable && <p role="status">文件不可用，请重新核对任务。</p>}
      {submitted && readable && <DeliverableFiles query={{ definitionId: delivery.definitionId, runId: task.runId, workItemId: task.id }}
        state={task.status === 'waiting_hitl' ? 'pending_hitl' : 'accepted'}
        revision={delivery.workItemRevision} display={delivery.artifactDisplay ?? 'default'} />}
    </div>
  </section>;
};

const TaskDetail = ({ task, run, unconfirmed, readable, workerEntry, onClose, onResolveHitl, onRetry }: {
  task: BoardTask;
  run?: Omit<BoardRun, 'tasks'>;
  unconfirmed?: number;
  readable: boolean;
  workerEntry: React.ReactNode;
  onClose: () => void;
  onResolveHitl: (answer: string, isNote: boolean) => Promise<boolean>;
  onRetry: () => Promise<boolean>;
}): React.ReactElement => {
  const [reviewText, setReviewText] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState<string>();
  const submitReview = async (answer: string, isNote = false): Promise<void> => {
    if (!answer.trim() || reviewing) {return;}
    setReviewing(true);
    setReviewError(undefined);
    try {
      const accepted = await onResolveHitl(answer.trim(), isNote);
      if (!accepted) {setReviewError('提交未成功，请检查提示后重试。');}
    } catch (reason) {
      setReviewError(reason instanceof Error ? reason.message : '无法提交确认');
    } finally {
      setReviewing(false);
    }
  };
  return (
    <aside className="absolute inset-y-0 right-0 z-30 flex w-full max-w-md flex-col border-l border-border bg-card shadow-xl" aria-label="任务详情" onKeyDown={event => {if (event.key === 'Escape') {onClose();}}}>
      <header className="flex items-start gap-3 border-b border-slate-200 p-4">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-indigo-600">{task.projectName}</p>
          <h2 className="mt-1 line-clamp-2 break-words text-sm font-semibold leading-6" title={task.title}>{task.title}</h2>
        </div>
        <button type="button" autoFocus onClick={onClose} aria-label="关闭任务详情" className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"><X className="h-4 w-4" /></button>
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-auto p-4">
        <BatchCounts task={task} />
        {workerEntry}
        <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-2 text-xs">
          {(run?.taskTitle || task.parentTask) && <><dt className="text-muted-foreground">主任务</dt><dd className="break-words">{run?.taskTitle ?? task.parentTask?.title}</dd></>}
          {run && <><dt className="text-muted-foreground">协作版本</dt><dd>v{run.definitionVersion}</dd></>}
          <dt className="text-slate-400">执行 Agent</dt><dd className="font-medium text-slate-700">{task.agentName ?? task.assignedTo ?? '待分配'}</dd>
          <dt className="text-slate-400">任务状态</dt><dd className="text-slate-700">{taskStatus(task, unconfirmed)}</dd>
          {task.acceptance && <><dt className="text-slate-400">确认主体</dt><dd className="text-slate-700">{task.acceptance.approverName}</dd></>}
          <dt className="text-slate-400">协同目标</dt><dd className="text-slate-700">{task.sessionGoal ?? '未记录'}</dd>
          <dt className="text-slate-400">派发时间</dt><dd className="text-slate-700">{formatTime(task.createdAt)}</dd>
          <dt className="text-slate-400">{task.source === 'standalone' ? '运行编号' : '会话'}</dt><dd className="break-all font-mono text-[11px] text-slate-500">{task.sessionId}</dd>
        </dl>
        <DetailBlock title="任务说明" value={task.description} />
        {task.standalone && <>
          <section>
            <h3 className="mb-2 text-xs font-semibold">Agent 输出</h3>
            <div className="prose prose-sm max-w-none overflow-auto break-words rounded-xl border bg-muted/30 p-3 text-xs dark:prose-invert">
              <ReadOnlyMarkdown text={sanitizeAgentDisplayContent(taskValue(task.output, '等待 Agent 产出'))} />
            </div>
          </section>
          {expiredTask(task) && (!canRetryTask(task)
            ? <DetailBlock title="执行状态待确认" value="任务长时间未更新，尚未确认执行是否结束。请刷新查看最新状态，避免重复执行。" />
            : <DetailBlock title="执行超时" value="上一次执行已超时。重试将重新执行这项交付。" />)}
          {task.standalone.failureReason && <DetailBlock title="失败原因" value={task.standalone.failureReason} />}
          <TaskDeliverables task={task} readable={readable} />
          <DetailBlock title="完成标准" value={task.standalone.criteria.join('\n') || '未定义'} />
          <DetailBlock title="交接关系" value={`上游：${task.standalone.upstream.join('、') || '无'}\n下游：${task.standalone.downstream.join('、') || '无'}`} />
          {task.standalone.machineCheck && <DetailBlock title="机器检查" value={task.standalone.machineCheck === 'rework' ? '未通过，需返工' : '已通过'} />}
          {task.standalone.evidenceHash && <DetailBlock title="证据校验" value={`SHA-256：${task.standalone.evidenceHash}`} />}
          {task.standalone.approval && <DetailBlock title="验收记录" value={`${task.standalone.approval.approverName} · ${formatTime(task.standalone.approval.decidedAt)} · ${task.standalone.approval.decision === 'approve' ? '通过' : task.standalone.approval.decision === 'reject' ? '驳回' : '要求修改'}${task.standalone.approval.note ? `\n意见：${task.standalone.approval.note}` : ''}`} />}
        </>}
        {task.status === 'waiting_hitl' && task.acceptance && task.runId && (!task.standalone || Boolean(task.output)) && (
          <section aria-label="人工确认">
            <h3 className="mb-2 text-xs font-semibold text-violet-700">等待你的确认</h3>
            <div className="space-y-3 rounded-xl border border-violet-200 bg-violet-50 p-3">
              <p className="text-xs leading-5 text-violet-950">{task.acceptance.question}</p>
              <div className="flex gap-2">
                <button type="button" disabled={reviewing} onClick={() => { void submitReview('approve'); }}
                  className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50">
                  同意并继续
                </button>
                <button type="button" disabled={reviewing} onClick={() => { void submitReview('reject'); }}
                  className="rounded-lg border border-rose-200 bg-white px-3 py-2 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50">
                  拒绝
                </button>
              </div>
              <textarea value={reviewText} onChange={(event) => setReviewText(event.target.value)} disabled={reviewing}
                aria-label="其他处理意见" placeholder="也可以填写修改意见或其他处理要求"
                className="min-h-20 w-full resize-y rounded-lg border border-violet-200 bg-white px-3 py-2 text-xs leading-5 text-slate-900 outline-none focus:border-violet-400 disabled:opacity-50" />
              <button type="button" disabled={reviewing || !reviewText.trim()} onClick={() => { void submitReview(reviewText, true); }}
                className="w-full rounded-lg border border-violet-300 bg-white px-3 py-2 text-xs font-medium text-violet-700 hover:bg-violet-100 disabled:opacity-50">
                {reviewing ? '正在提交…' : '提交其他内容'}
              </button>
              {reviewError && <p role="alert" className="text-xs text-rose-600">{reviewError}</p>}
            </div>
          </section>
        )}
        {canRetryTask(task) && task.runId && (
          <section aria-label="任务重试">
            <button
              type="button"
              disabled={reviewing}
              onClick={() => {
                setReviewing(true);
                setReviewError(undefined);
                void onRetry().then((accepted) => {
                  if (!accepted) {setReviewError('重试未成功，请检查错误详情。');}
                }).catch((reason: unknown) => {
                  setReviewError(reason instanceof Error ? reason.message : '无法重试任务');
                }).finally(() => setReviewing(false));
              }}
              className="w-full rounded-lg bg-rose-600 px-3 py-2 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {reviewing ? '正在重试…' : task.source === 'standalone' ? task.standalone?.requestId ? '重试此任务' : '重新执行交付' : '修复后重试并继续协同图'}
            </button>
            {reviewError && <p role="alert" className="mt-2 text-xs text-rose-600">{reviewError}</p>}
          </section>
        )}
        <DetailBlock title="任务输入" value={taskValue(task.input, 'Supervisor 未记录结构化输入')} />
        {task.failure && <TaskFailureDetail failure={task.failure} />}
        {task.projectId && <TaskProducts task={{ ...task, projectId: task.projectId }} />}
        {!task.standalone && <MarkdownDetailBlock title="Agent 输出" value={taskValue(task.output, task.status === 'reported' || task.status === 'completed' ? '暂无输出' : '等待 Agent 产出')} />}
      </div>
    </aside>
  );
}

const TaskProducts = ({ task }: { task: SupervisorTaskBoardTask }): React.ReactElement => {
  const artifacts = task.artifacts ?? [];
  const dataChanges = task.dataChanges ?? [];
  const [openError, setOpenError] = useState<string>();
  if (artifacts.length === 0 && dataChanges.length === 0) {
    return <DetailBlock title="任务产物" value="尚未记录文件、单据或数据产物" />;
  }
  return (
    <section className="space-y-3">
      {artifacts.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-semibold text-slate-700">文件与单据</h3>
          <div className="space-y-2">
            {artifacts.map((artifact) => (
              <button key={`${artifact.kind}:${artifact.ref}`} type="button"
                onClick={() => {
                  setOpenError(undefined);
                  void openTaskArtifact(task, artifact.ref).then((opened) => {
                    if (!opened) {setOpenError(`无法定位文件：${artifact.ref}`);}
                  }).catch((error: unknown) => {
                    setOpenError(error instanceof Error ? error.message : `无法打开文件：${artifact.ref}`);
                  });
                }}
                className="block w-full rounded-xl border border-slate-200 bg-slate-50 p-3 text-left transition hover:border-indigo-300 hover:bg-indigo-50 focus:outline-none focus:ring-2 focus:ring-indigo-400">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-700"><FileText className="h-3.5 w-3.5 text-indigo-500" />{artifact.name}</div>
                <p className="mt-1 break-all font-mono text-[10px] leading-4 text-slate-500">
                  {artifact.ref.startsWith('artifact://') ? 'OriginOS 运行产物 · 已映射到本地文件' : artifact.ref}
                </p>
                <div className="mt-2 flex items-center justify-between gap-2">
                  {artifact.operation && <span className="inline-flex rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] text-indigo-600">{artifact.operation}</span>}
                  <span className="ml-auto text-[10px] font-medium text-indigo-600">打开文件</span>
                </div>
              </button>
            ))}
            {openError && <p role="alert" className="text-xs text-rose-600">{openError}</p>}
          </div>
        </div>
      )}
      {dataChanges.length > 0 && (
        <div>
          <h3 className="mb-2 text-xs font-semibold text-slate-700">业务数据变更</h3>
          <div className="space-y-2">
            {dataChanges.map((change, index) => (
              <button key={`${change.operation}:${change.reference ?? index}`} type="button" onClick={() => openTaskData(task)}
                className="block w-full rounded-xl border border-slate-200 bg-slate-50 p-3 text-left transition hover:border-emerald-300 hover:bg-emerald-50 focus:outline-none focus:ring-2 focus:ring-emerald-400">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-700"><Database className="h-3.5 w-3.5 text-emerald-600" />{change.label}</div>
                {change.reference && <p className="mt-1 break-all font-mono text-[10px] text-slate-500">{change.reference}</p>}
                {change.details && <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all text-[10px] leading-4 text-slate-500">{JSON.stringify(change.details, null, 2)}</pre>}
                <span className="mt-2 block text-right text-[10px] font-medium text-emerald-700">在数据窗口查看</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};

const TaskFailureDetail = ({ failure }: { failure: NonNullable<SupervisorTaskBoardTask['failure']> & { toolName?: string; exitCode?: number | null } }): React.ReactElement => (
  <section>
    <h3 className="mb-2 text-xs font-semibold text-rose-700">失败原因</h3>
    <dl className="grid grid-cols-[76px_1fr] gap-x-3 gap-y-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs">
      <dt className="text-rose-500">失败阶段</dt><dd className="font-medium text-rose-800">{failure.stage}</dd>
      {failure.code && <><dt className="text-rose-500">错误码</dt><dd className="font-mono text-rose-800">{failure.code}</dd></>}
      {failure.toolName && <><dt className="text-rose-500">失败工具</dt><dd className="font-mono text-rose-800">{failure.toolName}</dd></>}
      {failure.exitCode !== undefined && <><dt className="text-rose-500">退出码</dt><dd className="font-mono text-rose-800">{failure.exitCode ?? '未提供'}</dd></>}
      <dt className="text-rose-500">具体原因</dt><dd className="whitespace-pre-wrap break-words text-rose-900">{failure.reason}</dd>
      <dt className="text-rose-500">发生时间</dt><dd className="text-rose-700">{formatTime(failure.occurredAt)}</dd>
    </dl>
  </section>
);

const DetailBlock = ({ title, value }: { title: string; value: string }): React.ReactElement => {
  return <section><h3 className="mb-2 text-xs font-semibold text-slate-700">{title}</h3><div className="whitespace-pre-wrap break-words rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-6 text-slate-700">{value}</div></section>;
}

const MarkdownDetailBlock = ({ title, value }: { title: string; value: string }): React.ReactElement => {
  return <section><h3 className="mb-2 text-xs font-semibold text-slate-700">{title}</h3><div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-6 text-slate-700"><MarkdownContent content={value} /></div></section>;
}

const BoardState = ({ icon, title, detail }: { icon: React.ReactNode; title: string; detail?: string }): React.ReactElement => {
  return <div className="grid h-full min-h-72 place-items-center"><div className="text-center text-slate-400">{<span className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-2xl bg-white shadow-sm">{icon}</span>}<p className="text-sm font-medium text-slate-600">{title}</p>{detail && <p className="mt-1 text-xs">{detail}</p>}</div></div>;
}
