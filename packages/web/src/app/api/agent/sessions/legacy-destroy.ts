import { NextResponse } from 'next/server';

import { agentSessionService } from '@originos/core/lib/features/agent';
import { agentManager, assistantWindowService } from '@originos/core/lib/features/agent/server';
import { getGlobalSpawner } from '@originos/core/modules/collaboration-runtime/sandbox/agent-spawner';

import { legacyConflict, legacyFailure } from './legacy';

import type { ApiResponse } from '@originos/core/types';

function result(id: string, agentDestroyed: boolean): NextResponse {
  return NextResponse.json<ApiResponse>({
    success: true, data: { sessionId: id, agentDestroyed }, timestamp: new Date().toISOString(),
  });
}

// A skill alias or project ID is not authority over the resolved runtime.
async function destroyTarget(target: string, destroy: (id: string) => Promise<Response>): Promise<Response> {
  const release = assistantWindowService.acquireLegacy(target);
  if (!release) { return legacyConflict(); }
  try {
    return await destroy(target);
  } finally {
    release();
  }
}

async function destroyRuntime(sessionId?: string, projectId?: string, byPath = false): Promise<Response> {
  const spawner = getGlobalSpawner();
  const destroy = async (target: string): Promise<Response> => {
    await spawner.destroy(target);
    return result(target, true);
  };
  if (sessionId && spawner.get(sessionId)) { return destroy(sessionId); }

  // Preserve the two legacy lookup orders (body: project then alias, path: alias then project).
  const latest = async (project: string): Promise<string | undefined> => {
    const target = (await agentSessionService.listSessions(project))[0]?.sessionId;
    return target && spawner.get(target) ? target : undefined;
  };
  let target = sessionId && projectId ? await latest(projectId) : undefined;
  const search = sessionId || projectId;
  if (!target && search) { target = spawner.list().find(proc => proc.id.includes(search))?.id; }
  if (!target && byPath && sessionId) {
    const project = (await agentSessionService.getSession(sessionId))?.projectContext.projectId;
    if (project) { target = await latest(project); }
  }
  if (!target) { return result(search ?? 'unknown', false); }
  return destroyTarget(target, destroy);
}

async function destroyInProcess(sessionId?: string, projectId?: string): Promise<Response> {
  const id = sessionId ?? projectId ?? 'unknown';
  if (sessionId && await agentManager.finalizeAndRemoveAgent(sessionId)) { return result(id, true); }
  const storedProject = sessionId && (await agentSessionService.getSession(sessionId))?.projectContext.projectId;
  for (const project of new Set([storedProject, projectId])) {
    if (!project) { continue; }
    const entry = agentManager.getStats().sessions.find(item => item.projectId === project);
    if (entry) {
      return destroyTarget(entry.sessionId, async () =>
        result(id, await agentManager.finalizeAndRemoveAgent(entry.sessionId)));
    }
  }
  return result(id, false);
}

// Hold the supplied ID through every lookup and acquire a second lease for a fallback.
export async function destroyLegacy(sessionId?: string, projectId?: string, byPath = false): Promise<Response> {
  const release = sessionId === undefined ? undefined : assistantWindowService.acquireLegacy(sessionId);
  if (release === null) { return legacyConflict(); }
  try {
    if (process.env['USE_COLLABORATION_RUNTIME'] === 'true') {
      return await destroyRuntime(sessionId, projectId, byPath);
    }
    return await destroyInProcess(sessionId, projectId);
  } catch {
    return legacyFailure();
  } finally {
    release?.();
  }
}
