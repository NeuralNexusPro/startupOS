import { useCallback, useEffect, useReducer, useRef } from 'react';

import { maxBoardFiles, uploadBoardFile, type BoardAttachment } from '@/services/agent-collaboration/board-attachments';

import type { UploadedFileDisplay } from '@/components/ui/chat-input-bar';

import type { LaunchTarget } from '@/services/agent-collaboration/board';

type PendingFile = { source: File; error?: string; controller?: AbortController };
type Entry = BoardAttachment | PendingFile;
type Draft = { files: Entry[]; overflow?: boolean; running?: boolean };

interface BoardAttachments {
  uploading: boolean;
  error?: string;
  uploadedFiles: UploadedFileDisplay[];
  receipts: BoardAttachment[];
  add(files: File[]): void;
  remove(index: number): void;
  dismissOverflow?: () => void;
  retry?: () => void;
  restore(owner: string, files: readonly BoardAttachment[]): void;
  clear(): void;
}

// A queue stays with its release across collapse and target changes. Replace entries in
// place so retries preserve selection order and removing a same-name file is unambiguous.
export function useBoardAttachments(key: string, target?: LaunchTarget): BoardAttachments {
  const drafts = useRef(new Map<string, Draft>());
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => {
    const owners = drafts.current;
    return (): void => {
      for (const draft of owners.values()) {
        for (const item of draft.files) {
          if ('source' in item) { item.controller?.abort(); }
        }
        draft.files = [];
      }
      owners.clear();
    };
  }, []);

  const restore = useCallback((owner: string, files: readonly BoardAttachment[]): void => {
    drafts.current.set(owner, { files: [...files] });
    refresh();
  }, []);

  async function upload(draft: Draft, owner: LaunchTarget): Promise<void> {
    if (draft.running) { return; }
    draft.running = true;
    let item: PendingFile | undefined;
    while ((item = draft.files.find((entry): entry is PendingFile => 'source' in entry && !entry.error))) {
      const controller = new AbortController();
      item.controller = controller;
      const timer = window.setTimeout(() => controller.abort(), 60000);
      try {
        const receipt = await uploadBoardFile({ definitionId: owner.id, version: owner.version }, item.source, controller.signal);
        const index = draft.files.indexOf(item);
        if (index >= 0) { draft.files[index] = receipt; }
      } catch (reason) {
        item.error = reason instanceof Error && reason.message && !controller.signal.aborted ? reason.message : '上传超时';
      } finally {
        window.clearTimeout(timer);
        delete item.controller;
      }
      if (drafts.current.get(key) === draft) { refresh(); }
    }
    draft.running = false;
  }

  const draft: Draft = drafts.current.get(key) ?? { files: [] };
  const failed = draft.files.find((item): item is PendingFile => 'source' in item && !!item.error);
  const uploading = draft.files.some(item => 'source' in item && !item.error);
  const failure = failed && `「${failed.source.name}」${failed.error}，请重试或移除。`;
  return {
    uploading, restore,
    error: draft.overflow ? `最多选择 ${maxBoardFiles} 份文件，本次选择未添加。` : failure,
    uploadedFiles: draft.files.map(item => {
      if (!('source' in item)) { return item; }
      const pending = item.controller ? '上传中' : '待上传';
      return { name: item.source.name, size: item.source.size, statusLabel: item.error ? '上传失败' : pending };
    }),
    receipts: draft.files.filter((item): item is BoardAttachment => !('source' in item)),
    add(files: File[]): void {
      if (!target || !files.length) { return; }
      drafts.current.set(key, draft);
      draft.overflow = draft.files.length + files.length > maxBoardFiles;
      if (!draft.overflow) {
        draft.files.push(...files.map(source => ({ source })));
        void upload(draft, target);
      }
      refresh();
    },
    remove(index: number): void {
      const [removed] = draft.files.splice(index, 1);
      if (removed && 'source' in removed) { removed.controller?.abort(); }
      refresh();
    },
    dismissOverflow: draft.overflow ? (): void => { draft.overflow = false; refresh(); } : undefined,
    retry: failed && target ? (): void => {
      for (const item of draft.files) { if ('source' in item) { delete item.error; } }
      void upload(draft, target);
      refresh();
    } : undefined,
    clear(): void { drafts.current.delete(key); refresh(); },
  };
}
