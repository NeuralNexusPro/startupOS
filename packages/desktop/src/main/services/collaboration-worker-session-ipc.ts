import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { readAgentCollaborationRunBinding } from '@originos/core/lib/features/agent-collaboration';
import type { StandaloneWorkerSessionResult } from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS } from '../ipc-protocol';

/** The board can select an attempt, never an owner, a session or a runtime operation. */
export function registerStandaloneWorkerSessionIpc(isTaskBoardSender: (event: IpcMainInvokeEvent) => boolean): void {
  ipcMain.handle(IPC_CHANNELS.COLLAB_WORKER_SESSION_READ, async (event, ...args: unknown[]): Promise<StandaloneWorkerSessionResult> => {
    const unavailable = { status: 'unavailable' } as const;
    try {
      const frame = event.senderFrame;
      const trusted = () => frame && event.senderFrame === frame && isTaskBoardSender(event);
      if (!trusted() || args.length !== 1) return unavailable;

      const { isStandaloneWorkerSessionQuery, readStandaloneWorkerSession } =
        await import('@originos/core/modules/collaboration-runtime/facade');
      const [query] = args;
      if (!isStandaloneWorkerSessionQuery(query)) return unavailable;

      // The local single-user grant comes from the verified binding in the host's data root.
      const binding = await readAgentCollaborationRunBinding(query.definitionId, query.runId);
      if (!binding || !trusted()) return unavailable;
      const result = await readStandaloneWorkerSession({
        userId: 'default', definitionId: binding.scope.definitionId, runId: binding.runId,
      }, query);
      return trusted() ? result : unavailable;
    } catch {
      // Navigation, missing data and ownership failures must not disclose paths or existence.
      return unavailable;
    }
  });
}
