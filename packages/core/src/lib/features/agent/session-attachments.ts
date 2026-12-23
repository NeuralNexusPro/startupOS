import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { getDataRoot } from '../../paths';
import type { SessionAttachmentRequest } from '../../integrations/electron/services/workspace';
import { imageMime } from '../../integrations/pi-agent/chat-images';
import { CHAT_FILE_LIMITS, CHAT_IMAGE_LIMITS } from '../../../types/chat-image';
import {
  assertSessionMessageOwnership,
  mapSessionDisplayMessages,
  type HistoryAttachment,
} from '../../integrations/pi-agent/session-restore';

const fields = new Set(['sessionId', 'projectId', 'entryType', 'entryId', 'messageId', 'index']);

export function isSessionAttachmentRequest(value: unknown): value is SessionAttachmentRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== fields.size || keys.some(key => !fields.has(key))) return false;
  const { sessionId, projectId, entryType, entryId, messageId, index } = value as Record<string, unknown>;
  return typeof sessionId === 'string' && /^[\w-]{1,240}$/.test(sessionId)
    && [projectId, entryId].every(id => typeof id === 'string' && id.length > 0 && id.length <= 255
      && !/^[.\s]|[.\s]$|[\\/:*?"<>|\p{Cc}]/u.test(id))
    && (entryType === 'agent' || entryType === 'role-agent' || entryType === 'skill')
    && typeof messageId === 'string' && messageId.trim().length > 0 && messageId.length <= 256
    && typeof index === 'number' && Number.isSafeInteger(index) && index >= 0;
}

function unavailable(): never {
  throw new Error('附件不存在或无法读取');
}

// All segments below the canonical data root come from validated single names.
// Never reopen by name after validation, including when streaming the response.
async function openRegularFile(filePath: string) {
  if (await fs.realpath(filePath) !== filePath) unavailable();
  const handle = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    const current = await fs.lstat(filePath, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.ino !== current.ino || stat.dev !== current.dev
      || await fs.realpath(filePath) !== filePath) unavailable();
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

interface AttachmentIndex {
  directory: string;
  byMessage: Map<string, readonly HistoryAttachment[]>;
}

// Cache only references. Re-stat the persisted session on each request and coalesce
// concurrent requests for the same version, without keeping message bodies or bytes.
const indexes = new Map<string, Promise<AttachmentIndex>>();

async function indexSession(
  handle: FileHandle, dataRoot: string, request: SessionAttachmentRequest,
): Promise<AttachmentIndex> {
  // Read the JsonStore envelope through the checked descriptor. A pathname read
  // here would follow a swapped symlink and could log malformed session content.
  const { data: session } = JSON.parse(await handle.readFile('utf8')) as { data: unknown };
  assertSessionMessageOwnership(session, request);
  const { agentType, projectContext, messages } = session as {
    agentType: string; projectContext: { currentPath?: string }; messages: unknown[];
  };
  const current = projectContext.currentPath;
  if (!current || !Array.isArray(messages) || current.split(/[\\/]/).includes('..')) unavailable();
  const collection = ['project', 'project-agent', 'project-initialization', 'skill'].includes(agentType)
    ? 'projects' : 'agents';
  const relative = path.join(collection, request.projectId);
  const directory = path.join(dataRoot, relative);
  const normalized = path.normalize(current.replace(/\\/g, '/')).replace(/[\\/]+$/, '');
  if (![directory, path.resolve(getDataRoot(), relative), relative, path.join('data', relative)].includes(normalized)) {
    unavailable();
  }

  const byMessage = new Map<string, readonly HistoryAttachment[]>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'string') continue;
    if (seen.has(message.id)) {
      byMessage.delete(message.id);
      continue;
    }
    seen.add(message.id);
    if (!('role' in message) || message.role !== 'user') continue;
    const files = mapSessionDisplayMessages([message])[0]?.historyDisplay?.files;
    if (files?.length) byMessage.set(message.id, files);
  }
  return { directory, byMessage };
}

