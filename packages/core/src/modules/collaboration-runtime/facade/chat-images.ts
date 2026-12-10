import { createAutoModel, createRuntimeModel } from '../../../lib/integrations/pi-agent/server-config';
import { prepareChatImages } from '../../../lib/integrations/pi-agent/chat-images';
import type { RuntimeLLMConfig } from '../../../lib/integrations/pi-agent/llm-config';

export async function prepareWorkerChatImages(worker: { getChatImageContext(): { workingDirectory: string; model?: RuntimeLLMConfig & { id?: string } } }, images: unknown) {
  const context = worker.getChatImageContext();
  const model = context.model ? createRuntimeModel({ ...context.model, model: context.model.model ?? context.model.id }) : createAutoModel();
  return prepareChatImages(context.workingDirectory, model, images);
}

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getDataRoot } from '../../../lib/paths';
import { ChatImageError, parseChatImages, type ChatImageReference } from '../../../types/chat-image';
import type { CollaborationSession } from '../session/types';

function inputFile(projectId: string, runId: string): string {
  if (!projectId || /[\\/]/.test(projectId) || projectId === '..') throw new Error('INVALID_PROJECT_ID');
  return path.join(getDataRoot(), 'projects', projectId, 'collaboration-image-inputs', `${createHash('sha256').update(runId).digest('hex')}.json`);
}

export function collaborationImageRoot(projectId: string, sessionId: string): string {
  if ([projectId, sessionId].some(id => !id || /[\\/]/.test(id) || id === '..')) throw new Error('INVALID_SESSION_ID');
  return path.join(getDataRoot(), 'projects', projectId, 'collaboration-sessions', sessionId, 'attachments');
}

/** Freeze the references for a run before advancing it; later chat cannot replace them. */
export async function persistCollaborationRunImages(session: CollaborationSession, runId: string): Promise<void> {
  if (!session.inputImages?.length) return;
  const file = inputFile(session.projectId, runId);
  const value = { sessionId: session.id, images: session.inputImages, llmConfig: session.config.llmConfig };
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.writeFile(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = JSON.parse(await fs.readFile(file, 'utf8')) as { sessionId?: string; images?: unknown };
    if (existing.sessionId !== value.sessionId || JSON.stringify(existing.images) !== JSON.stringify(value.images)) {
      throw new ChatImageError('INVALID_IMAGE', '任务图片引用已冻结，不能覆盖其他会话或输入');
    }
  }
}

export async function readCollaborationRunImages(projectId: string, runId: string): Promise<{
  root: string; images: ChatImageReference[]; llmConfig?: RuntimeLLMConfig;
} | undefined> {
  try {
    const value = JSON.parse(await fs.readFile(inputFile(projectId, runId), 'utf8')) as { sessionId: string; images: unknown; llmConfig?: RuntimeLLMConfig };
    return { root: collaborationImageRoot(projectId, value.sessionId), images: parseChatImages(value.images), llmConfig: value.llmConfig };
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}
