import type { ChatFileReference, ChatImageReference } from '../../../../types/chat-image';
import type { ClientMessageDisplay } from './types';

/** Send upload receipts only. File objects and the display caption stay in the renderer. */
export function chatFileReceipts(
  content: string, images?: ChatImageReference[], display?: ClientMessageDisplay,
): ChatFileReference[] | undefined {
  if (display?.files.length) {
    return display.files.map(({ name, path, size, mimeType }) => ({
      name, path, size, ...(mimeType ? { mimeType } : {}),
    }));
  }
  // Distinguish a literal prefix from a legacy message with no manifest.
  return !images?.length && content.startsWith('[附件:') ? [] : undefined;
}
