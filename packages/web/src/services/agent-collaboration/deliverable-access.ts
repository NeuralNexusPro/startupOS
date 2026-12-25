import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readAgentCollaborationRunBinding } from '@originos/core/lib/features/agent-collaboration';
import { getDataRoot } from '@originos/core/lib/paths';
import {
  readStandaloneDeliverableFile, readStandaloneDeliverables, type StandaloneDeliverableAccess,
  type StandaloneDeliverableFileQuery, type StandaloneDeliverableFileResult,
  type StandaloneDeliverablesQuery, type StandaloneDeliverablesResult, type StandaloneItemGrant,
} from '@originos/core/modules/collaboration-runtime/facade';

import { boardDeliverableHost } from './board-host';

type Command = { action: 'list'; query: StandaloneDeliverablesQuery }
  | { action: 'file'; query: StandaloneDeliverableFileQuery };
const unavailable = { status: 'unavailable' } as const;

function expired(result: StandaloneDeliverablesResult | StandaloneDeliverableFileResult): boolean {
  const now = Date.now();
  if ('file' in result) { return result.file.expiresAt <= now; }
  return 'files' in result && result.files.some(file => file.expiresAt <= now);
}

export async function readWebDeliverables(
  userId: string, command: Command, signal: AbortSignal,
): Promise<StandaloneDeliverablesResult | StandaloneDeliverableFileResult> {
  try {
    if (userId !== 'default' || signal.aborted) { return unavailable; }
    const root = path.resolve(getDataRoot());
    const { definitionId, runId, workItemId, itemId } = command.query;
    const host = await boardDeliverableHost(root, userId, command.query, signal);
    if (!host) { return unavailable; }
    const { binding, current: active, standaloneItemAccess: files } = host;

    // The verified binding belongs to this local user. A host may restrict that access further.
    // Only the host can supply a review identity, independently of the expected name in the ledger.
    const target = Object.freeze({
      userId, definitionId: binding.scope.definitionId, runId: binding.runId, definitionVersion: binding.definitionVersion,
      workItemId, itemId, purpose: command.action === 'list' ? 'metadata' as const : command.query.purpose,
    });
    const grant = host.authorizeDeliverable?.(target);
    if (host.authorizeDeliverable && grant?.canRead !== true) { return unavailable; }
    const approverName = grant?.approverName;
    const authorized = (): boolean => {
      if (!active()) { return false; }
      if (!host.authorizeDeliverable) { return true; }
      const current = host.authorizeDeliverable(target);
      return current?.canRead === true && current.approverName === approverName && active();
    };
    // Pin the first row grant selected by Core through the final asynchronous binding check.
    let rowGrant: StandaloneItemGrant | undefined;
    const access: StandaloneDeliverableAccess = {
      userId, definitionId: target.definitionId, runId: target.runId, signal, approverName,
      standaloneItemAccess: files && {
        ...files,
        async authorize(scope, purpose, abort): Promise<StandaloneItemGrant | null> {
          if (purpose !== 'read' || !active() || scope.userId !== userId || scope.definitionId !== definitionId
            || scope.runId !== runId || scope.workItemId !== workItemId || scope.itemId !== itemId) { return null; }
          const current = await files.authorize(scope, purpose, abort);
          if (current) { rowGrant ??= structuredClone(current); }
          return current;
        },
      },
      authorize: async scope => scope.definitionVersion === target.definitionVersion && scope.userId === userId
        && scope.definitionId === definitionId && scope.runId === runId && scope.workItemId === workItemId
        && scope.itemId === itemId && scope.purpose === target.purpose && authorized(),
    };
    const recheck = async (): Promise<boolean> => {
      if (!authorized()) { return false; }
      const current = await readAgentCollaborationRunBinding(definitionId, runId, root, 'current');
      if (!isDeepStrictEqual(current, binding) || !active()) { return false; }
      if (!itemId) { return true; }
      return !!rowGrant && isDeepStrictEqual(rowGrant, await files?.authorize(rowGrant.scope, 'read', signal));
    };
    const result = command.action === 'list'
      ? await readStandaloneDeliverables(access, command.query, root)
      : await readStandaloneDeliverableFile(access, command.query, root);
    if (result.status === 'unavailable' || !await recheck() || !authorized() || expired(result)) { return unavailable; }
    return result;
  } catch {
    // Do not expose whether a binding, host permission or file was missing.
    return unavailable;
  }
}
