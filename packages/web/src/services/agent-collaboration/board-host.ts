import path from 'node:path';

import { readBoardRequestIndex, type BoardLaunchRequest } from '@originos/core/lib/features/agent-collaboration';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import {
  CollaborationExecutionStore, StandaloneBoardHost, advanceStandaloneBoardRun, findStandaloneBoardRun,
  launchStandaloneBoardRun, type StandaloneBoardHostOptions, type StandaloneRunLedger,
} from '@originos/core/modules/collaboration-runtime/facade';

function contracts(root: string): SolutionExecutionContractPort {
  const store = new SolutionExecutionContractStore(root);
  return { load: input => store.load(input), verifyIntegrity: async contract => store.verifyIntegrity(contract) };
}

// Keep the registration visible across server bundles in this Node process. Neither a
// request nor a read-only store can create a host or supply execution permissions.
const key = Symbol.for('originos.web.standaloneBoard.v1');
const processState = globalThis as typeof globalThis & {
  [key]?: { hosts: Map<string, StandaloneBoardHost>; launching: Map<string, number> };
};
const { hosts, launching } = processState[key] ??= {
  hosts: new Map<string, StandaloneBoardHost>(), launching: new Map<string, number>(),
};
const scopeKey = (root: string, id: string): string => JSON.stringify([root, id]);

/** Called once by a trusted long-lived owner, never by a route. The owner supplies
 * its shared StandaloneItemCapacity and reports changes via capacity.setLimit().
 * No production owner opts into supportsForEach until lease recovery is available.
 */
export function registerWebBoardHost(options: Omit<StandaloneBoardHostOptions, 'root'>): {
  close(): void; drain(): Promise<void>;
} {
  const root = path.resolve(getDataRoot());
  const { standaloneBatchHost, standaloneItemHost } = options.dependencies;
  if (standaloneBatchHost.userId !== 'default' || standaloneItemHost.userId !== standaloneBatchHost.userId) {
    throw new Error('本地协作宿主授权不一致');
  }
  const scope = scopeKey(root, standaloneBatchHost.userId);
  if (hosts.has(scope)) { throw new Error('当前数据根已登记协作宿主'); }
  const host = new StandaloneBoardHost(contracts(root), { ...options, root });
  hosts.set(scope, host);
  return {
    close(): void {
      if (hosts.get(scope) !== host) { return; }
      hosts.delete(scope);
      host.close();
    },
    drain: () => host.drain(),
  };
}

export function boardStore(root = getDataRoot()): CollaborationExecutionStore {
  return new CollaborationExecutionStore(contracts(root), root);
}

function registeredHost(root: string, userId: string | null): StandaloneBoardHost | undefined {
  return userId ? hosts.get(scopeKey(root, userId)) : undefined;
}

// The dispatcher's human decision must verify the original host grant. Approval
// materializes the items but does not register the run or start a Worker.
export function boardReviewStore(userId: string | null): Pick<
  CollaborationExecutionStore, 'inspectStandaloneRun' | 'decideStandaloneDelivery'
> {
  const root = path.resolve(getDataRoot());
  return registeredHost(root, userId)?.store ?? boardStore(root);
}

export async function launchBoardRun(
  input: BoardLaunchRequest, userId: string | null,
): ReturnType<typeof launchStandaloneBoardRun> {
  const root = path.resolve(getDataRoot());
  const host = registeredHost(root, userId);
  const request = scopeKey(root, input.requestId);
  launching.set(request, (launching.get(request) ?? 0) + 1);
  try {
    return await (host ? host.launch(input) : launchStandaloneBoardRun(boardStore(root), input, root));
  } finally {
    const remaining = launching.get(request)! - 1;
    if (remaining) { launching.set(request, remaining); }
    else { launching.delete(request); }
  }
}

export function advanceBoardRun(
  target: { definitionId: string; runId: string }, userId: string | null,
): Promise<StandaloneRunLedger> {
  const root = path.resolve(getDataRoot());
  const host = registeredHost(root, userId);
  return host ? host.advance(target) : advanceStandaloneBoardRun(boardStore(root), target, root);
}

/** A missing ledger after reservation is not a negative acknowledgement. Never
 * recreate a binding, wake a run or authorize a resend from this read. */
export async function lookupBoardRun(requestId: string): Promise<StandaloneRunLedger | 'pending' | null> {
  const root = path.resolve(getDataRoot());
  const request = scopeKey(root, requestId);
  const inFlight = launching.has(request);
  const ledger = await findStandaloneBoardRun(boardStore(root), requestId, root);
  if (ledger) { return ledger; }
  if (inFlight || await readBoardRequestIndex(requestId, root) || launching.has(request)) { return 'pending'; }
  return null;
}
