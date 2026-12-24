import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/agent-collaboration/definitions', () => ({
  definitions: { capabilities: vi.fn(async () => ({ supportsForEach: false })), list: vi.fn(async () => [
    { id: 'draft-one', name: '采购协作草稿', goal: '整理采购', finalDeliverable: '报告', deliveries: [], version: 2, status: 'draft', createdAt: '', updatedAt: '' },
    { id: 'published-one', name: '质量审核协作', goal: '审核质量', finalDeliverable: '结论', deliveries: [{
      id: 'review', agentId: 'reviewer', title: '核对', artifactName: '结论', dependsOn: [],
      criteria: [{ id: 'check', description: '确认结论', check: 'human' }], requiresHitl: true,
      approverName: '用户', notificationConnectorIds: [],
    }], version: 1, status: 'published', createdAt: '', updatedAt: '' },
  ]) },
}));
vi.mock('../flow', () => ({ CollaborationFlow: ({ deliveries }: { deliveries: unknown[] }): React.JSX.Element => <section aria-label="协作画布">{deliveries.length} 个交付</section> }));
vi.mock('../AgentCollaborationRunPanel', () => ({ AgentCollaborationRunPanel: (): null => null }));

import { definitions } from '@/services/agent-collaboration/definitions';

import { AgentCollaborationBuilder } from '../AgentCollaborationBuilder';

describe('AgentCollaborationBuilder directory', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it('keeps the blank canvas available when no collaborations exist', async () => {
    vi.mocked(definitions.list).mockResolvedValueOnce([]);
    render(<AgentCollaborationBuilder agents={[]} onOpenTaskBoard={() => undefined} />);
    expect(await screen.findByRole('region', { name: '协作画布' })).toHaveTextContent('0 个交付');
    expect(screen.queryByRole('complementary', { name: '我的协作' })).toBeNull();
  });

  it('shows all saved drafts and published collaborations on entry and opens the selected collaboration', async (): Promise<void> => {
    render(<AgentCollaborationBuilder agents={[]} onOpenTaskBoard={() => undefined} />);
    await screen.findByText('质量审核协作');
    const directory = screen.getByRole('complementary', { name: '我的协作' });
    expect(directory).toHaveTextContent('采购协作草稿');
    expect(directory).toHaveTextContent('质量审核协作');
    expect(directory).toHaveTextContent('草稿');
    expect(directory).toHaveTextContent('已发布');
    fireEvent.click(screen.getByRole('button', { name: /^质量审核协作/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '查看协作信息：质量审核协作' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: '我的协作' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('region', { name: '协作画布' })).toHaveTextContent('1 个交付');
  });
});
