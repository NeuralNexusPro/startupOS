import { randomUUID } from 'node:crypto';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { assistantWindowService } from '@originos/core/lib/features/agent/server';
import type { IpcResponse } from '@originos/core/lib/integrations/electron';
import { IPC_CHANNELS } from '../ipc-protocol';

export function legacySessionDenied(): IpcResponse<never> {
  return {
    success: false,
    error: { code: 'OWNERSHIP_MISMATCH', message: '无法访问该会话' },
    timestamp: new Date().toISOString(),
  };
}

/** Reserve before the first read, even when the legacy caller did not supply an ID. */
export function handleLegacySession<T extends { sessionId?: string }>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, request: T, stream: (work: Promise<void>) => void) => Promise<IpcResponse<unknown>>,
): void {
  ipcMain.handle(channel, async (event, request: T) => {
    if (!request || typeof request !== 'object') return legacySessionDenied();
    if (!request.sessionId && (channel === IPC_CHANNELS.AGENT_SESSION_CREATE || channel === IPC_CHANNELS.LAUNCH)) {
      request = { ...request, sessionId: randomUUID() };
    }
    // Project-only destruction resolves and reserves its actual target inside the handler.
    const release = request.sessionId === undefined && channel === IPC_CHANNELS.AGENT_SESSION_DESTROY
      ? undefined : assistantWindowService.acquireLegacy(request.sessionId ?? '');
    if (release === null) return legacySessionDenied();
    let streaming = false;
    try {
      return await handler(event, request, work => {
        // The IPC acknowledgement precedes the last event and the final disk write.
        streaming = true;
        void work.finally(release).catch(() => console.warn('[IPC] Session stream failed'));
      });
    } finally {
      if (!streaming) release?.();
    }
  });
}
