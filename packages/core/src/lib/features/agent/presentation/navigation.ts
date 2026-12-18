import type {
  SessionPresentationAction,
  SessionPresentationErrorCode,
  SessionPresentationNavigationPolicy,
  SessionPresentationNavigationResult,
} from './types';

const BUSINESS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function rejected(code: SessionPresentationErrorCode, path?: string): SessionPresentationNavigationResult {
  return { ok: false, error: { code, path } };
}

function containsTraversal(value: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return true;
  }
  return decoded.replace(/\\/g, '/').split('/').some((part) => part === '..' || part === '.');
}

function validateWorkspace(
  action: SessionPresentationAction,
  policy: SessionPresentationNavigationPolicy,
): SessionPresentationNavigationResult {
  if (action.view.kind !== 'workspace') return { ok: true, action };
  const workspace = action.view.workspace;
  const relativePath = workspace.relativePath ?? '';
  if (
    relativePath.includes('\0')
    || relativePath.startsWith('/')
    || relativePath.startsWith('\\')
    || /^[A-Za-z]:[\\/]/.test(relativePath)
    || containsTraversal(relativePath)
  ) {
    return rejected('WORKSPACE_PATH_INVALID', 'view.workspace.relativePath');
  }

  const grant = policy.workspaceEntries.find((entry) => (
    entry.entryType === workspace.entryType
    && entry.entryId === workspace.entryId
  ));
  if (!grant || !grant.allowedRelativePaths.includes(relativePath)) {
    return rejected('WORKSPACE_NOT_ALLOWED', 'view.workspace');
  }
  return { ok: true, action };
}

function parseOrigin(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.origin !== value || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function validateBusinessIds(action: SessionPresentationAction, url: URL): SessionPresentationNavigationResult {
  if (action.view.kind !== 'artifact') return { ok: true, action };
  const { projectId, buildId, artifactId } = action.view.artifact;
  if ((projectId !== undefined && !BUSINESS_ID.test(projectId)) || (buildId !== undefined && !BUSINESS_ID.test(buildId))) {
    return rejected('BUSINESS_ID_INVALID', 'view.artifact');
  }
  if (
    (projectId !== undefined && url.searchParams.get('project') !== projectId)
    || (buildId !== undefined && url.searchParams.get('build') !== buildId)
    || (url.searchParams.has('artifact') && url.searchParams.get('artifact') !== artifactId)
    || (url.searchParams.has('session') && url.searchParams.get('session') !== action.source.sessionId)
  ) {
    return rejected('BUSINESS_ID_MISMATCH', 'view.url');
  }
  return { ok: true, action };
}

/** Validates navigation against host-supplied, exact runtime grants. */
export function validateSessionPresentationNavigation(
  action: SessionPresentationAction,
  policy: SessionPresentationNavigationPolicy,
): SessionPresentationNavigationResult {
  if (action.view.kind === 'workspace') return validateWorkspace(action, policy);
  const rawUrl = action.view.url;
  if (rawUrl === undefined) return { ok: true, action };
  if (rawUrl.startsWith('//') || rawUrl.includes('\\')) return rejected('URL_INVALID', 'view.url');
  const current = parseOrigin(policy.currentOrigin);
  let url: URL;
  try {
    url = rawUrl.startsWith('/') && current ? new URL(rawUrl, current.origin) : new URL(rawUrl);
  } catch {
    return rejected('URL_INVALID', 'view.url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return rejected('URL_SCHEME_NOT_ALLOWED', 'view.url');
  }
  if (url.username !== '' || url.password !== '') {
    return rejected('URL_CREDENTIALS_NOT_ALLOWED', 'view.url');
  }
  if (containsTraversal(rawUrl.split(/[?#]/, 1)[0] ?? '')) {
    return rejected('URL_INVALID', 'view.url');
  }

  const isSameOrigin = current !== undefined && url.origin === current.origin;
  let routes: readonly string[] | undefined;
  if (isSameOrigin) {
    routes = policy.sameOriginRoutes;
  } else {
    const service = policy.loopbackServices.find((candidate) => {
      const registered = parseOrigin(candidate.origin);
      return registered !== undefined
        && LOOPBACK_HOSTS.has(registered.hostname)
        && registered.origin === url.origin;
    });
    routes = service?.routes;
  }
  if (routes === undefined) return rejected('ORIGIN_NOT_ALLOWED', 'view.url');
  if (!routes.includes(url.pathname)) return rejected('ROUTE_NOT_ALLOWED', 'view.url');

  return validateBusinessIds(action, url);
}
