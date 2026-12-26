import { NextResponse } from 'next/server';

import { BoardRequestConflictError, stageBoardAttachment } from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';

import { maxBoardFileBytes } from '@/services/agent-collaboration/board-attachments';

import { localWorkerUser } from '../../collaboration/task-board/worker-access';
import { boundedBody, RequestTooLarge } from '../bounded-body';

const headers = { 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' };
const maxFormBytes = maxBoardFileBytes + 16 * 1024;

function failure(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status, headers });
}

function parseUpload(form: FormData): { definitionId: string; version: number; file: File } | null {
  const definitionId = form.get('definitionId');
  const rawVersion = form.get('version');
  const version = Number(rawVersion);
  const file = form.get('file');
  if (Array.from(form.keys()).length !== 3 || typeof definitionId !== 'string' || !collaborationIdPattern.test(definitionId)
    || typeof rawVersion !== 'string' || !/^[1-9]\d*$/.test(rawVersion) || !Number.isSafeInteger(version)
    || !file || typeof file === 'string' || !file.size || !file.name.trim() || file.name === '.' || file.name === '..'
    || /[/\\:\p{Cc}]/u.test(file.name)) { return null; }
  return { definitionId, version, file };
}

export async function POST(request: Request): Promise<NextResponse> {
  if (!localWorkerUser(request) || !request.headers.has('origin')) { return failure(403, '无权上传任务附件'); }
  if (new URL(request.url).search || !/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') ?? '')) {
    return failure(400, '附件请求格式无效');
  }

  let form: FormData;
  try { form = await boundedBody(request, maxFormBytes).formData(); }
  catch (error) {
    return error instanceof RequestTooLarge ? failure(413, '附件请求过大') : failure(400, '附件表单无效');
  }
  const input = parseUpload(form);
  if (!input) { return failure(400, '附件或协作版本无效'); }
  const { definitionId, version, file } = input;
  if (file.size > maxBoardFileBytes) { return failure(413, '每份文件最多 32 MiB'); }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { id, name, size, sha256 } = await stageBoardAttachment({ definitionId, version, name: file.name, bytes });
    return NextResponse.json({ data: { id, name, size, sha256 } }, { headers });
  } catch (error) {
    if (error instanceof TypeError) { return failure(400, '附件或协作版本无效'); }
    if (error instanceof BoardRequestConflictError) { return failure(409, '附件与当前协作版本冲突'); }
    return failure(500, '无法保存任务附件');
  }
}
