import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

import { getDataRoot } from '../../paths';
import { listUserAgents, type UserAgent } from '../user-registry';
import { boardAttachmentsSchema } from './board-attachment';
import { getPublishedAgentCollaboration } from './definition';
import { collaborationIdPattern } from './editor';
import { buildAgentCollaborationExecutionPlan } from './execution-plan';

import type { BoardAttachment, CollaborationExecutionCapabilities } from './types';

export type BoardAgents = readonly Pick<UserAgent, 'id' | 'agentType'>[];
export interface BoardLaunchRequest {
  requestId: string;
  definitionId: string;
  version: number;
  message: string;
  attachments?: readonly BoardAttachment[];
}

export class BoardRequestConflictError extends Error {
  constructor() { super('发起请求与已有协作任务冲突，请核对原任务或重新发起'); }
}

const indexSchema = z.object({
  definitionId: z.string().regex(collaborationIdPattern), version: z.number().int().safe().positive(),
  runId: z.string().regex(collaborationIdPattern), digest: z.string().regex(/^[a-f0-9]{64}$/),
});

export function normalizeBoardRequest(input: BoardLaunchRequest): BoardLaunchRequest {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message || Array.from(message).length > 4000) throw new TypeError('任务要求须为 1–4000 个字符');
  if (!Number.isSafeInteger(input.version) || input.version < 1 || typeof input.definitionId !== 'string'
    || !collaborationIdPattern.test(input.definitionId)) throw new TypeError('已发布协作版本无效');
  const request = { definitionId: input.definitionId, version: input.version, requestId: boardRequestId(input.requestId), message };
  if (input.attachments === undefined) return request;
  const attachments = boardAttachmentsSchema.safeParse(input.attachments);
  if (!attachments.success) throw new TypeError('附件引用无效，请重新选择 1 至 100 个文件');
  // HTTP and IPC normalize before a plan is available. Only the binding can interpret source text.
  if ('batchId' in input || 'directory' in input || 'inputDirectory' in input) {
    throw new TypeError('附件不能与输入目录或批次号同时使用');
  }
  return { ...request, attachments: attachments.data as BoardAttachment[] };
}

export function boardRequestId(value: string): string {
  if (!z.string().uuid().safeParse(value).success) throw new TypeError('请求标识必须是 UUID');
  return value.toLowerCase();
}

export function boardRequestDigest(input: BoardLaunchRequest): string {
  // Preserve the exact four-element encoding of already accepted text requests.
  const fields: unknown[] = [input.requestId, input.definitionId, input.version, input.message];
  if (input.attachments !== undefined) {
    fields.push(input.attachments.map(({ id, name, size, sha256 }) => [id, name, size, sha256]));
  }
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function requestFile(root: string, requestId: string): string {
  return path.join(root, 'agent-collaborations', '.board-requests', `${boardRequestId(requestId)}.json`);
}

/** Request index is a locator, never a source of execution status or message text. */
export async function readBoardRequestIndex(requestId: string, root = getDataRoot()) {
  const file = requestFile(root, requestId);
  let json: string;
  try { json = await fs.readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const data = indexSchema.parse(JSON.parse(json));
  if (data.runId !== `run-board-${boardRequestId(requestId)}`) throw new Error('协作请求索引已损坏');
  return { definitionId: data.definitionId, version: data.version, runId: data.runId, digest: data.digest };
}

/** Publish a complete immutable file with no overwrite, even after a stale lock. */
export async function createOnce(file: string, data: unknown): Promise<boolean> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { flag: 'wx' });
    await fs.link(tmp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally { await fs.rm(tmp, { force: true }); }
}

export async function reserveBoardRequest(input: BoardLaunchRequest, root: string): Promise<boolean> {
  const { requestId, definitionId, version } = input;
  return createOnce(requestFile(root, requestId), {
    definitionId, version, runId: `run-board-${requestId}`, digest: boardRequestDigest(input),
  });
}

async function directories(directory: string) {
  try { return await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

/** A draft revision never hides the last launchable published snapshot. */
export async function listLaunchableAgentCollaborations(
  root = getDataRoot(), agents: BoardAgents = listUserAgents(), capabilities?: CollaborationExecutionCapabilities,
) {
  const base = path.join(root, 'agent-collaborations');
  const entries = await directories(base);
  const result = [];
  for (const { name: id } of entries.filter((entry) => entry.isDirectory() && collaborationIdPattern.test(entry.name))) {
    const files = await directories(path.join(base, id, 'versions'));
    const versions = files.filter((file) => file.isFile()).map((file) => Number(/^v([1-9]\d*)\.json$/.exec(file.name)?.[1]))
      .filter(Number.isSafeInteger).sort((a, b) => b - a);
    for (const version of versions) {
      const snapshot = await getPublishedAgentCollaboration(id, version, root).catch((error: unknown) => {
        if (error instanceof SyntaxError || error instanceof TypeError) return null;
        throw error;
      });
      if (!snapshot || snapshot.id !== id || snapshot.version !== version || !Number.isFinite(Date.parse(snapshot.updatedAt))) continue;
      try { buildAgentCollaborationExecutionPlan(snapshot, agents, capabilities); } catch { continue; }
      result.push({ id, version, name: snapshot.name, publishedAt: snapshot.updatedAt, deliveryCount: snapshot.deliveries.length });
      break;
    }
  }
  return result.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}
