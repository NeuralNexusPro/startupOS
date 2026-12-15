/** 图片只通过已上传文件的相对引用传输；不接受客户端 base64 或绝对路径。 */
export interface ChatImageReference {
  path: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  name?: string;
}

export interface ChatImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface ChatModelCapability {
  provider: string;
  model: string;
  supportsVision: boolean;
}

export const CHAT_IMAGE_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  maxCount: 10,
  maxTotalBytes: 20 * 1024 * 1024,
} as const;

export class ChatImageError extends Error {
  constructor(
    public readonly code: 'VISION_NOT_SUPPORTED' | 'INVALID_IMAGE' | 'IMAGE_PATH_FORBIDDEN' | 'IMAGE_LIMIT_EXCEEDED',
    message: string,
  ) {
    super(message);
    this.name = 'ChatImageError';
  }
}

export function parseChatImages(value: unknown): ChatImageReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ChatImageError('INVALID_IMAGE', '图片引用格式无效');
  if (value.length > CHAT_IMAGE_LIMITS.maxCount) throw new ChatImageError('IMAGE_LIMIT_EXCEEDED', '每次最多发送 10 张图片');
  return value.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new ChatImageError('INVALID_IMAGE', '图片引用格式无效');
    const ref = item as Record<string, unknown>;
    if (typeof ref['path'] !== 'string' || !ref['path'] || typeof ref['mimeType'] !== 'string'
      || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref['mimeType'])
      || 'data' in ref) throw new ChatImageError('INVALID_IMAGE', '不支持的图片类型或引用');
    return { path: ref['path'], mimeType: ref['mimeType'] as ChatImageReference['mimeType'],
      ...(typeof ref['name'] === 'string' ? { name: ref['name'] } : {}) };
  });
}

export function hasChatMessage(content: unknown, images?: unknown): boolean {
  const refs = parseChatImages(images);
  return typeof content === 'string' && (content.trim().length > 0 || refs.length > 0);
}
