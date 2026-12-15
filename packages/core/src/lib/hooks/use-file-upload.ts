import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAT_IMAGE_LIMITS, type ChatImageReference } from '../../types/chat-image';
import { uploadWorkspaceFiles } from '../integrations/electron/services/workspace';

export interface UploadedFile {
  name: string;
  path: string;
  size: number;
  mimeType?: string;
}

export type UploadState = 'idle' | 'uploading' | 'done' | 'error';

export interface UseFileUploadOptions {
  draftKey?: string;
  /** Base path for uploads — can be a static string or a function returning current value */
  basePath: string | (() => string | null);
  /** Called on successful upload with file metadata */
  onUploaded?: (files: UploadedFile[], sourceFiles?: File[]) => void;
  /** Called on upload error */
  onError?: (error: Error, files?: File[]) => void;
  /** Called when upload state changes */
  onStateChange?: (state: UploadState) => void;
  /** Maximum file size in bytes (default: 500MB) */
  maxSize?: number;
  /** Allowed MIME type patterns (e.g. ['image/*', 'application/pdf']) */
  allowedTypes?: string[];
}

const DEFAULT_MAX_SIZE = 500 * 1024 * 1024; // 500MB

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function matchesType(mimeType: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern.endsWith('/*')) {
      return mimeType.startsWith(pattern.slice(0, -2));
    }
    return mimeType === pattern;
  });
}

function validateFiles(
  files: File[],
  maxSize: number,
  allowedTypes: string[] | undefined,
  onError?: (error: Error) => void,
): boolean {
  for (const file of files) {
    if (file.size > maxSize) {
      onError?.(new Error(`文件 "${file.name}" 超过 ${formatFileSize(maxSize)} 大小限制`));
      return false;
    }
    if (allowedTypes && !matchesType(file.type, allowedTypes)) {
      onError?.(new Error(`文件 "${file.name}" 的类型 "${file.type || 'unknown'}" 不被支持`));
      return false;
    }
  }
  return true;
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/** Normalize old absolute upload receipts without accepting paths outside the upload root. */
export function relativeUploadPath(filePath: string, basePath: string): string {
  const path = filePath.replace(/\\/g, '/');
  const base = basePath.replace(/\\/g, '/').replace(/\/$/, '');
  let relative = path;
  if (path.startsWith(base + '/')) relative = path.slice(base.length + 1);
  else if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new Error('上传文件不属于当前工作目录');
  }
  if (!relative || relative.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('上传文件路径无效');
  }
  return relative;
}

export function composeChatAttachments(content: string, files: UploadedFile[]) {
  const images: ChatImageReference[] = [];
  const documents: UploadedFile[] = [];
  let bytes = 0;
  for (const file of files) {
    const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
    const knownTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
    const mimeType = file.mimeType || knownTypes[extension];
    if (mimeType?.startsWith('image/') || /^(avif|bmp|svg|heic|heif|tiff?)$/.test(extension)) {
      if (!mimeType || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mimeType)) {
        throw new Error('不支持的图片类型');
      }
      bytes += file.size;
      if (file.size > CHAT_IMAGE_LIMITS.maxBytes) throw new Error('单张图片不能超过 10 MiB');
      images.push({ path: file.path, name: file.name, mimeType: mimeType as ChatImageReference['mimeType'] });
    } else documents.push(file);
  }
  if (images.length > CHAT_IMAGE_LIMITS.maxCount || bytes > CHAT_IMAGE_LIMITS.maxTotalBytes) {
    throw new Error('每次最多发送 10 张图片，总大小不能超过 20 MiB');
  }
  return {
    content: documents.length ? `[附件: ${documents.map(file => `${file.name} (${file.path})`).join('、')}]\n${content}` : content,
    images,
  };
}

export type FileUploadHandler = (files?: File[]) => Promise<void>;

