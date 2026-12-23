import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PanelRightClose, X } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SessionPresentationActionInput,
  SessionPresentationNavigationPolicy,
} from '@originos/core/lib/features/agent/presentation';
import { createRestoreAgentSessionResult } from '@originos/core/lib/integrations/pi-agent/session-restore';

import { calculateWorkbenchWidth, WorkbenchSidebar } from '../WorkbenchSidebar';
import ToolExecutionFrame, { type ToolExecution } from '@/components/ui/chat/ToolExecutionFrame';
import {
  clearWorkbenchArtifactRenderers,
  getWorkbenchArtifactRenderer,
  registerWorkbenchArtifactRenderer,
} from '../renderer-registry';
import {
  consumePresentationToolEvent,
  getReplayablePresentationToolEvents,
  getPendingQuestionToolEvents,
} from '@/services/conversation-workbench';
import { useConversationWorkbenchStore } from '@/store/conversationWorkbenchStore';

vi.mock('@/components/os/workspace', () => ({
  WorkspaceWindow: () => <div>embedded workspace</div>,
}));

const PROJECT_ID = '0123456789abcdef0123456789abcdef';
const BUILD_ID = 'fedcba9876543210fedcba9876543210';
const TEST_ORIGIN = window.location.origin;

const policy: SessionPresentationNavigationPolicy = {
  currentOrigin: TEST_ORIGIN,
  sameOriginRoutes: ['/api/sandbox/apps/agents/sample-agent/viewer', '/workspace'],
  loopbackServices: [],
  workspaceEntries: [{
    entryType: 'project',
    entryId: 'project-a',
    allowedRelativePaths: ['', 'models/candidate.glb'],
  }],
};

function action(
  sessionId: string,
  view: SessionPresentationActionInput['view'] = {
    viewId: 'viewer-a',
    kind: 'artifact',
    title: '未确认方案候选',
    url: `/api/sandbox/apps/agents/sample-agent/viewer?project=${PROJECT_ID}&build=${BUILD_ID}&artifact=candidate-a&session=${sessionId}`,
    artifact: {
      artifactId: 'candidate-a',
      mediaType: 'model/gltf-binary',
      projectId: PROJECT_ID,
      buildId: BUILD_ID,
    },
  },
): SessionPresentationActionInput {
  return {
    version: '1.0',
    target: 'originos-conversation-sidebar',
    actionId: 'action-a',
    action: 'open',
    view,
    source: { sessionId, toolCallId: 'call-a', toolName: 'build_candidate' },
  };
}

function consume(sessionId: string, host: 'agent' | 'skill', options?: { replay?: boolean; result?: unknown }) {
  return consumePresentationToolEvent({
    host,
    sessionId,
    replay: options?.replay,
    policy,
    event: {
      type: 'tool_execution_end',
      toolName: 'build_candidate',
      toolCallId: 'call-a',
      result: options?.result ?? { presentationAction: action(sessionId) },
    },
  });
}

function openTwoViews(): void {
  consume('session-a', 'agent');
  const second = action('session-a', { viewId: 'page-b', kind: 'page', title: 'Second view', url: `${TEST_ORIGIN}/workspace` });
  second.actionId = 'action-b';
  consume('session-a', 'agent', { result: { presentationAction: second } });
}

beforeEach(() => {
  useConversationWorkbenchStore.getState().resetAll();
  clearWorkbenchArtifactRenderers();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
});

afterEach(() => {
  clearWorkbenchArtifactRenderers();
});

