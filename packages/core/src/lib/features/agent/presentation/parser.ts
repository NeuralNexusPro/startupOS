import {
  SESSION_PRESENTATION_TARGET,
  SESSION_PRESENTATION_VERSION,
  type SessionPresentationAction,
  type SessionPresentationActionName,
  type SessionPresentationArtifactReference,
  type SessionPresentationErrorCode,
  type SessionPresentationParseResult,
  type SessionPresentationView,
  type SessionPresentationWorkspaceReference,
  type TrustedPresentationContext,
  type WorkspaceEntryType,
} from './types';

const MAX_ID_LENGTH = 128;
const MAX_TITLE_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const MAX_MEDIA_TYPE_LENGTH = 128;
const MAX_TOOL_RESULT_JSON_LENGTH = 1_000_000;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(code: SessionPresentationErrorCode, path?: string): SessionPresentationParseResult {
  return { status: 'invalid', error: { code, path } };
}

function parseToolResultTexts(input: UnknownRecord): unknown[] {
  const content = input['content'];
  if (!Array.isArray(content)) return [];
  const parsed: unknown[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = block['text'].trim();
    if (!text.startsWith('{') || text.length > MAX_TOOL_RESULT_JSON_LENGTH) continue;
    try {
      parsed.push(JSON.parse(text) as unknown);
    } catch {
      // Non-JSON text blocks are normal tool output and carry no presentation action.
    }
  }
  return parsed;
}

function extractEnvelope(input: unknown, allowTextEnvelope = true): { found: false } | { found: true; value: unknown } {
  if (!isRecord(input)) return { found: false };
  if ('presentationAction' in input) return { found: true, value: input['presentationAction'] };

  // Pi Agent tool events carry the tool's domain value in `details`; the
  // outer object also contains text content for the model.
  const details = input['details'];
  if (isRecord(details) && 'presentationAction' in details) {
    return { found: true, value: details['presentationAction'] };
  }

  const structuredContent = input['structuredContent'];
  if (isRecord(structuredContent) && 'presentationAction' in structuredContent) {
    return { found: true, value: structuredContent['presentationAction'] };
  }

  // Some Pi Agent transports preserve only the model-facing text blocks from
  // an AgentToolResult. Parse the bounded JSON envelope, then apply the same
  // trusted runtime binding and presentation validation below.
  if (allowTextEnvelope) {
    for (const parsedText of parseToolResultTexts(input)) {
      const parsedEnvelope = extractEnvelope(parsedText, false);
      if (parsedEnvelope.found) return parsedEnvelope;
    }
  }

  if ('version' in input || 'target' in input) return { found: true, value: input };
  return { found: false };
}

function readString(
  record: UnknownRecord,
  key: string,
  path: string,
  maxLength: number,
  identifier = false,
): { ok: true; value: string } | { ok: false; result: SessionPresentationParseResult } {
  const value = record[key];
  if (value === undefined || value === null || value === '') {
    return { ok: false, result: invalid('MISSING_FIELD', path) };
  }
  if (typeof value !== 'string') {
    return { ok: false, result: invalid('INVALID_FIELD', path) };
  }
  if (value.length > maxLength) {
    return { ok: false, result: invalid('FIELD_TOO_LONG', path) };
  }
  if (identifier && !SAFE_IDENTIFIER.test(value)) {
    return { ok: false, result: invalid('INVALID_FIELD', path) };
  }
  return { ok: true, value };
}

function readOptionalString(
  record: UnknownRecord,
  key: string,
  path: string,
  maxLength: number,
  identifier = false,
): { ok: true; value?: string } | { ok: false; result: SessionPresentationParseResult } {
  if (record[key] === undefined) return { ok: true };
  const required = readString(record, key, path, maxLength, identifier);
  if (required.ok === false) return required;
  return { ok: true, value: required.value };
}

function parseWorkspace(value: unknown):
  | { ok: true; value: SessionPresentationWorkspaceReference }
  | { ok: false; result: SessionPresentationParseResult } {
  if (!isRecord(value)) return { ok: false, result: invalid('MISSING_FIELD', 'view.workspace') };
  const entryType = readString(value, 'entryType', 'view.workspace.entryType', MAX_ID_LENGTH);
  if (entryType.ok === false) return { ok: false, result: entryType.result };
  if (!['session', 'project', 'agent'].includes(entryType.value)) {
    return { ok: false, result: invalid('INVALID_FIELD', 'view.workspace.entryType') };
  }
  const entryId = readString(value, 'entryId', 'view.workspace.entryId', MAX_ID_LENGTH, true);
  if (entryId.ok === false) return { ok: false, result: entryId.result };
  const relativePath = readOptionalString(value, 'relativePath', 'view.workspace.relativePath', MAX_URL_LENGTH);
  if (relativePath.ok === false) return { ok: false, result: relativePath.result };
  return {
    ok: true,
    value: {
      entryType: entryType.value as WorkspaceEntryType,
      entryId: entryId.value,
      ...(relativePath.value === undefined ? {} : { relativePath: relativePath.value }),
    },
  };
}

