export const SESSION_PRESENTATION_VERSION = '1.0' as const;
export const SESSION_PRESENTATION_TARGET = 'originos-conversation-sidebar' as const;

export type SessionPresentationViewKind = 'workspace' | 'page' | 'artifact';
export type SessionPresentationActionName = 'open' | 'focus';
export type WorkspaceEntryType = 'session' | 'project' | 'agent';

export interface SessionPresentationWorkspaceReference {
  entryType: WorkspaceEntryType;
  entryId: string;
  relativePath?: string;
}

export interface SessionPresentationArtifactReference {
  artifactId: string;
  mediaType: string;
  projectId?: string;
  buildId?: string;
}

export interface SessionPresentationWorkspaceView {
  viewId: string;
  kind: 'workspace';
  title: string;
  workspace: SessionPresentationWorkspaceReference;
}

export interface SessionPresentationPageView {
  viewId: string;
  kind: 'page';
  title: string;
  url: string;
}

export interface SessionPresentationArtifactView {
  viewId: string;
  kind: 'artifact';
  title: string;
  url?: string;
  artifact: SessionPresentationArtifactReference;
}

export type SessionPresentationView =
  | SessionPresentationWorkspaceView
  | SessionPresentationPageView
  | SessionPresentationArtifactView;

export interface SessionPresentationActionInput {
  version: typeof SESSION_PRESENTATION_VERSION;
  target: typeof SESSION_PRESENTATION_TARGET;
  actionId: string;
  action: SessionPresentationActionName;
  view: SessionPresentationView;
  source: {
    sessionId?: string;
    toolCallId: string;
    toolName: string;
  };
}

export interface TrustedPresentationContext {
  sessionId: string;
  toolCallId: string;
  toolName: string;
}

export interface SessionPresentationAction extends Omit<SessionPresentationActionInput, 'source'> {
  source: TrustedPresentationContext;
}

export type SessionPresentationErrorCode =
  | 'INVALID_ENVELOPE'
  | 'MISSING_FIELD'
  | 'INVALID_FIELD'
  | 'FIELD_TOO_LONG'
  | 'UNSUPPORTED_VERSION'
  | 'UNSUPPORTED_TARGET'
  | 'UNSUPPORTED_ACTION'
  | 'UNSUPPORTED_VIEW_KIND'
  | 'SESSION_CONTEXT_MISMATCH'
  | 'TOOL_CALL_CONTEXT_MISMATCH'
  | 'TOOL_NAME_CONTEXT_MISMATCH'
  | 'URL_INVALID'
  | 'URL_SCHEME_NOT_ALLOWED'
  | 'URL_CREDENTIALS_NOT_ALLOWED'
  | 'ORIGIN_NOT_ALLOWED'
  | 'ROUTE_NOT_ALLOWED'
  | 'BUSINESS_ID_INVALID'
  | 'BUSINESS_ID_MISMATCH'
  | 'WORKSPACE_PATH_INVALID'
  | 'WORKSPACE_NOT_ALLOWED';

export interface SessionPresentationError {
  code: SessionPresentationErrorCode;
  path?: string;
}

export type SessionPresentationParseResult =
  | { status: 'absent' }
  | { status: 'invalid'; error: SessionPresentationError }
  | { status: 'valid'; action: SessionPresentationAction };

export interface RegisteredPresentationLoopbackService {
  origin: string;
  routes: readonly string[];
}

export interface RegisteredPresentationWorkspaceEntry {
  entryType: WorkspaceEntryType;
  entryId: string;
  /**
   * Canonical, data-root-confined relative paths supplied by the trusted host.
   * An empty string grants the entry root. Unlisted paths, including symlink
   * aliases that were not canonicalized into this list, remain denied.
   */
  allowedRelativePaths: readonly string[];
}

export interface SessionPresentationNavigationPolicy {
  currentOrigin: string;
  sameOriginRoutes: readonly string[];
  loopbackServices: readonly RegisteredPresentationLoopbackService[];
  workspaceEntries: readonly RegisteredPresentationWorkspaceEntry[];
}

export type SessionPresentationNavigationResult =
  | { ok: true; action: SessionPresentationAction }
  | { ok: false; error: SessionPresentationError };

export interface SessionPresentationIdempotencyResult {
  duplicate: boolean;
  keys: string[];
}