describe('Conversation Workbench hosts and state', () => {
  it('does not install a domain viewer implicitly', () => {
    expect(getWorkbenchArtifactRenderer('model/gltf-binary')).toBeUndefined();
    const dispose = registerWorkbenchArtifactRenderer('application/example', view => ({url: view.url!, title: view.title}));
    expect(getWorkbenchArtifactRenderer('application/example')).toBeDefined();
    dispose();
    expect(getWorkbenchArtifactRenderer('application/example')).toBeUndefined();
  });
  it('ENT1-UI-01 opens the current Agent session from a valid tool result', () => {
    expect(consume('agent-session', 'agent')).toMatchObject({ status: 'opened' });
    expect(useConversationWorkbenchStore.getState().sessions['agent-session']).toMatchObject({
      isOpen: true,
      activeViewId: 'viewer-a',
    });
  });

  it('ENT1-UI-02 uses the same controller for Skill sessions', () => {
    expect(consume('skill-session', 'skill')).toMatchObject({ status: 'opened' });
    expect(useConversationWorkbenchStore.getState().sessions['skill-session']?.views).toHaveLength(1);
  });

  it('ENT1-UI-03 isolates sessions and revalidates restored navigation', () => {
    consume('session-a', 'agent');
    consume('session-b', 'skill');
    useConversationWorkbenchStore.getState().close('session-b');
    expect(useConversationWorkbenchStore.getState().sessions['session-a']?.isOpen).toBe(true);
    expect(useConversationWorkbenchStore.getState().sessions['session-b']?.isOpen).toBe(false);

    const rejected = consumePresentationToolEvent({
      host: 'agent',
      sessionId: 'session-c',
      policy: { ...policy, sameOriginRoutes: [] },
      event: { type: 'tool_execution_end', toolName: 'build_candidate', toolCallId: 'call-a', result: { presentationAction: action('session-c') } },
    });
    expect(rejected).toMatchObject({ status: 'rejected', error: { code: 'ROUTE_NOT_ALLOWED' } });
    expect(useConversationWorkbenchStore.getState().sessions['session-c']).toBeUndefined();
  });

  it('ENT1-UI-04 cleans session state and renderer resources', () => {
    const dispose = vi.fn();
    registerWorkbenchArtifactRenderer('model/gltf-binary', () => ({
      url: `${TEST_ORIGIN}/api/sandbox/apps/agents/sample-agent/viewer?project=${PROJECT_ID}&build=${BUILD_ID}`,
      title: 'model',
      dispose,
    }));
    consume('session-a', 'agent');
    const { unmount } = render(<WorkbenchSidebar sessionId="session-a" />);
    expect(screen.getByTitle('model')).toBeInTheDocument();
    unmount();
    expect(dispose).toHaveBeenCalledOnce();
    useConversationWorkbenchStore.getState().clearSession('session-a');
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toBeUndefined();
  });

  it('stays closed by default, then opens an empty shell and loads a workspace view', () => {
    const openWorkspaceView = vi.fn(() => {
      useConversationWorkbenchStore.getState().openWorkspace('session-a', {
        viewId: 'workspace-a',
        kind: 'workspace',
        title: 'Agent workspace',
        workspace: { entryType: 'agent', entryId: 'sample-agent' },
      });
    });
    const { rerender } = render(<WorkbenchSidebar sessionId="session-a" onOpenWorkspaceView={openWorkspaceView} />);
    expect(screen.queryByTestId('workbench-sidebar')).toBeNull();
    act(() => useConversationWorkbenchStore.getState().open('session-a'));
    rerender(<WorkbenchSidebar sessionId="session-a" onOpenWorkspaceView={openWorkspaceView} />);
    expect(screen.getByText('结果将在这里显示')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加载工作区' }));
    expect(openWorkspaceView).toHaveBeenCalledOnce();
    expect(screen.getByText('embedded workspace')).toBeInTheDocument();
  });

  it('lets the user resize both panes while preserving only a minimal operable chat width', () => {
    expect(calculateWorkbenchWidth(1200, 1200, 650)).toBe(560);
    expect(calculateWorkbenchWidth(1200, 900, 500)).toBe(660);

    act(() => useConversationWorkbenchStore.getState().open('session-a'));
    render(<div><span>chat</span><WorkbenchSidebar sessionId="session-a" /></div>);
    const separator = screen.getByRole('separator', { name: '调整工作台宽度' });
    const host = screen.getByTestId('workbench-sidebar').parentElement!;
    host.getBoundingClientRect = () => ({
      bottom: 800, height: 800, left: 0, right: 1200, top: 0, width: 1200, x: 0, y: 0,
      toJSON: () => ({}),
    });

    fireEvent(separator, new MouseEvent('pointerdown', { bubbles: true, clientX: 780 }));
    fireEvent(window, new MouseEvent('pointermove', { bubbles: true, clientX: 700 }));
    fireEvent(window, new MouseEvent('pointerup', { bubbles: true }));
    expect(useConversationWorkbenchStore.getState().sessions['session-a']?.width).toBe(500);

    fireEvent.keyDown(separator, { key: 'ArrowRight' });
    expect(useConversationWorkbenchStore.getState().sessions['session-a']?.width).toBe(480);
    expect(screen.getByText('chat')).toBeInTheDocument();
  });

  it.each([
    { label: '收起右侧工作台', Icon: PanelRightClose },
    { label: '关闭当前预览', Icon: X },
  ])('distinguishes $label by its icon, accessible label and tooltip', ({ label, Icon }) => {
    consume('session-a', 'agent');
    render(<WorkbenchSidebar sessionId="session-a" />);
    const control = screen.getByRole('button', { name: label });
    expect(control).toHaveAttribute('aria-label', label);
    expect(control).toHaveAttribute('title', label);
    const expectedIcon = render(<Icon />).container.firstElementChild;
    expect(control.querySelector('svg')?.innerHTML).toBe(expectedIcon?.innerHTML);
  });

  it('closes only the selected preview with Enter and shows the remaining view', async () => {
    const user = userEvent.setup();
    openTwoViews();
    render(<WorkbenchSidebar sessionId="session-a" />);
    fireEvent.click(screen.getByRole('tab', { name: '未确认方案候选' }));
    screen.getByRole('button', { name: '关闭当前预览' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByTitle('Second view')).toBeVisible();
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toMatchObject({
      activeViewId: 'page-b', views: [{ viewId: 'page-b' }],
    });
  });

  it('ENT1-UI-05 renders split/drawer modes and closes drawer with Escape', () => {
    openTwoViews();
    const triggerRef = createRef<HTMLButtonElement>();
    const { rerender } = render(<><button ref={triggerRef}>trigger</button><WorkbenchSidebar sessionId="session-a" triggerRef={triggerRef} /></>);
    expect(screen.getByTestId('workbench-sidebar')).toHaveAttribute('data-layout', 'split');
    expect(screen.getByTestId('workbench-sidebar')).toHaveClass('border-t');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    fireEvent.click(screen.getByRole('tab', { name: '未确认方案候选' }));
    expect(screen.getByRole('tab', { name: '未确认方案候选' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('工件证据：session/project/build/artifact 绑定已校验')).toBeInTheDocument();
    expect(screen.queryByText(/质量证据/)).toBeNull();

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 });
    fireEvent(window, new Event('resize'));
    rerender(<><button ref={triggerRef}>trigger</button><WorkbenchSidebar sessionId="session-a" triggerRef={triggerRef} /></>);
    expect(screen.getByTestId('workbench-sidebar')).toHaveAttribute('data-layout', 'drawer');
    expect(screen.getByTestId('workbench-sidebar')).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useConversationWorkbenchStore.getState().sessions['session-a']?.isOpen).toBe(false);
    expect(triggerRef.current).toHaveFocus();
  });

  it('ENT1-UI-06 contains renderer failures without removing surrounding chat', () => {
    registerWorkbenchArtifactRenderer('application/x-throws', () => {
      throw new Error('renderer failed');
    });
    const broken = action('session-a', {
      viewId: 'broken-a',
      kind: 'artifact',
      title: 'Broken',
      artifact: { artifactId: 'broken-a', mediaType: 'application/x-throws' },
    });
    consume('session-a', 'agent', { result: { presentationAction: broken } });
    render(<div><span>chat remains</span><WorkbenchSidebar sessionId="session-a" /></div>);
    expect(screen.getByRole('alert')).toHaveTextContent('视图暂时不可用');
    expect(screen.getByText('chat remains')).toBeInTheDocument();
  });

  it('keeps a loaded model frame mounted after the load timeout window', () => {
    vi.useFakeTimers();
    try {
      consume('session-a', 'agent');
      render(<WorkbenchSidebar sessionId="session-a" />);
      const frame = screen.getByTitle('未确认方案候选');
      fireEvent.load(frame);
      act(() => vi.advanceTimersByTime(10_001));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(frame).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ENT1-UI-07 restores a canonical history receipt without opening, then opens only after click', () => {
    const restored = createRestoreAgentSessionResult({
      sessionId: 'session-a',
      agentType: 'assistant',
      projectContext: { projectId: 'sample-agent', entryType: 'agent', entryId: 'sample-agent' },
      messages: [{
        id: 'receipt-a',
        role: 'toolResult',
        content: '可在工作台重新打开：未确认方案候选',
        timestamp: 10,
        toolCallId: 'call-a',
        toolName: 'build_candidate',
        toolResult: { presentationAction: action('session-a') },
        isError: false,
        metadata: { presentationReceipt: true },
      }],
    }, {
      sessionId: 'session-a', projectId: 'sample-agent', entryType: 'agent', entryId: 'sample-agent',
    });
    const replayable = getReplayablePresentationToolEvents({ host: 'agent', restoredSession: restored, policy });

    expect(replayable).toHaveLength(1);
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toBeUndefined();
    const executions: ToolExecution[] = replayable.map(({ event, timestamp }) => ({
      id: event.toolCallId!, name: event.toolName, status: 'completed', result: event.result,
      timestamp: timestamp ?? 0, canOpenInWorkbench: true,
    }));
    render(<ToolExecutionFrame executions={executions} onOpenInWorkbench={(execution) => {
      consumePresentationToolEvent({
        host: 'agent', sessionId: restored.sessionId, policy,
        event: {
          type: 'tool_execution_end', toolCallId: execution.id, toolName: execution.name,
          result: execution.result,
        },
      });
    }} />);
    fireEvent.click(screen.getByRole('button', { name: '在工作台重新打开' }));
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toMatchObject({
      isOpen: true,
      activeViewId: 'viewer-a',
      views: [expect.objectContaining({ kind: 'artifact' })],
    });
  });

  it('opens a presentation returned in the Pi Agent details envelope', () => {
    const opened = consumePresentationToolEvent({
      host: 'agent', sessionId: 'session-a', policy,
      event: {
        type: 'tool_execution_end', toolCallId: 'call-a', toolName: 'build_candidate',
        result: { content: [{ type: 'text', text: 'ready' }], details: { presentationAction: action('session-a') } },
      },
    });

    expect(opened.status).toBe('opened');
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toMatchObject({
      isOpen: true,
      activeViewId: 'viewer-a',
    });
  });

  it('opens a presentation returned in the desktop Pi Agent JSON text envelope', () => {
    const presentationAction = action('session-a');
    const opened = consumePresentationToolEvent({
      host: 'agent', sessionId: 'session-a', policy,
      event: {
        type: 'tool_execution_end', toolCallId: 'call-a', toolName: 'build_candidate',
        result: {
          content: [{ type: 'text', text: JSON.stringify({ presentationAction }) }],
          details: { transport: 'desktop' },
        },
      },
    });

    expect(opened.status).toBe('opened');
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toMatchObject({
      isOpen: true,
      activeViewId: 'viewer-a',
    });
  });

  it('ENT1-UI-08 shows unsupported artifact types without navigation', () => {
    const unknown = action('session-a', {
      viewId: 'unknown-a',
      kind: 'artifact',
      title: 'Unknown',
      artifact: { artifactId: 'unknown-a', mediaType: 'application/x-unknown' },
    });
    consume('session-a', 'agent', { result: { presentationAction: unknown } });
    render(<WorkbenchSidebar sessionId="session-a" />);
    expect(screen.getByText('不支持的工件类型')).toBeInTheDocument();
    expect(screen.queryByTitle('Unknown')).toBeNull();
  });

  it('renders generic tool status without interpreting private domain evidence', () => {
    const executions: ToolExecution[] = [{
      id: 'audit-1', name: 'sample-agent_audit_candidate', status: 'completed', timestamp: 1,
      result: {
        source: { originalName: 'drawing.pdf', sha256: `sha256:${'a'.repeat(64)}`, absolutePath: '/private/secret' },
        evidence: {
          kind: 'quality-audit-receipt', operationId: 'op-audit',
          candidate: { artifactId: 'candidate-a' }, remoteSummary: 'token=secret-token',
        },
      },
    }];
    render(<ToolExecutionFrame executions={executions} />);
    expect(screen.queryByText(/来源：drawing\.pdf/)).toBeNull();
    expect(screen.getByText('sample-agent_audit_candidate')).toBeInTheDocument();
    expect(screen.queryByText(/private\/secret|secret-token/)).toBeNull();
  });

  it('ENT1-COMPAT-01 ignores ordinary tool results and preserves chat behavior', () => {
    expect(consume('session-a', 'agent', { result: { text: 'ordinary result' } })).toEqual({ status: 'ignored' });
    expect(useConversationWorkbenchStore.getState().sessions['session-a']).toBeUndefined();
  });

  it('ENT1-COMPAT-02 keeps the legacy WorkspaceWindow callback independent', () => {
    const legacy = vi.fn();
    act(() => useConversationWorkbenchStore.getState().openWorkspace('session-a', {
      viewId: 'workspace-a',
      kind: 'workspace',
      title: 'Workspace',
      workspace: { entryType: 'project', entryId: 'project-a' },
    }));
    render(<WorkbenchSidebar sessionId="session-a" onOpenLegacyWorkspace={legacy} />);
    fireEvent.click(screen.getByRole('button', { name: '在独立窗口打开' }));
    expect(legacy).toHaveBeenCalledOnce();
    expect(useConversationWorkbenchStore.getState().sessions['session-a']?.views).toHaveLength(1);
  });
});


describe('restored interactive questions', () => {
  const restored = createRestoreAgentSessionResult({
    sessionId: 'questions', agentType: 'assistant',
    projectContext: {projectId: 'sample-agent', entryType: 'agent', entryId: 'sample-agent'},
    messages: [{id: 'u', role: 'user', content: '开始', timestamp: 10}],
  }, {sessionId: 'questions', projectId: 'sample-agent', entryType: 'agent', entryId: 'sample-agent'});
  it('restores the latest unanswered question, but never an answered question', () => {
    const session = {...restored, toolExecutions: [{toolCallId: 'q', toolName: 'ask_user_question',
      result: {details: {question: '模式', options: [{label: '预览', description: '方案'}]}},
      isError: false, timestamp: 20}]};
    expect(getPendingQuestionToolEvents(session)).toHaveLength(1);
    expect(getPendingQuestionToolEvents({...session, messages: [...session.messages,
      {role: 'user', content: '预览', timestamp: 30}]})).toHaveLength(0);
    expect(getPendingQuestionToolEvents({...session, toolExecutions: session.toolExecutions.map(t => ({...t, isError: true}))})).toHaveLength(0);
  });
});
