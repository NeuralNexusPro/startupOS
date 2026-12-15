import { beforeEach, describe, expect, it, vi } from 'vitest';

const inspect = vi.fn();
const resolveHitl = vi.fn();
const advanceRun = vi.fn();
const retryRun = vi.fn();
const synchronizeFormalRunSnapshot = vi.fn();

vi.mock('@originos/core/modules/collaboration-runtime/facade', async () => {
  const actual = await vi.importActual<typeof import('@originos/core/modules/collaboration-runtime/facade')>(
    '@originos/core/modules/collaboration-runtime/facade',
  );
  return { ...actual, readSupervisorTaskBoard: vi.fn(), synchronizeFormalRunSnapshot };
});
vi.mock('@/services/ontologyCrossPackageService', () => ({
  getProjectContractRuntimeComposition: () => ({
    executionPort: { inspect, resolveHitl },
    supervisorWorkItems: { advanceRun, retryRun },
  }),
}));

const { GET, POST } = await import('../route');
const { readSupervisorTaskBoard } = await import('@originos/core/modules/collaboration-runtime/facade');

describe('POST /api/collaboration/task-board', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inspect.mockResolvedValue({ projectId: 'proj-a' });
    resolveHitl.mockResolvedValue({ runId: 'run-a', projectId: 'proj-a' });
    advanceRun.mockResolvedValue({ runId: 'run-a', projectId: 'proj-a', terminalStatus: 'completed' });
    retryRun.mockResolvedValue({ runId: 'run-a', projectId: 'proj-a', terminalStatus: 'completed' });
  });

  it('resolves a formal HITL decision through the contract ledger', async () => {
    const response = await POST(new Request('http://localhost/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'proj-a', runId: 'run-a', requestId: 'hitl-a', attemptId: 'attempt-a',
        leaseEpoch: 2, answer: '批准',
      }),
    }));

    expect(response.status).toBe(200);
    expect(resolveHitl).toHaveBeenCalledWith({
      runId: 'run-a', requestId: 'hitl-a', attemptId: 'attempt-a', leaseEpoch: 2,
      decision: 'approve', decisionRef: 'task-board:hitl-a:approve',
    });
    expect(advanceRun).toHaveBeenCalledWith('run-a', 'hitl-hitl-a');
    expect(synchronizeFormalRunSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-a', terminalStatus: 'completed' }),
    );
  });

  it('records free-form review content as an edit decision', async () => {
    const response = await POST(new Request('http://localhost/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'proj-a', runId: 'run-a', requestId: 'hitl-a', attemptId: 'attempt-a',
        leaseEpoch: 2, answer: '随便看看',
      }),
    }));

    expect(response.status).toBe(200);
    expect(resolveHitl).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-a', requestId: 'hitl-a', attemptId: 'attempt-a', leaseEpoch: 2,
      decision: 'edit',
      editedPayloadHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      decisionRef: expect.stringMatching(/^task-board:hitl-a:edit:sha256:[a-f0-9]{64}$/),
    }));
    expect(advanceRun).not.toHaveBeenCalled();
    expect(synchronizeFormalRunSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-a' }),
    );
  });

  it('retries a needs-review run through the Supervisor scheduler', async () => {
    const response = await POST(new Request('http://localhost/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'retry-run', projectId: 'proj-a', runId: 'run-a',
      }),
    }));

    expect(response.status).toBe(200);
    expect(retryRun).toHaveBeenCalledWith('run-a', expect.stringMatching(/^retry-\d+$/));
    expect(synchronizeFormalRunSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ runId: 'run-a', terminalStatus: 'completed' }),
    );
  });

  it('resolves an artifact protocol ref to its persisted project file', async () => {
    const response = await POST(new Request('http://localhost/api/collaboration/task-board', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'resolve-artifact',
        projectId: 'proj-a',
        artifactRef: 'artifact://collaboration/proj-a/run-a/T1/attempt-a',
      }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      path: 'projects/proj-a/collaboration-artifacts/run-a/T1/attempt-a.json',
    });
  });
});

const url = 'http://localhost/api/collaboration/task-board';
const cursor = '2026-12-14T08:10:15.103Z/writing/run-a';
const readBoard = vi.mocked(readSupervisorTaskBoard);
const get = (query: string): Promise<Response> => GET(new Request(`${url}?${query}`));

describe('task board scope', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('routes global, project, run detail and paged projections without issuing commands', async () => {
    const projection = { projects: [], standaloneRuns: [], taskCount: 0, generatedAt: new Date().toISOString(), nextCursor: cursor };
    readBoard.mockResolvedValue(projection);
    expect(await (await get('')).json()).toEqual(projection);
    expect(readBoard).toHaveBeenLastCalledWith(undefined, undefined);
    expect((await get('projectId=p')).status).toBe(200);
    expect(readBoard).toHaveBeenLastCalledWith(undefined, 'p');
    expect((await get('definitionId=writing&runId=run-a')).status).toBe(200);
    expect(readBoard).toHaveBeenLastCalledWith(undefined, undefined, { definitionId: 'writing', runId: 'run-a' });
    expect((await get(new URLSearchParams({ cursor }).toString())).status).toBe(200);
    expect(readBoard).toHaveBeenLastCalledWith(undefined, undefined, { cursor });
    expect((await get(`collaborationId=writing&cursor=${cursor}`)).status).toBe(200);
    expect(readBoard).toHaveBeenLastCalledWith(undefined, undefined, { collaborationId: 'writing', cursor });
    expect(advanceRun).not.toHaveBeenCalled();
  });

  it('rejects mixed, duplicate and malformed scopes', async () => {
    for (const query of [
      'projectId=a&collaborationId=b', 'collaborationId=../a', 'collaborationId=a&runId=b',
      'projectId=a&runId=b', 'projectId=a&definitionId=b&runId=c', `projectId=p&cursor=${cursor}`,
      `definitionId=b&runId=c&cursor=${cursor}`, 'projectId=a&projectId=b', 'definitionId=a', 'runId=b', 'projectId=',
      'cursor=not-a-page', 'cursor=2026-02-31T08:10:15.103Z/def/run', `cursor=${cursor}/more`,
      'definitionId=a&runId=../b', 'requestId=123', 'cursor=2026-12-14T08:10:15.103Z/../bad',
    ]) {expect((await get(query)).status).toBe(400);}
    expect(readBoard).not.toHaveBeenCalled();
  });

  it('distinguishes missing detail from corrupted projections', async () => {
    const detail = 'definitionId=writing&runId=run-a';
    readBoard.mockRejectedValueOnce(new Error('协作运行绑定不存在'))
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
      .mockRejectedValueOnce(new Error('协作运行绑定已损坏'));
    expect((await get(detail)).status).toBe(404);
    expect((await get(detail)).status).toBe(404);
    expect((await get(detail)).status).toBe(500);
  });

  it('never treats unknown actions as formal approvals and rejects cross-project requests', async () => {
    const payload = { projectId: 'p', runId: 'r', requestId: 'q', attemptId: 'a', leaseEpoch: 1, answer: '同意' };
    const post = (body: unknown): Promise<Response> => POST(new Request(url, { method: 'POST', body: JSON.stringify(body) }));
    expect((await post({ ...payload, action: 'unknown' })).status).toBe(400);
    expect((await post({ ...payload, runId: 1 })).status).toBe(400);
    expect(inspect).not.toHaveBeenCalled();
    inspect.mockResolvedValueOnce({ projectId: 'other' });
    expect((await post(payload)).status).toBe(409);
    expect(resolveHitl).not.toHaveBeenCalled();
  });
});
