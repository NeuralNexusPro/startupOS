import { isDeepStrictEqual } from 'node:util';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';

import { readAgentCollaborationRunBinding } from '@originos/core/lib/features/agent-collaboration';
import { getDataRoot } from '@originos/core/lib/paths';
import type {
  StandaloneDeliverableAccess, StandaloneDeliverableFileQuery, StandaloneDeliverablesQuery, StandaloneDeliverableScope,
  StandaloneItemAccess, StandaloneItemGrant,
} from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS, type StandaloneDeliverablesCommand, type StandaloneDeliverablesReply } from '../ipc-protocol';
import type { StandaloneBatchIpc } from './collaboration-standalone-batch-ipc';

const channel = IPC_CHANNELS.COLLAB_DELIVERABLES_READ;
const unavailable = { status: 'unavailable' } as const;

/** Return the authorized viewer for this purpose. The local binding alone grants no review identity. */
export type DesktopDeliverablesViewer = (
  target: Omit<StandaloneDeliverableScope, 'userId' | 'state' | 'revision' | 'approverName'>,
) => Pick<StandaloneDeliverableAccess, 'userId' | 'approverName'> | undefined;
const localViewer = { userId: 'default' } as const;

export function registerStandaloneDeliverablesIpc(
  isTaskBoardSender: (event: IpcMainInvokeEvent) => boolean,
  batches: Pick<StandaloneBatchIpc, 'captureDeliverableAccess'>,
  currentViewer: DesktopDeliverablesViewer = () => localViewer,
): () => void {
  const shutdown = new AbortController();
  ipcMain.handle(channel, async (event, ...args: unknown[]): Promise<StandaloneDeliverablesReply> => {
    try {
      const frame = event.senderFrame;
      if (!frame || args.length !== 1 || !isTaskBoardSender(event)) return unavailable;
      const root = getDataRoot();
      const trustedFrame = () => !shutdown.signal.aborted && root === getDataRoot()
        && frame === event.senderFrame && isTaskBoardSender(event);
      const registered = batches.captureDeliverableAccess();
      const {
        isStandaloneDeliverablesQuery, isStandaloneDeliverableFileQuery, readStandaloneDeliverables, readStandaloneDeliverableFile,
      } = await import('@originos/core/modules/collaboration-runtime/facade');
      const command: StandaloneDeliverablesCommand = z.discriminatedUnion('action', [
        z.object({ action: z.literal('list'), query: z.custom<StandaloneDeliverablesQuery>(isStandaloneDeliverablesQuery) }).strict(),
        z.object({ action: z.literal('file'), query: z.custom<StandaloneDeliverableFileQuery>(isStandaloneDeliverableFileQuery) }).strict(),
      ]).parse(args[0]);
      if (!trustedFrame()) return unavailable;

      const { definitionId, runId, workItemId, itemId } = command.query;
      const binding = await readAgentCollaborationRunBinding(definitionId, runId, root);
      if (!binding || !trustedFrame()) return unavailable;
      const target = Object.freeze({
        definitionId, runId, workItemId, itemId, definitionVersion: binding.definitionVersion,
        purpose: command.action === 'list' ? 'metadata' as const : command.query.purpose,
      });
      const viewer = currentViewer(target);
      if (viewer?.userId !== localViewer.userId) return unavailable;
      const { userId, approverName } = viewer;
      const trusted = () => {
        if (!trustedFrame()) return false;
        const live = currentViewer(target);
        return live?.userId === userId && live.approverName === approverName;
      };
      const batch = binding.plan.levels.some(level => level.some(step => step.execution?.mode === 'forEach'));
      const host = batch ? registered : undefined;
      if (batch && (!binding.boardRequest || !host)) return unavailable;
      if (itemId && !host) return unavailable;
      const signal = host ? AbortSignal.any([shutdown.signal, host.signal]) : shutdown.signal;
      const allowed = () => !signal.aborted && trusted() && (!host || host.authorized(target));
      if (host && !isDeepStrictEqual(binding, await host.inspectBinding(target))) return unavailable;
      if (!allowed()) return unavailable;

      // Only Core can select a row's private source. Pin its original grant until the IPC reply.
      let grant: StandaloneItemGrant | undefined;
      const files = host?.standaloneItemAccess;
      const standaloneItemAccess: StandaloneItemAccess | undefined = files && itemId ? {
        userId: files.userId, toolName: files.toolName,
        async authorize(scope, purpose, abort) {
          if (!trusted() || purpose !== 'read' || scope.definitionId !== definitionId || scope.runId !== runId
            || scope.workItemId !== workItemId || scope.itemId !== itemId || scope.userId !== userId) return null;
          const current = await files.authorize(scope, purpose, abort);
          if (!current || !trusted()) return null;
          grant ??= structuredClone(current);
          return current;
        },
      } : undefined;
      const access: StandaloneDeliverableAccess = {
        userId, approverName, definitionId, runId, standaloneItemAccess, signal,
        async authorize(scope) {
          return allowed() && scope.userId === userId && scope.definitionVersion === binding.definitionVersion
            && scope.purpose === target.purpose
            && scope.definitionId === definitionId && scope.runId === runId
            && scope.workItemId === workItemId && scope.itemId === itemId
            && (scope.state !== 'pending_hitl' || scope.approverName === approverName);
        },
      };
      const result = command.action === 'list'
        ? await readStandaloneDeliverables(access, command.query, root)
        : await readStandaloneDeliverableFile(access, command.query, root);
      if (result.status === 'unavailable' || !allowed()) return unavailable;
      const current = await readAgentCollaborationRunBinding(definitionId, runId, root);
      if (!isDeepStrictEqual(current, binding) || !allowed()) return unavailable;
      if (itemId && (!grant || !isDeepStrictEqual(grant, await files?.authorize(grant.scope, 'read', signal)))) {
        return unavailable;
      }
      const now = Date.now();
      if ('file' in result && result.file.expiresAt <= now) return unavailable;
      if ('files' in result && result.files.some(file => file.expiresAt <= now)) return unavailable;
      return allowed() ? result : unavailable;
    } catch {
      return unavailable;
    }
  });
  return () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    ipcMain.removeHandler(channel);
  };
}
