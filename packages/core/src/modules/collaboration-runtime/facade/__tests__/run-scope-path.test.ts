import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { getAgentCollaborationRunDirectory } from '../../../../lib/features/agent-collaboration';
import { resolveCollaborationRunLedgerPath } from '../contract-execution-ledger';

describe('collaboration run ledger scope', () => {
  const root = path.join(path.sep, 'tmp', 'originos-run-scope');

  it('keeps the existing project ledger path', () => {
    expect(resolveCollaborationRunLedgerPath(root, { kind: 'project', projectId: 'proj-one' }, 'run-one'))
      .toBe(path.join(root, 'projects', 'proj-one', 'collaboration-runs', 'run-one.json'));
  });

  it('locates a standalone ledger beside its immutable run binding', () => {
    const directory = getAgentCollaborationRunDirectory('collab-one', 'run-one', root);
    expect(resolveCollaborationRunLedgerPath(root, { kind: 'agent-collaboration', definitionId: 'collab-one' }, 'run-one'))
      .toBe(path.join(directory, 'ledger.json'));
    expect(resolveCollaborationRunLedgerPath(root, { kind: 'agent-collaboration', definitionId: 'collab-one' }, 'run-one'))
      .not.toContain(`${path.sep}projects${path.sep}`);
  });

  it('rejects path traversal in either scope', () => {
    expect(() => resolveCollaborationRunLedgerPath(root, { kind: 'project', projectId: '../escape' }, 'run-one'))
      .toThrow();
    expect(() => resolveCollaborationRunLedgerPath(root, { kind: 'agent-collaboration', definitionId: '../escape' }, 'run-one'))
      .toThrow();
    expect(() => resolveCollaborationRunLedgerPath(root, { kind: 'agent-collaboration', definitionId: 'collab-one' }, '../escape'))
      .toThrow();
  });
});
