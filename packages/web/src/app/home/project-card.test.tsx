import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ProjectCard } from './project-card';

describe('ProjectCard action entries', () => {
  it('shows solution and collaboration entries when a solution exists without a canonical ontology', () => {
    render(
      <ProjectCard
        project={{
          id: 'proj-with-solution',
          name: 'Project with solution',
          description: '',
          domain: 'test',
          lastModified: Date.now(),
          ontologySize: 0,
          color: 'from-blue-500',
          hasSolution: true,
        }}
        onSolutionDesign={vi.fn()}
        onCollaborate={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'AI 解决方案设计' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '多 Agent 协作' })).toBeInTheDocument();
  });
});
