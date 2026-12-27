import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentCollaborationRunPanel } from '../AgentCollaborationRunPanel';

import type { AgentCollaborationDefinition } from '@originos/core/lib/features/agent-collaboration';
import type { StandaloneRunLedger } from '@originos/core/modules/collaboration-runtime/facade';

const definition = {
  id: 'collab-one', version: 1, status: 'published', name: '写作协作', goal: '完成短文',
  finalDeliverable: '短文', deliveries: [
    { id: 'outline', title: '写提纲' }, { id: 'draft', title: '写正文' },
  ],
} as AgentCollaborationDefinition;

function ledger(first: 'pending' | 'waiting_hitl' | 'completed', second: 'pending' | 'completed'): StandaloneRunLedger {
  return {
    runId: 'run-one', scope: { kind: 'agent-collaboration', definitionId: 'collab-one' },
    definitionVersion: 1, status: second === 'completed' ? 'completed' : first === 'pending' ? 'prepared' : 'running',
    revision: first === 'pending' ? 0 : first === 'waiting_hitl' ? 2 : second === 'pending' ? 3 : 5,
    createdAt: '2026-12-10T00:00:00.000Z', operations: [],
    workItems: [
      { id: 'run-one:outline', deliveryId: 'outline', assignedAgentId: 'agent-a', agentType: 'assistant',
        dependsOn: [], externalInputs: ['主题'], inputArtifactRefs: [], outputArtifactRef: 'artifact:run-one:outline',
        criteria: [{ id: 'criterion-1', check: 'human', description: '提纲清晰' }], requiresHitl: true,
        approverName: '用户', status: first, revision: first === 'pending' ? 0 : first === 'waiting_hitl' ? 2 : 3,
        workerReceipt: first === 'pending' ? undefined : { evidenceRef: 'evidence/outline.md', evidenceHash: 'hash' },
        machineReceipt: first === 'pending' ? undefined : { operationId: 'submit-1', status: 'pending_hitl', checkedAt: '2026-12-10T00:00:00.000Z' },
      },
      { id: 'run-one:draft', deliveryId: 'draft', assignedAgentId: 'agent-b', agentType: 'role-agent',
        dependsOn: ['run-one:outline'], externalInputs: [], inputArtifactRefs: ['artifact:run-one:outline'],
        outputArtifactRef: 'artifact:run-one:draft', criteria: [{ id: 'criterion-2', check: 'artifact_exists', description: '正文存在' }],
        requiresHitl: false, status: second, revision: second === 'pending' ? 0 : 2,
      },
    ],
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('AgentCollaborationRunPanel', () => {
  it('C6 逐项版本只从看板发起，宿主关闭后保留历史且不提供普通执行', async () => {
    const batch: AgentCollaborationDefinition = {
      ...definition, deliveries: [definition.deliveries[0]!, {
        ...definition.deliveries[1]!, execution: { mode: 'forEach', maxConcurrency: 4 },
      }],
    };
    const open = vi.fn();
    const launch = vi.fn();
    const list = vi.fn(async () => Response.json({ data: [ledger('pending', 'pending')] }));
    vi.stubGlobal('fetch', list);
    const view = render(<AgentCollaborationRunPanel definition={batch} onOpenTaskBoard={open} onLaunchBatch={launch} />);
    await screen.findByText('写提纲');
    fireEvent.click(screen.getByRole('button', { name: '去任务看板发起' }));
    expect(launch).toHaveBeenCalledOnce();
    view.rerender(<AgentCollaborationRunPanel definition={batch} onOpenTaskBoard={open} />);
    expect(screen.getByText('当前运行端暂不支持按需并发')).toBeVisible();
    expect(screen.queryByRole('button', { name: /发起|启动协作|开始新运行|执行交付/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '在任务看板查看' }));
    expect(open).toHaveBeenCalledWith('run-one');
    expect(list).toHaveBeenCalledOnce();
  });

  it('opens the selected historical run directly without writing a project', async () => {
    const open = vi.fn();
    const list = vi.fn(async () => ({ ok: true, json: async () => ({ data: [
      ledger('pending', 'pending'), { ...ledger('completed', 'completed'), runId: 'older' },
    ] }) }));
    vi.stubGlobal('fetch', list);
    render(<AgentCollaborationRunPanel definition={definition} onOpenTaskBoard={open} />);
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'older' } });
    expect(screen.queryByRole('button', { name: /项目/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '在任务看板查看' }));
    expect(open).toHaveBeenCalledWith('older');
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('/api/agent-collaborations/runs?definitionId=collab-one');
  });

  it('routes approval to the task board instead of approving in the builder', async () => {
    const onOpenTaskBoard = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true, json: async () => ({ data: [ledger('waiting_hitl', 'pending')] }),
    })));
    render(<AgentCollaborationRunPanel definition={definition} onOpenTaskBoard={onOpenTaskBoard} />);
    await screen.findByRole('button', { name: '去任务看板验收' });
    expect(screen.queryByRole('button', { name: '通过' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '去任务看板验收' }));
    expect(onOpenTaskBoard).toHaveBeenCalledWith('run-one');
  });

  it('waits for evidence review and HITL before exposing the downstream execution', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as { action?: string; workItemId?: string; decision?: string } : undefined;
      if (url.includes('definitionId=collab-one') && !url.includes('runId=')) {return { ok: true, json: async () => ({ data: [ledger('pending', 'pending')] }) };}
      if (init?.method === 'POST') {return { ok: true, json: async () => ({ data: ledger('pending', 'pending') }) };}
      if (url.includes('evidenceFor=')) {return { ok: true, json: async () => ({ data: '提纲证据' }) };}
      if (body?.action === 'execute') {
        calls.push(body.workItemId ?? '');
        return { ok: true, json: async () => ({ data: body.workItemId?.endsWith('outline')
          ? ledger('waiting_hitl', 'pending') : ledger('completed', 'completed') }) };
      }
      if (body?.action === 'decide') {
        expect(body.decision).toBe('approve');
        return { ok: true, json: async () => ({ data: ledger('completed', 'pending') }) };
      }
      return { ok: false, json: async () => ({ error: 'unexpected request' }) };
    }));
    render(<AgentCollaborationRunPanel definition={definition} reviewMode />);
    await screen.findByText('写提纲');
    expect(screen.getByRole('button', { name: '等待上游验收' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '执行交付' }));
    await screen.findByText('待人工验收');
    expect(screen.getByText('提纲清晰 · 人工判断')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '等待上游验收' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '通过' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '查看交付证据' }));
    await screen.findByText('提纲证据');
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    await waitFor(() => expect(screen.getByText('已完成')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '执行交付' }));
    await screen.findByText(/全部完成/);
    expect(calls).toEqual(['run-one:outline', 'run-one:draft']);
  });
});