async function lookup(request: SessionAttachmentRequest) {
  const root = await fs.realpath(getDataRoot());
  const source = path.join(root, 'projects', request.projectId, 'sessions', `${request.sessionId}.json`);
  const { handle, stat } = await openRegularFile(source);
  try {
    const key = JSON.stringify([source, request.entryType, request.entryId,
      String(stat.dev), String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)]);
    let pending = indexes.get(key);
    if (!pending) {
      pending = indexSession(handle, root, request);
      indexes.set(key, pending);
      if (indexes.size > 8) indexes.delete(indexes.keys().next().value!);
    }
    const { directory, byMessage } = await pending.catch(() => {
      indexes.delete(key);
      return unavailable();
    });
    const file = byMessage.get(request.messageId)?.[request.index];
    if (!file) unavailable();
    return { file, filePath: path.join(directory, file.path) };
  } finally {
    await handle.close();
  }
}

async function webContentType(handle: FileHandle, file: HistoryAttachment, size: number): Promise<string> {
  if (file.mimeType?.startsWith('image/')) return file.mimeType;
  const ext = path.extname(file.path).toLowerCase();
  if (ext === '.pdf' && (!file.mimeType || file.mimeType === 'application/pdf')) {
    const prefix = Buffer.alloc(5);
    await handle.read(prefix, 0, prefix.length, 0);
    if (prefix.equals(Buffer.from('%PDF-'))) return 'application/pdf';
  }
  // Validate in bounded chunks only for a requested text preview. stat never decodes a document.
  if (/^\.(txt|md|markdown|log|csv|tsv)$/.test(ext)
    && (!file.mimeType || /^text\/(plain|markdown|csv|tab-separated-values)$/.test(file.mimeType))) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunk = Buffer.alloc(64 * 1024);
    try {
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(size - offset, chunk.length), offset);
        const bytes = chunk.subarray(0, bytesRead);
        if (!bytesRead || bytes.includes(0)) return 'application/octet-stream';
        decoder.decode(bytes, { stream: true });
        offset += bytesRead;
      }
      decoder.decode();
      return 'text/plain; charset=utf-8';
    } catch {
      return 'application/octet-stream';
    }
  }
  return 'application/octet-stream';
}

interface AttachmentResults {
  stat: { size: number };
  image: { mimeType: string; bytes: Uint8Array };
  stream: { name: string; size: number; contentType: string; body: ReadableStream<Uint8Array> | null };
}

export function readSessionAttachment<M extends keyof AttachmentResults>(
  request: unknown, mode: M,
): Promise<AttachmentResults[M]>;
export async function readSessionAttachment(
  request: unknown, mode: keyof AttachmentResults,
): Promise<AttachmentResults[keyof AttachmentResults]> {
  let handle: FileHandle | undefined;
  try {
    if (!isSessionAttachmentRequest(request)) unavailable();
    const { file, filePath } = await lookup(request);
    const opened = await openRegularFile(filePath);
    handle = opened.handle;
    const size = Number(opened.stat.size);
    if ((file.size !== undefined && file.size !== size) || size > CHAT_FILE_LIMITS.maxBytes) unavailable();
    const mimeType = file.mimeType;
    if (mimeType?.startsWith('image/')) {
      if (!size || size > CHAT_IMAGE_LIMITS.maxBytes) unavailable();
      const prefix = Buffer.alloc(12);
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      if (imageMime(prefix.subarray(0, bytesRead)) !== mimeType) unavailable();
    }
    if (mode === 'stat') return { size };
    if (mode === 'image') {
      if (!mimeType?.startsWith('image/')) unavailable();
      const bytes = new Uint8Array(size);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (!bytesRead) unavailable();
        offset += bytesRead;
      }
      if (imageMime(Buffer.from(bytes.buffer)) !== mimeType) unavailable();
      return { mimeType, bytes };
    }
    const contentType = await webContentType(handle, file, size);
    const stream = size ? handle.createReadStream({ start: 0, end: size - 1 }) : null;
    const body = stream ? Readable.toWeb(stream, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array> : null;
    if (stream) handle = undefined; // createReadStream closes on EOF, error or cancellation.
    return { name: file.name, size, contentType, body };
  } catch {
    return unavailable();
  } finally {
    await handle?.close();
  }
}