function parseArtifact(value: unknown):
  | { ok: true; value: SessionPresentationArtifactReference }
  | { ok: false; result: SessionPresentationParseResult } {
  if (!isRecord(value)) return { ok: false, result: invalid('MISSING_FIELD', 'view.artifact') };
  const artifactId = readString(value, 'artifactId', 'view.artifact.artifactId', MAX_ID_LENGTH, true);
  if (artifactId.ok === false) return { ok: false, result: artifactId.result };
  const mediaType = readString(value, 'mediaType', 'view.artifact.mediaType', MAX_MEDIA_TYPE_LENGTH);
  if (mediaType.ok === false) return { ok: false, result: mediaType.result };
  const projectId = readOptionalString(value, 'projectId', 'view.artifact.projectId', MAX_ID_LENGTH, true);
  if (projectId.ok === false) return { ok: false, result: projectId.result };
  const buildId = readOptionalString(value, 'buildId', 'view.artifact.buildId', MAX_ID_LENGTH, true);
  if (buildId.ok === false) return { ok: false, result: buildId.result };
  return {
    ok: true,
    value: {
      artifactId: artifactId.value,
      mediaType: mediaType.value,
      ...(projectId.value === undefined ? {} : { projectId: projectId.value }),
      ...(buildId.value === undefined ? {} : { buildId: buildId.value }),
    },
  };
}

function parseView(value: unknown):
  | { ok: true; value: SessionPresentationView }
  | { ok: false; result: SessionPresentationParseResult } {
  if (!isRecord(value)) return { ok: false, result: invalid('MISSING_FIELD', 'view') };
  const viewId = readString(value, 'viewId', 'view.viewId', MAX_ID_LENGTH, true);
  if (viewId.ok === false) return { ok: false, result: viewId.result };
  const kind = readString(value, 'kind', 'view.kind', MAX_ID_LENGTH);
  if (kind.ok === false) return { ok: false, result: kind.result };
  if (!['workspace', 'page', 'artifact'].includes(kind.value)) {
    return { ok: false, result: invalid('UNSUPPORTED_VIEW_KIND', 'view.kind') };
  }
  const title = readString(value, 'title', 'view.title', MAX_TITLE_LENGTH);
  if (title.ok === false) return { ok: false, result: title.result };

  if (kind.value === 'workspace') {
    const workspace = parseWorkspace(value['workspace']);
    if (workspace.ok === false) return { ok: false, result: workspace.result };
    return { ok: true, value: { viewId: viewId.value, kind: 'workspace', title: title.value, workspace: workspace.value } };
  }

  const url = readOptionalString(value, 'url', 'view.url', MAX_URL_LENGTH);
  if (url.ok === false) return { ok: false, result: url.result };
  if (kind.value === 'page') {
    if (url.value === undefined) return { ok: false, result: invalid('MISSING_FIELD', 'view.url') };
    return { ok: true, value: { viewId: viewId.value, kind: 'page', title: title.value, url: url.value } };
  }

  const artifact = parseArtifact(value['artifact']);
  if (artifact.ok === false) return { ok: false, result: artifact.result };
  return {
    ok: true,
    value: {
      viewId: viewId.value,
      kind: 'artifact',
      title: title.value,
      ...(url.value === undefined ? {} : { url: url.value }),
      artifact: artifact.value,
    },
  };
}

/**
 * Parses an optional presentation envelope without mutating session/UI state.
 * Ordinary tool results return `absent`, preserving legacy tool behavior.
 */
export function parseSessionPresentationAction(
  input: unknown,
  trustedContext: TrustedPresentationContext,
): SessionPresentationParseResult {
  const envelope = extractEnvelope(input);
  if (!envelope.found) return { status: 'absent' };
  if (!isRecord(envelope.value)) return invalid('INVALID_ENVELOPE');
  const value = envelope.value;

  if (value['version'] !== SESSION_PRESENTATION_VERSION) {
    return invalid('UNSUPPORTED_VERSION', 'version');
  }
  if (value['target'] !== SESSION_PRESENTATION_TARGET) {
    return invalid('UNSUPPORTED_TARGET', 'target');
  }
  const actionId = readString(value, 'actionId', 'actionId', MAX_ID_LENGTH, true);
  if (actionId.ok === false) return actionId.result;
  if (value['action'] !== 'open' && value['action'] !== 'focus') {
    return invalid('UNSUPPORTED_ACTION', 'action');
  }
  const view = parseView(value['view']);
  if (view.ok === false) return view.result;
  const source = value['source'];
  if (!isRecord(source)) return invalid('MISSING_FIELD', 'source');

  const sourceToolCallId = readString(source, 'toolCallId', 'source.toolCallId', MAX_ID_LENGTH, true);
  if (sourceToolCallId.ok === false) return sourceToolCallId.result;
  const sourceToolName = readString(source, 'toolName', 'source.toolName', MAX_ID_LENGTH, true);
  if (sourceToolName.ok === false) return sourceToolName.result;
  const sourceSessionId = readOptionalString(source, 'sessionId', 'source.sessionId', MAX_ID_LENGTH, true);
  if (sourceSessionId.ok === false) return sourceSessionId.result;

  if (sourceSessionId.value !== undefined && sourceSessionId.value !== trustedContext.sessionId) {
    return invalid('SESSION_CONTEXT_MISMATCH', 'source.sessionId');
  }
  if (sourceToolCallId.value !== trustedContext.toolCallId) {
    return invalid('TOOL_CALL_CONTEXT_MISMATCH', 'source.toolCallId');
  }
  if (sourceToolName.value !== trustedContext.toolName) {
    return invalid('TOOL_NAME_CONTEXT_MISMATCH', 'source.toolName');
  }

  const action: SessionPresentationAction = {
    version: SESSION_PRESENTATION_VERSION,
    target: SESSION_PRESENTATION_TARGET,
    actionId: actionId.value,
    action: value['action'] as SessionPresentationActionName,
    view: view.value,
    source: { ...trustedContext },
  };
  return { status: 'valid', action };
}
