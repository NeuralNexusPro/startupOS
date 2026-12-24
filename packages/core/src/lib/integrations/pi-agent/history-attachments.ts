import {
  CHAT_FILE_LIMITS, composeChatAttachments, parseChatFiles, type ChatImageReference,
} from '../../../types/chat-image';

export interface HistoryAttachment {
  name: string;
  path: string;
  size?: number;
  mimeType?: string;
}

export interface HistoryDisplay {
  text: string;
  files: readonly HistoryAttachment[];
}

// Legacy messages have no upload manifest. Only recognize exact composer receipts
// for user documents, drawings, models and media, never arbitrary workspace files.
const legacyExtensions = new Set([
  'pdf', 'txt', 'md', 'markdown', 'csv', 'tsv', 'rtf',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers', 'key',
  'dwg', 'dxf', 'dwf', 'step', 'stp', 'igs', 'iges', 'stl', '3mf', 'obj', 'glb', 'gltf',
  'skp', 'sldprt', 'sldasm', 'slddrw', 'mp3', 'wav', 'm4a', 'mp4', 'mov', 'webm',
  'zip', '7z', 'rar', 'tar', 'gz',
]);
const internalName = /^(?:agents?|role|tools?|taste|memory|knowledge|patterns?|skills?|claude|system|prompt|project|config|user-config|business-model|ontology|sessions?|credentials|secrets?|package(?:-lock)?|tsconfig|settings)\.(?:md|markdown|jsonl?|ya?ml|txt|log)$/i;

function safeName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && !/^[.\s]|[.\s]$|[\\/:*?"<>|\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(value)
    && !internalName.test(value.normalize('NFKC'));
}

function extension(name: string): string {
  return name.slice(name.lastIndexOf('.') + 1).toLowerCase();
}

function legacyDocuments(content: string, imageCount: number): HistoryDisplay | undefined {
  const prefix = '[附件: ';
  if (!content.startsWith(prefix)) return;
  const end = content.indexOf('\n');
  if (end < 0 || content[end - 1] !== ']') return;

  const remaining = CHAT_FILE_LIMITS.maxCount - imageCount;
  const pairs = content.slice(prefix.length, end - 1).split(/(?<=\))、/, remaining + 1);
  if (pairs.length > remaining) return;
  const files: HistoryAttachment[] = [];
  for (const pair of pairs) {
    // "name (name)" is symmetric, even when a collision suffix is "(1)".
    const name = pair.slice(0, (pair.length - 3) / 2);
    if (pair !== `${name} (${name})` || !safeName(name)
      || !name.includes('.') || !legacyExtensions.has(extension(name))) return;
    files.push({ name, path: name });
  }
  return { text: content.slice(end + 1), files };
}

function fromManifest(
  content: string, manifest: unknown, images: ChatImageReference[],
): HistoryDisplay | undefined {
  const files = parseChatFiles(manifest, content, images);
  if (!files?.length || files.some(file => !safeName(file.name))) return;

  const composed = composeChatAttachments('', files);
  const imageTypes = new Map(composed.images.map(image => [image.path, image.mimeType]));
  return {
    text: content.slice(composed.content.length),
    files: files.map(file => {
      const mimeType = imageTypes.get(file.path);
      return !file.mimeType && mimeType ? { ...file, mimeType } : file;
    }),
  };
}

export function restoreHistoryDisplay(
  content: string, metadata: Record<string, unknown> | undefined, images: ChatImageReference[],
  allowLegacyDocuments: boolean,
): HistoryDisplay | undefined {
  // An explicit empty or damaged manifest must never enable the legacy parser.
  if (metadata && 'chatFiles' in metadata) return fromManifest(content, metadata['chatFiles'], images);

  const files: HistoryAttachment[] = [];
  for (const { name, path, mimeType } of images) {
    if (safeName(path) && safeName(name ?? path)) files.push({ name: name ?? path, path, mimeType });
  }
  const documents = allowLegacyDocuments ? legacyDocuments(content, files.length) : undefined;
  if (!files.length) return documents;
  return { text: documents?.text ?? content, files: [...files, ...(documents?.files ?? [])] };
}
