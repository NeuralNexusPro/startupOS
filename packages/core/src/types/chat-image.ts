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

const IMAGE_MIME_BY_EXTENSION = new Map<string, ChatImageReference['mimeType']>([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
]);
const IMAGE_MIME_TYPES = new Set<string>(IMAGE_MIME_BY_EXTENSION.values());

export class ChatImageError extends Error {
  constructor(
    public readonly code: 'VISION_NOT_SUPPORTED' | 'INVALID_IMAGE' | 'IMAGE_PATH_FORBIDDEN' | 'IMAGE_LIMIT_EXCEEDED' | 'INVALID_CHAT_FILES',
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
      || !IMAGE_MIME_TYPES.has(ref['mimeType'])
      || 'data' in ref) throw new ChatImageError('INVALID_IMAGE', '不支持的图片类型或引用');
    return { path: ref['path'], mimeType: ref['mimeType'] as ChatImageReference['mimeType'],
      ...(typeof ref['name'] === 'string' ? { name: ref['name'] } : {}) };
  });
}

export function hasChatMessage(content: unknown, images?: unknown): boolean {
  const refs = parseChatImages(images);
  return typeof content === 'string' && (content.trim().length > 0 || refs.length > 0);
}

/** 有序上传回执，只有这四个字段能进入会话历史。 */
export interface ChatFileReference {
  name: string;
  path: string;
  size: number;
  mimeType?: string;
}

export const CHAT_FILE_LIMITS = { maxCount: 100, maxBytes: 500 * 1024 * 1024 } as const;

export function composeChatAttachments(content: string, files: readonly ChatFileReference[]) {
  const images: ChatImageReference[] = [];
  const documents: ChatFileReference[] = [];
  let bytes = 0;
  for (const file of files) {
    const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
    const mimeType = file.mimeType || IMAGE_MIME_BY_EXTENSION.get(extension);
    if (mimeType?.toLowerCase().startsWith('image/') || /^(avif|bmp|svg|heic|heif|tiff?)$/.test(extension)) {
      if (!mimeType || !IMAGE_MIME_TYPES.has(mimeType)) {
        throw new ChatImageError('INVALID_IMAGE', '不支持的图片类型');
      }
      if (file.size === 0) throw new ChatImageError('INVALID_IMAGE', '图片文件无效');
      bytes += file.size;
      if (file.size > CHAT_IMAGE_LIMITS.maxBytes) throw new ChatImageError('IMAGE_LIMIT_EXCEEDED', '单张图片不能超过 10 MiB');
      images.push({ path: file.path, name: file.name, mimeType: mimeType as ChatImageReference['mimeType'] });
    } else documents.push(file);
  }
  if (images.length > CHAT_IMAGE_LIMITS.maxCount || bytes > CHAT_IMAGE_LIMITS.maxTotalBytes) {
    throw new ChatImageError('IMAGE_LIMIT_EXCEEDED', '每次最多发送 10 张图片，总大小不能超过 20 MiB');
  }
  return {
    content: documents.length ? `[附件: ${documents.map(file => `${file.name} (${file.path})`).join('、')}]\n${content}` : content,
    images,
  };
}

const FILE_MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const RESERVED_FILE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function parseChatFile(value: unknown): ChatFileReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['name', 'path', 'size', 'mimeType'].includes(key))) {
    throw new ChatImageError('INVALID_CHAT_FILES', '附件引用格式无效');
  }
  const { name, path, size, mimeType } = value as Partial<ChatFileReference>;
  if (typeof name !== 'string' || !name.trim() || name.length > 255 || path !== name
    || /[\p{Cc}/\\:]|[. ]$/u.test(name) || RESERVED_FILE_NAME.test(name)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > CHAT_FILE_LIMITS.maxBytes
    || (mimeType !== undefined && (typeof mimeType !== 'string' || !FILE_MIME.test(mimeType)))) {
    throw new ChatImageError('INVALID_CHAT_FILES', '附件名称、路径、大小或类型无效');
  }
  return { name, path, size, ...(mimeType ? { mimeType } : {}) };
}

/** 缺省沿用旧协议。空数组明确标记手写的附件前缀，恢复时不得从正文推断文件。 */
export function parseChatFiles(
  value: unknown,
  content: string,
  images: readonly ChatImageReference[] = [],
  role: string = 'user',
): ChatFileReference[] | undefined {
  if (value === undefined) return undefined;
  if (role !== 'user' || typeof content !== 'string' || !Array.isArray(images)
    || !Array.isArray(value) || value.length > CHAT_FILE_LIMITS.maxCount
    || (!value.length && !content.startsWith('[附件:'))) {
    throw new ChatImageError('INVALID_CHAT_FILES', '附件列表无效');
  }
  const files = Array.from(value, parseChatFile);
  // 按同一规则重建前缀，避免拆分包含括号、顿号等合法字符的文件名。
  const expected = composeChatAttachments('', files);
  if (!content.startsWith(expected.content) || expected.images.length !== images.length
    || expected.images.some((image, index) => {
      const actual = images[index];
      return !actual || actual.path !== image.path || actual.mimeType !== image.mimeType
        || (actual.name !== undefined && actual.name !== image.name);
    })) {
    throw new ChatImageError('INVALID_CHAT_FILES', '附件与消息内容或图片引用不匹配');
  }
  return files;
}
