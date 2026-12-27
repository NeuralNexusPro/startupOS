import { z } from 'zod';

import type { BoardAttachment, BoardLaunchRequest } from '@originos/core/lib/features/agent-collaboration';

export type { BoardAttachment };
export const maxBoardFiles = 100;
export const maxBoardFileBytes = 32 * 1024 * 1024;

// The renderer only handles public receipts. The server verifies their origin and contents.
const receipt = z.object({
  id: z.string().uuid(), name: z.string().min(1).regex(/^[^/\\\p{Cc}]+$/u),
  size: z.number().int().positive().max(maxBoardFileBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const receipts = z.array(receipt).min(1).max(maxBoardFiles);

export function validBoardFiles(value: unknown): value is BoardAttachment[] {
  return receipts.safeParse(value).success;
}

export async function uploadBoardFile(
  target: Pick<BoardLaunchRequest, 'definitionId' | 'version'>, file: File, signal: AbortSignal,
): Promise<BoardAttachment> {
  if (!file.size || file.size > maxBoardFileBytes) { throw new Error('文件须大于 0 字节且不超过 32 MiB'); }
  const body = new FormData();
  body.set('definitionId', target.definitionId);
  body.set('version', String(target.version));
  body.set('file', file);
  const response = await fetch('/api/agent-collaborations/attachments', {
    method: 'POST', body, mode: 'same-origin', redirect: 'error', signal,
  });
  const result = await response.json() as { data?: unknown; error?: string };
  if (!response.ok) { throw new Error(result.error || '上传失败'); }
  const parsed = receipt.safeParse(result.data);
  if (!parsed.success || parsed.data.size !== file.size || parsed.data.name !== file.name) { throw new Error('无法确认上传结果'); }
  return parsed.data;
}
