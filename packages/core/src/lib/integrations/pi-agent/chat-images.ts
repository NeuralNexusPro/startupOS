import path from 'node:path';
import { constants, promises as fs } from 'node:fs';
import { readUserConfig } from '../../storage/user-config';
import { CHAT_IMAGE_LIMITS, ChatImageError, parseChatImages } from '../../../types/chat-image';
import type { ChatImageReference, ChatImageContent, ChatModelCapability } from '../../../types/chat-image';

export { CHAT_IMAGE_LIMITS, ChatImageError, parseChatImages, hasChatMessage } from '../../../types/chat-image';
export type { ChatImageReference, ChatImageContent, ChatModelCapability } from '../../../types/chat-image';

export function normalizeVisionProvider(provider: string): string {
  if (provider === 'openai') return 'openai-compatible';
  if (provider === 'azure' || provider === 'azure-openai-responses') return 'azure-openai';
  if (provider === 'gemini') return 'google';
  return provider;
}

/** Every send reads the latest persisted switch, matched to the actual runtime identity. */
export function getChatModelCapability(model: { provider: string; id: string }): ChatModelCapability {
  const config = readUserConfig();
  const provider = normalizeVisionProvider(model.provider);
  const candidate = normalizeVisionProvider(config.llm?.provider ?? '') === provider ? config.llm : config.llmProviders?.[provider];
  return { provider, model: model.id, supportsVision: candidate?.enabled !== false
    && candidate?.model?.trim() === model.id && candidate?.supportsVision === true };
}

export function assertChatVision(model: { provider: string; id: string }): ChatModelCapability {
  const capability = getChatModelCapability(model);
  if (!capability.supportsVision) throw new ChatImageError('VISION_NOT_SUPPORTED', '当前模型不支持图片识别');
  return capability;
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

export function imageMime(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** The root comes exclusively from the restored session, never from the message body. */
export async function readChatImages(root: string | undefined, input: unknown): Promise<ChatImageContent[]> {
  const refs = parseChatImages(input);
  if (!refs.length) return [];
  if (!root) throw new ChatImageError('IMAGE_PATH_FORBIDDEN', '当前会话没有可用的图片上传目录');
  const result: ChatImageContent[] = [];
  let total = 0;
  try {
    const realRoot = await fs.realpath(root);
    for (const ref of refs) {
      if (path.isAbsolute(ref.path) || ref.path.includes('\\') || ref.path.split('/').includes('..')) {
        throw new ChatImageError('IMAGE_PATH_FORBIDDEN', '图片不属于当前会话的上传目录');
      }
      const filePath = path.resolve(realRoot, ref.path);
      const realFile = await fs.realpath(filePath);
      if (!within(realRoot, realFile) || realFile !== filePath) throw new ChatImageError('IMAGE_PATH_FORBIDDEN', '图片不属于当前会话的上传目录');
      const file = await fs.open(realFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        const openedPath = await fs.realpath(filePath);
        const current = await fs.stat(openedPath);
        if (!within(realRoot, openedPath) || openedPath !== filePath || current.dev !== stat.dev || current.ino !== stat.ino) {
          throw new ChatImageError('IMAGE_PATH_FORBIDDEN', '图片路径已更改，请重新上传');
        }
        total += stat.size;
        if (!stat.isFile() || stat.size === 0) throw new ChatImageError('INVALID_IMAGE', '图片文件无效');
        if (stat.size > CHAT_IMAGE_LIMITS.maxBytes || total > CHAT_IMAGE_LIMITS.maxTotalBytes) {
          throw new ChatImageError('IMAGE_LIMIT_EXCEEDED', '图片限制为单张 10 MiB、总计 20 MiB');
        }
        // Bounded read also protects against a file growing after stat().
        const bytes = Buffer.alloc(stat.size + 1);
        let bytesRead = 0;
        while (bytesRead < bytes.length) {
          const read = await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
          if (read.bytesRead === 0) break;
          bytesRead += read.bytesRead;
        }
        if (bytesRead !== stat.size) throw new ChatImageError('INVALID_IMAGE', '图片已更改，请重新上传');
        const content = bytes.subarray(0, bytesRead);
        if (imageMime(content) !== ref.mimeType) throw new ChatImageError('INVALID_IMAGE', '图片内容与声明的类型不一致');
        result.push({ type: 'image', data: content.toString('base64'), mimeType: ref.mimeType });
      } finally { await file.close(); }
    }
    return result;
  } catch (error) {
    if (error instanceof ChatImageError) throw error;
    throw new ChatImageError('INVALID_IMAGE', '图片不存在或无法读取，请重新上传');
  }
}

export async function prepareChatImages(root: string | undefined, model: { provider: string; id: string }, input: unknown): Promise<ChatImageReference[]> {
  const refs = parseChatImages(input);
  if (refs.length) { assertChatVision(model); await readChatImages(root, refs); }
  return refs;
}
