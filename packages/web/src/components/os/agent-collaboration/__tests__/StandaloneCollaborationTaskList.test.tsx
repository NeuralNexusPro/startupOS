import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StandaloneCollaborationTaskList } from '../StandaloneCollaborationTaskList';

afterEach(() => { vi.unstubAllGlobals(); });

describe('standalone collaboration task list', () => {
  it('lists pending reviews from persisted runs and opens the selected run', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url === '/api/agent-collaborations/projects'
        ? { data: [{ id: 'proj-one', name: '写作协作', metadata: {
          collaborationDefinitionId: 'collab-one', collaborationRunId: 'run-one',
        } }] }
        : { data: { runId: 'run-one', definitionVersion: 2, status: 'running',
          createdAt: '2026-12-11T01:00:00Z', workItems: [{ status: 'waiting_hitl' }] } },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const onOpen = vi.fn();
    render(<StandaloneCollaborationTaskList onOpen={onOpen} />);
    const run = await screen.findByRole('button', { name: /写作协作.*1 项待验收/ });
    fireEvent.click(run);
    expect(onOpen).toHaveBeenCalledWith('collab-one', 'run-one');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/agent-collaborations/runs?definitionId=collab-one&runId=run-one'));
  });
});
