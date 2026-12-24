'use client';

import { useEffect, useRef, useState, type ReactElement, type Ref } from 'react';

import { ArrowUpRight, Download, FileArchive, FileImage, FileSpreadsheet, FileText } from 'lucide-react';

interface AttachmentFile {
  name: string;
  path: string;
  size?: number;
  mimeType?: string;
}

interface SentFile extends AttachmentFile {
  size: number;
  source: File;
}

interface SentAttachmentsProps {
  files: readonly SentFile[];
  onOpenFile?: (file: SentFile) => Promise<void>;
}

interface HistoryAttachmentsProps {
  files: readonly AttachmentFile[];
  scopeKey: string;
  statFile: (index: number) => Promise<{ size: number }>;
  getUrl?: (index: number) => string;
  readImage?: (index: number) => Promise<Blob>;
  onOpenFile?: (index: number) => Promise<void>;
}

const binaryType = 'application/octet-stream';
const rasterType = /^image\/(png|jpeg|gif|webp)$/;
const previewTypes = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['pdf', 'application/pdf'],
  ['txt', 'text/plain'],
  ['md', 'text/plain'],
  ['markdown', 'text/plain'],
  ['log', 'text/plain'],
  ['csv', 'text/plain'],
]);

function extension(name: string): string {
  return name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? '';
}

function namedType(name: string, source: File): string | undefined {
  // Clipboard files can have a MIME but no extension.
  if (!name.includes('.') && rasterType.test(source.type)) {
    return source.type;
  }
  return previewTypes.get(extension(name));
}