export function useFileUpload(options: UseFileUploadOptions): FileUploadHandler {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const latest = useRef(options);
  latest.current = options;
  const mounted = useRef(true);
  const pending = useRef(new Map<string, number>());
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; inputRef.current?.remove(); };
  }, []);

  return useCallback(async (providedFiles?: File[]) => {
    const captured = latest.current;
    const base = typeof captured.basePath === 'function' ? captured.basePath() : captured.basePath;
    if (!base) throw new Error('会话工作目录尚未就绪');
    const key = captured.draftKey ?? base;
    const upload = async (files: File[]) => {
      if (!files.length) return;
      const count = (pending.current.get(key) ?? 0) + 1;
      pending.current.set(key, count);
      if (mounted.current) captured.onStateChange?.('uploading');
      let failed = false;
      try {
        let validationError: Error | undefined;
        if (!validateFiles(files, captured.maxSize ?? DEFAULT_MAX_SIZE, captured.allowedTypes, error => { validationError = error; })) {
          throw validationError;
        }
        const result = await uploadWorkspaceFiles({ basePath: base, files: await Promise.all(files.map(async file => ({
          name: file.name, content: await fileToBase64(file), encoding: 'base64' as const, mimeType: file.type,
        }))) });
        if (!result.success) throw new Error(result.error?.message || '上传失败');
        const uploaded = (result.data?.files ?? []).map((file, index) => ({
          ...file, path: relativeUploadPath(file.path, base), mimeType: file.mimeType || files[index]?.type,
        }));
        // The callback belongs to the captured draft, even after navigation.
        if (mounted.current) captured.onUploaded?.(uploaded, files);
      } catch (error) {
        failed = true;
        if (mounted.current) captured.onError?.(error instanceof Error ? error : new Error('上传失败'), files);
        throw error;
      } finally {
        const remaining = (pending.current.get(key) ?? 1) - 1;
        pending.current.set(key, remaining);
        if (mounted.current) captured.onStateChange?.(remaining > 0 ? 'uploading' : failed ? 'error' : 'done');
      }
    };
    if (providedFiles) return upload(providedFiles);
    inputRef.current?.remove();
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.className = 'hidden';
    input.setAttribute('aria-hidden', 'true');
    document.body.appendChild(input);
    inputRef.current = input;
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      input.remove();
      void upload(files).catch(() => { /* error already belongs to the captured draft */ });
    };
    input.click();
  }, []);
}

/** Draft-scoped attachments, including late upload completions and in-flight sends. */
export function useChatAttachments(basePath: UseFileUploadOptions['basePath'], draftKey: string, useUpload: typeof useFileUpload = useFileUpload) {
  const drafts = useRef(new Map<string, { files: UploadedFile[]; failed: File[]; error: string | null; state: UploadState }>());
  const [, refresh] = useState(0);
  const getDraft = (key: string) => {
    let draft = drafts.current.get(key);
    if (!draft) { draft = { files: [], failed: [], error: null, state: 'idle' }; drafts.current.set(key, draft); }
    return draft;
  };
  const draft = getDraft(draftKey);
  const handleUpload = useUpload({ basePath, draftKey,
    onUploaded: (files, sourceFiles) => {
      draft.files.push(...files);
      draft.failed = draft.failed.filter(file => !sourceFiles?.includes(file));
      if (!draft.failed.length) draft.error = null;
      refresh(n => n + 1);
    },
    onError: (error, files) => {
      draft.error = error.message;
      draft.failed = [...new Set([...draft.failed, ...(files ?? [])])];
      refresh(n => n + 1);
    },
    onStateChange: state => { draft.state = state; refresh(n => n + 1); },
  });
  return {
    uploadedFiles: [...draft.files, ...draft.failed.map(file => ({ name: `${file.name}（上传失败，点击附件重试）`, path: '', size: file.size, mimeType: file.type }))],
    uploadError: draft.error, uploading: draft.state === 'uploading',
    handleUpload: (files?: File[]) => handleUpload(files ?? (draft.failed.length ? [...draft.failed] : undefined)),
    onRemoveFile: (index: number) => {
      if (index < 0) draft.error = null;
      else if (index < draft.files.length) draft.files = draft.files.filter((_, i) => i !== index);
      else {
        draft.failed = draft.failed.filter((_, i) => i !== index - draft.files.length);
        if (!draft.failed.length) draft.error = null;
      }
      refresh(n => n + 1);
    },
    submit: async (content: string, send: (content: string, images: ChatImageReference[]) => void | boolean | Promise<void | boolean>) => {
      if (draft.state === 'uploading' || draft.failed.length || draft.error) return false;
      const files = [...draft.files];
      const message = composeChatAttachments(content, files);
      if (!message.content.trim() && !message.images.length) return false;
      const accepted = await send(message.content, message.images);
      if (accepted === false) return false;
      draft.files = draft.files.filter(file => !files.includes(file));
      refresh(n => n + 1);
      return true;
    },
  };
}
