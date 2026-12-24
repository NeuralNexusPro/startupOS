import { useRef } from 'react';

import { ChatInputBar, type ChatInputBarProps } from '@/components/ui/chat-input-bar';

import type { SessionHistoryItem } from './AgentSessionSidebar';

/**
 * ChatInputBar owns its text/IME and Markdown preview. Keep only dirty editors
 * mounted across a switch. Inactive editors have no uploads, actions or chat
 * subscriptions. Attachment drafts already live in useChatAttachments.
 */
export const AssistantComposer = ({
  sessionId,
  history,
  composer,
}: {
  sessionId: string;
  history: SessionHistoryItem[];
  composer: ChatInputBarProps;
}): JSX.Element => {
  const dirty = useRef(new Set<string>());
  const ids = [...dirty.current].filter(
    (id) => id !== sessionId && history.some((row) => row.sessionId === id)
  );
  ids.push(sessionId);
  return (
    <>
      {ids.map((id) => (
        <div
          key={id}
          className={id === sessionId ? 'contents' : 'hidden'}
          hidden={id !== sessionId}
          onChange={(event) => {
            if (!(event.target instanceof HTMLTextAreaElement)) {
              return;
            }
            if (event.target.value) {
              dirty.current.add(id);
            } else {
              dirty.current.delete(id);
            }
          }}
        >
          <ChatInputBar
            {...(id === sessionId ? composer : { disabled: true })}
            draftKey={id}
            onSubmit={async (content) => {
              if (id !== sessionId) {
                return false;
              }
              const accepted = await composer.onSubmit(content);
              if (accepted !== false) {
                dirty.current.delete(id);
              }
              return accepted;
            }}
          />
        </div>
      ))}
    </>
  );
};