function attachmentType(file: SentFile, brokenImage?: File): string {
  if (file.source === brokenImage) {
    return binaryType;
  }
  const type = namedType(file.name, file.source);
  if (!type || type !== namedType(file.source.name, file.source)) {
    return binaryType;
  }
  for (const declared of [file.mimeType, file.source.type]) {
    if (!declared) {
      continue;
    }
    const mime = declared.split(';')[0]?.trim().toLowerCase();
    if (type === 'text/plain' && (mime === 'text/markdown' || mime === 'text/csv')) {
      continue;
    }
    if (mime !== type) {
      return binaryType;
    }
  }
  return type;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileIcon(ext: string): typeof FileText {
  if (/^(xlsx?|csv|ods)$/.test(ext)) {
    return FileSpreadsheet;
  }
  if (/^(zip|7z|tar|gz|rar)$/.test(ext)) {
    return FileArchive;
  }
  return previewTypes.get(ext)?.startsWith('image/') ? FileImage : FileText;
}

const FileCard = ({ file, download }: { file: AttachmentFile; download?: boolean }): ReactElement => {
  const ext = extension(file.name);
  const Icon = fileIcon(ext);
  const Action = download ? Download : ArrowUpRight;
  return (
    <span className="flex w-64 max-w-full items-center gap-3 rounded-xl border border-border/70 bg-card px-3 py-2.5 text-left text-card-foreground shadow-sm transition-colors group-hover:border-blue-500/60">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-600">
        <Icon aria-hidden="true" className="h-5 w-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{file.name}</span>
        <span className="flex gap-1 text-xs text-muted-foreground">
          <span className="truncate">{ext.toUpperCase() || '文件'}</span>
          {file.size !== undefined && <span className="shrink-0 tabular-nums">· {formatSize(file.size)}</span>}
        </span>
      </span>
      {download !== undefined && (
        <Action
          aria-hidden="true"
          className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-blue-600"
        />
      )}
    </span>
  );
};

// A streaming update can rebuild every receipt while retaining the same File.
function useObjectUrl(source: Blob | undefined, type?: string): string | undefined {
  const [blob, setBlob] = useState<{ source: Blob; type: string; url: string }>();
  useEffect(() => {
    if (!source || !type) {
      setBlob(undefined);
      return;
    }
    // Pin the MIME even for downloads. Never navigate to the supplied path or an active File type.
    let url: string;
    try {
      const blobType = type === 'text/plain' ? 'text/plain;charset=utf-8' : type;
      url = URL.createObjectURL(source.slice(0, source.size, blobType));
    } catch {
      setBlob({ source, type, url: '' });
      return;
    }
    setBlob({ source, type, url });
    return (): void => URL.revokeObjectURL(url);
  }, [source, type]);

  return blob && blob.source === source && blob.type === type ? blob.url : undefined;
}

interface AttachmentItemProps {
  file: AttachmentFile;
  multiple: boolean;
  url?: string;
  download: boolean;
  onImageError?: () => void;
  onOpen?: () => Promise<void>;
  onOpenFailed: (failed: boolean) => void;
  error?: string;
  itemRef?: Ref<HTMLLIElement>;
}

const AttachmentItem = ({
  file, multiple, url, download, onImageError, onOpen, onOpenFailed, error, itemRef,
}: AttachmentItemProps): ReactElement => {
  const { name } = file;
  const action = {
    title: name,
    'aria-label': `${download ? '下载' : '打开'} ${name}`,
    className:
      'group block max-w-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2',
  };
  const content =
    onImageError && url ? (
      <span className={multiple ? 'block max-w-48' : 'block max-w-xs'}>
        {/* Object URLs cannot go through the Next.js image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt={name}
          onError={onImageError}
          className={`block h-auto w-auto max-w-full rounded-xl object-contain shadow-sm ${multiple ? 'max-h-36' : 'max-h-56'}`}
        />
      </span>
    ) : (
      <FileCard file={file} download={onOpen || url ? download : undefined} />
    );

  let control: ReactElement;
  if (onOpen) {
    control = (
      <button
        {...action}
        type="button"
        onClick={async () => {
          onOpenFailed(false);
          try {
            await onOpen();
          } catch {
            onOpenFailed(true);
          }
        }}
      >
        {content}
      </button>
    );
  } else if (url) {
    control = (
      <a
        {...action}
        href={url}
        {...(download ? { download: name } : { target: '_blank' })}
        rel="noopener noreferrer"
      >
        {content}
      </a>
    );
  } else {
    control = <span title={name}>{content}</span>;
  }

  return (
    <li ref={itemRef} className="min-w-0 max-w-full">
      {control}
      {error && (
        <p role="alert" className="mt-1 text-right text-xs text-red-600">
          {error}
        </p>
      )}
    </li>
  );
};

const SentAttachment = ({ file, onOpenFile, multiple }: {
  file: SentFile;
  onOpenFile: SentAttachmentsProps['onOpenFile'];
  multiple: boolean;
}): ReactElement => {
  const { source } = file;
  const [brokenImage, setBrokenImage] = useState<File>();
  const [openFailed, setOpenFailed] = useState<File>();
  const type = attachmentType(file, brokenImage);
  const image = type.startsWith('image/');
  const url = useObjectUrl(source, onOpenFile && !image ? undefined : type);
  const failed = onOpenFile ? openFailed === source : url === '';
  const error = onOpenFile ? '无法打开文件，请重试。' : '无法读取附件，请重新上传。';
  return (
    <AttachmentItem
      file={file}
      multiple={multiple}
      url={url}
      download={!onOpenFile && type === binaryType}
      onImageError={image ? (): void => setBrokenImage(source) : undefined}
      onOpen={onOpenFile && ((): Promise<void> => onOpenFile(file))}
      onOpenFailed={(failed) => setOpenFailed(failed ? source : undefined)}
      error={failed ? error : undefined}
    />
  );
};

const AttachmentList = ({ children }: { children: ReactElement[] }): ReactElement | null => {
  return children.length ? (
    <ul aria-label="已发送附件" className="flex min-w-0 flex-wrap items-end justify-end gap-2">
      {children}
    </ul>
  ) : null;
};

export const SentAttachments = ({ files, onOpenFile }: SentAttachmentsProps): ReactElement => {
  return (
    <AttachmentList>
      {files.map((file) => (
        <SentAttachment key={file.path} file={file} onOpenFile={onOpenFile} multiple={files.length > 1} />
      ))}
    </AttachmentList>
  );
};

interface HistoryResource {
  size?: number;
  url?: string;
  image?: Blob;
}

function historyUrl(value: string): string {
  const url = new URL(value, window.location.href);
  if (
    !/^https?:$/.test(url.protocol) || url.origin !== window.location.origin ||
    !url.pathname.startsWith('/api/') || url.username || url.password
  ) {
    throw new Error('文件不可用');
  }
  return url.pathname + url.search;
}

const HistoryAttachment = ({ file, index, history }: {
  file: AttachmentFile;
  index: number;
  history: HistoryAttachmentsProps;
}): ReactElement => {
  const item = useRef<HTMLLIElement>(null);
  const image = rasterType.test(file.mimeType ?? '');
  const [resource, setResource] = useState<HistoryResource | null>();
  // The list keys fix the session, message, index and path for this mount.
  // Streaming renders may replace callbacks without changing the resource.
  const loaders = useRef(history);
  useEffect(() => {
    loaders.current = history;
  }, [history]);
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      const { statFile, getUrl, readImage, onOpenFile } = loaders.current;
      try {
        if (image) {
          // Chrome can reuse a decoded <img> across mounts even with no-store.
          // Read once per visible mount and share its Blob URL with the Web link.
          const blob = await readImage?.(index);
          if (!cancelled) {
            setResource(blob ? { image: blob } : null);
          }
          return;
        }
        const { size } = await statFile(index);
        if (cancelled) {
          return;
        }
        if (getUrl) {
          setResource({ size, url: historyUrl(getUrl(index)) });
        } else {
          setResource(onOpenFile ? { size } : null);
        }
      } catch {
        if (!cancelled) {
          setResource(null);
        }
      }
    };

    let observer: IntersectionObserver | undefined;
    if (image && item.current && typeof IntersectionObserver !== 'undefined') {
      // Defer the desktop Blob read as well as the browser's image request.
      observer = new IntersectionObserver(([entry]) => {
        if (!cancelled && observer && entry?.isIntersecting) {
          observer.disconnect();
          observer = undefined;
          void load();
        }
      });
      observer.observe(item.current);
    } else {
      void load();
    }
    return (): void => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [image, index]);

  const blobUrl = useObjectUrl(resource?.image, file.mimeType);
  const url = resource?.url ?? blobUrl;
  const failed = resource === null || blobUrl === '';
  const { onOpenFile } = history;
  const ext = extension(file.name);
  const type = previewTypes.get(ext);
  const preview = image || type === 'application/pdf' || type === 'text/plain' || ext === 'tsv';
  const unavailable = (): void => setResource(null);
  return (
    <AttachmentItem
      itemRef={item}
      file={{ ...file, size: resource?.size ?? file.size }}
      multiple={history.files.length > 1}
      url={url}
      download={!onOpenFile && !preview}
      onImageError={image ? unavailable : undefined}
      onOpen={onOpenFile && resource && (!image || url) ? (): Promise<void> => onOpenFile(index) : undefined}
      onOpenFailed={(failed) => {
        if (failed) {
          unavailable();
        }
      }}
      error={failed ? '文件不可用' : undefined}
    />
  );
};

export const HistoryAttachments = (history: HistoryAttachmentsProps): ReactElement => {
  return (
    <AttachmentList key={history.scopeKey}>
      {history.files.map((file, index) => (
        <HistoryAttachment key={`${index}:${file.path}`} file={file} index={index} history={history} />
      ))}
    </AttachmentList>
  );
};
