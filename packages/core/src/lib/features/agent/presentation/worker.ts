import { validateSessionPresentationNavigation } from './navigation';
import { parseSessionPresentationAction } from './parser';

import type {
  SessionPresentationAction, SessionPresentationArtifactView, SessionPresentationPageView, TrustedPresentationContext,
} from './types';

export type WorkerPresentation = SessionPresentationAction & {
  view: SessionPresentationPageView | SessionPresentationArtifactView;
};

/** Replay only a completed tool's own viewer, with bindings supplied by the authorized attempt. */
export function parseWorkerPresentation(
  action: unknown, context: TrustedPresentationContext & { agentId: string; runId?: string },
  currentOrigin = 'https://originos.invalid',
): WorkerPresentation | undefined {
  if (!action || typeof action !== 'object' || !('source' in action) || !action.source
    || typeof action.source !== 'object' || !('sessionId' in action.source)
    || action.source.sessionId !== context.sessionId) return;
  const { sessionId, toolCallId, toolName } = context;
  const parsed = parseSessionPresentationAction({ presentationAction: action }, { sessionId, toolCallId, toolName });
  if (parsed.status !== 'valid') return;
  const { view } = parsed.action;
  if (view.kind === 'workspace' || !view.url) return;
  const route = `/api/sandbox/apps/agents/${encodeURIComponent(context.agentId)}/viewer`;
  if ((view.url !== route && !view.url.startsWith(`${route}?`)) || view.url.includes('#')) return;
  const allowed = new Map<string, string | undefined>([['session', sessionId], ['runId', context.runId]]);
  if (view.kind === 'artifact') {
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(view.artifact.mediaType)) return;
    allowed.set('project', view.artifact.projectId);
    allowed.set('build', view.artifact.buildId);
    allowed.set('artifact', view.artifact.artifactId);
  }
  const params = new URLSearchParams(view.url.slice(route.length));
  for (const [key, value] of params) {
    if (allowed.get(key) !== value || params.getAll(key).length !== 1) return;
  }
  const navigation = validateSessionPresentationNavigation(parsed.action, {
    currentOrigin, sameOriginRoutes: [route], workspaceEntries: [], loopbackServices: [],
  });
  return navigation.ok ? { ...parsed.action, view } : undefined;
}
