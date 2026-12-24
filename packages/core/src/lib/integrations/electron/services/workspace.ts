import { CHAT_IMAGE_LIMITS } from '../../../../types/chat-image';
import type { RestoreAgentSessionRequest } from '../../pi-agent/session-restore';
import { getIpcRenderer, isElectron } from '../env';
import {
  IPC_CHANNELS,
  type IpcResponse,
  type EntryExportRequest,
  type EntryExportResponse,
  type WorkspaceUploadRequest,
  type WorkspaceUploadResponse,
} from '../ipc-protocol';

async function readJsonResponse<T>(response: Response): Promise<T> {
  const payload = (await response.json()) as T;
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: string } }).error?.message || response.statusText
        : response.statusText;
    throw new Error(message);
  }
  return payload;
}

// ── Workspace Resolve ─────────────────────────────────────────

export async function resolveWorkspace(entryType: string, entryId: string): Promise<IpcResponse<unknown>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<unknown>>(
      IPC_CHANNELS.WORKSPACE_RESOLVE,
      { entryType, entryId }
    );
  }

  const response = await fetch(`/api/workspace/resolve?entryType=${encodeURIComponent(entryType)}&entryId=${encodeURIComponent(entryId)}`);
  return readJsonResponse<IpcResponse<unknown>>(response);
}

// ── Workspace File List ───────────────────────────────────────

export async function listWorkspaceFiles(basePath: string): Promise<IpcResponse<unknown>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<unknown>>(
      IPC_CHANNELS.WORKSPACE_FILE_LIST,
      { basePath }
    );
  }

  const response = await fetch(`/api/workspace/files?basePath=${encodeURIComponent(basePath)}`);
  return readJsonResponse<IpcResponse<unknown>>(response);
}

// ── Workspace File Read ───────────────────────────────────────

export async function readWorkspaceFile(basePath: string, filePath: string[]): Promise<IpcResponse<unknown>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<unknown>>(
      IPC_CHANNELS.WORKSPACE_FILE_READ,
      { basePath, filePath }
    );
  }

  const encodedPath = filePath.map(encodeURIComponent).join('/');
  const response = await fetch(`/api/workspace/files/${encodedPath}?basePath=${encodeURIComponent(basePath)}`);
  return readJsonResponse<IpcResponse<unknown>>(response);
}

// ── Workspace File Write ──────────────────────────────────────

export async function writeWorkspaceFile(basePath: string, filePath: string[], content: string): Promise<IpcResponse<unknown>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<unknown>>(
      IPC_CHANNELS.WORKSPACE_FILE_WRITE,
      { basePath, filePath, content }
    );
  }

  const encodedPath = filePath.map(encodeURIComponent).join('/');
  const response = await fetch(`/api/workspace/files/${encodedPath}?basePath=${encodeURIComponent(basePath)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  });
  return readJsonResponse<IpcResponse<unknown>>(response);
}

// ── Workspace File Delete ─────────────────────────────────────

export async function deleteWorkspaceFile(basePath: string, filePath: string[]): Promise<IpcResponse<unknown>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<unknown>>(
      IPC_CHANNELS.WORKSPACE_FILE_DELETE,
      { basePath, filePath }
    );
  }

  const encodedPath = filePath.map(encodeURIComponent).join('/');
  const response = await fetch(`/api/workspace/files/${encodedPath}?basePath=${encodeURIComponent(basePath)}`, {
    method: 'DELETE',
  });
  return readJsonResponse<IpcResponse<unknown>>(response);
}

// ── Workspace File Upload ─────────────────────────────────────

export async function uploadWorkspaceFiles(request: WorkspaceUploadRequest): Promise<IpcResponse<WorkspaceUploadResponse>> {
  if (isElectron()) {
    return getIpcRenderer().invoke<IpcResponse<WorkspaceUploadResponse>>(
      IPC_CHANNELS.WORKSPACE_FILE_UPLOAD,
      request
    );
  }

  const formData = new FormData();
  for (const file of request.files) {
    const content = file.encoding === 'base64' && typeof file.content === 'string'
      ? Uint8Array.from(atob(file.content), (character) => character.charCodeAt(0))
      : file.content;
    formData.append('files', new Blob([content], { type: file.mimeType ?? file.mediaType }), file.name);
  }

  const response = await fetch(`/api/workspace/upload?basePath=${encodeURIComponent(request.basePath)}`, {
    method: 'POST',
    body: formData,
  });
  return readJsonResponse<IpcResponse<WorkspaceUploadResponse>>(response);
}

// ── Entry Export ─────────────────────────────────────────────

export async function exportWorkspaceEntry(
  request: EntryExportRequest,
): Promise<IpcResponse<EntryExportResponse>> {
  if (!isElectron()) {
    return {
      success: false,
      error: {
        code: 'UNAVAILABLE',
        message: 'Directory export is only available in the desktop application',
      },
      timestamp: new Date().toISOString(),
    };
  }

  return getIpcRenderer().invoke<IpcResponse<EntryExportResponse>>(
    IPC_CHANNELS.ENTRY_EXPORT,
    request,
  );
}

// Historical attachments are addressed by a persisted message, never a client path.
export type SessionAttachmentRequest = RestoreAgentSessionRequest & {
  messageId: string;
  index: number;
};

export function sessionAttachmentUrl(request: SessionAttachmentRequest): string {
  const { sessionId, projectId, entryType, entryId, messageId, index } = request;
  const query = new URLSearchParams({ projectId, entryType, entryId, messageId, index: String(index) });
  return `/api/agent/sessions/${encodeURIComponent(sessionId)}/attachments?${query}`;
}

async function invokeAttachment<T>(channel: string, request: SessionAttachmentRequest): Promise<T> {
  const result = await getIpcRenderer().invoke<IpcResponse<T>>(channel, request);
  if (!result.success || !result.data) throw new Error('附件不存在或无法读取');
  return result.data;
}

export async function statSessionAttachment(request: SessionAttachmentRequest): Promise<{ size: number }> {
  if (isElectron()) return invokeAttachment(IPC_CHANNELS.SESSION_ATTACHMENT_STAT, request);
  const response = await fetch(sessionAttachmentUrl(request), { method: 'HEAD' });
  const length = response.headers.get('content-length');
  if (!response.ok || !length || !Number.isSafeInteger(Number(length)) || Number(length) < 0) {
    throw new Error('附件不存在或无法读取');
  }
  return { size: Number(length) };
}

export async function readSessionImage(request: SessionAttachmentRequest): Promise<Blob> {
  if (isElectron()) {
    const image = await invokeAttachment<{ bytes: Uint8Array; mimeType: string }>(
      IPC_CHANNELS.SESSION_ATTACHMENT_IMAGE, request,
    );
    return new Blob([image.bytes], { type: image.mimeType });
  }

  const response = await fetch(sessionAttachmentUrl(request));
  const size = Number(response.headers.get('content-length'));
  if (!response.ok || !/^image\/(png|jpeg|gif|webp)$/.test(response.headers.get('content-type') ?? '')
    || !(size > 0 && size <= CHAT_IMAGE_LIMITS.maxBytes)) {
    await response.body?.cancel();
    throw new Error('图片不存在或无法读取');
  }
  return response.blob();
}
