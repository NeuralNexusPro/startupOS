import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  prepareStandaloneBatchTool, type StandaloneBatchCandidate, type StandaloneBatchGrant,
  type StandaloneBatchReceipt, type StandaloneBatchScope,
} from './standalone-batch-manifest';
import { hashJson, type StandaloneItemScope } from './standalone-item-receipt';
import {
  check, checkMembers, discover, guarded, pathLocation, readSnapshot, saveSnapshot, validateGroups, type PathGroup,
} from './standalone-path-batch-files';
import { isPathCollection } from '../../../lib/features/agent-collaboration/editor';

import type { StandaloneItemGrant } from './standalone-item-tool';
import type { StandaloneBatchItem } from './standalone-work-item-plan';

interface FrozenItem {
  grant: StandaloneItemGrant;
  recheck(): Promise<void>;
}

interface FrozenBatch {
  grant: StandaloneBatchGrant;
  recheck(row?: StandaloneBatchItem): Promise<void>;
  selectItem(scope: StandaloneItemScope): FrozenItem;
}

/** Only this leaf is writable by the Worker. The private mapping is its sibling. */
export async function openPathBatchDirectory(artifactRoot: string, sessionId: string): Promise<string> {
  return guarded(async () => (await pathLocation(artifactRoot, sessionId, true)).files);
}

function owner(identity: string, template: string, scope: StandaloneBatchScope): string {
  check(isPathCollection(template) && scope.toolCallId === `paths-${scope.sessionId}`);
  const { userId, runId, workItemId, assignedAgentId, attemptId, claimOperationId, sessionId, toolName, toolCallId } = scope;
  return hashJson(['path-batch-v1', identity, template, userId, runId, workItemId, assignedAgentId,
    attemptId, claimOperationId, sessionId, toolName, toolCallId]);
}

/** Both handles bind all members. The native primary still uses the first file's digest. */
function frozenGrant(
  scope: StandaloneBatchScope, binding: string, stamp: string, groups: PathGroup[],
): StandaloneBatchGrant {
  const ref = `paths-${hashJson([binding, stamp, groups])}`;
  const rows = Object.freeze(groups.map(group => Object.freeze({
    displayName: path.posix.basename(group.relative),
    inputRef: `paths-${hashJson([ref, group])}`,
    digest: group.files[0]!.digest,
  })));
  return {
    scope: Object.freeze(scope), input: Object.freeze({ kind: 'directory', ref }), batchId: ref,
    async listInputs(active): Promise<readonly StandaloneBatchCandidate[]> { active.throwIfAborted(); return rows; },
  };
}

/** Validate the closed v1 scope before discovery. All rows come from the host and
 * only the path-specific, sanitized reasons may survive a failed authorization. */
async function issueReceipt(
  scope: StandaloneBatchScope, signal: AbortSignal, issue: (verified: StandaloneBatchScope) => Promise<StandaloneBatchGrant>,
): Promise<StandaloneBatchReceipt> {
  let failure: unknown;
  const { parameters, accept } = await prepareStandaloneBatchTool({
    toolName: scope.toolName, userId: scope.userId,
    async authorize(verified) {
      try { return await issue(verified); }
      catch (error) { failure = error; return null; }
    },
  }, scope, signal).catch(error => { throw failure ?? error; });
  return accept({
    source: parameters.source,
    manifest: { schemaVersion: 1, batchId: parameters.batchId, entries: parameters.inputs, exclusions: [] },
  });
}

export async function capturePathBatch(
  artifactRoot: string, template: string, scope: StandaloneBatchScope, signal: AbortSignal,
): Promise<StandaloneBatchReceipt> {
  return guarded(() => issueReceipt(scope, signal, async source => {
    const location = await pathLocation(artifactRoot, source.sessionId);
    const binding = owner(location.identity, template, source);
    await location.claimOpen();
    const groups = await discover(location.files, template, signal);
    check((await pathLocation(artifactRoot, source.sessionId)).identity === location.identity);
    const stamp = await saveSnapshot(location.snapshot, { schemaVersion: 1, owner: binding, groups }, signal);
    await checkMembers(location.files, groups, signal);
    check((await pathLocation(artifactRoot, source.sessionId)).identity === location.identity);
    return frozenGrant(source, binding, stamp, groups);
  }), signal);
}

function itemGrant(root: string, group: PathGroup, scope: StandaloneItemScope): StandaloneItemGrant {
  const parent = group.relative.endsWith('/') ? group.relative : path.posix.dirname(group.relative);
  const inputRoot = path.resolve(root, parent);
  const [primary, ...additionalFiles] = group.files.map(({ relativePath, bytes, digest }) => ({
    relativePath: path.posix.relative(parent, relativePath), displayName: path.posix.basename(relativePath), bytes, digest,
  }));
  return {
    scope, inputRoot, relativePath: primary!.relativePath, inputBytes: primary!.bytes,
    primaryName: primary!.displayName, ...(additionalFiles.length ? { additionalFiles } : {}),
  };
}

/** Nothing on disk selects the scope, template or membership on replay. The ledger's
 * verified source and its exact ordered receipt must agree before opening any member. */
async function readFrozenBatch(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, signal: AbortSignal,
): Promise<FrozenBatch> {
  const { input, ...scope } = receipt.source;
  check(input.kind === 'directory' && input.ref.startsWith('paths-'));
  const location = await pathLocation(artifactRoot, scope.sessionId);
  const binding = owner(location.identity, template, scope);
  const saved = await readSnapshot(location.snapshot);
  const { groups } = saved.record;
  check(saved.record.owner === binding);
  validateGroups(template, groups);
  const grant = frozenGrant(scope, binding, saved.stamp, groups);
  const expected = await issueReceipt(scope, signal, async () => grant);
  check(isDeepStrictEqual(expected, receipt));
  const { source, manifest, manifestDigest } = expected;
  const groupFor = (item: StandaloneItemScope | StandaloneBatchItem) => {
    const index = manifest.entries.findIndex(row => row.inputRef === item.inputRef);
    const row = manifest.entries[index];
    check(row && item.runId === source.runId && row.sourceKey === item.sourceKey && row.digest === item.digest
      && item.itemId === `item-${hashJson([item.runId, item.workItemId, manifestDigest, row.sourceKey])}`);
    return groups[index]!;
  };
  const recheck = (members: PathGroup[]): Promise<void> => guarded(async () => {
    await saved.recheck();
    await checkMembers(location.files, members, signal);
    check((await pathLocation(artifactRoot, scope.sessionId)).identity === location.identity);
  }, signal);
  return {
    grant, recheck: row => recheck(row ? [groupFor(row)] : groups),
    selectItem(item): FrozenItem {
      signal.throwIfAborted();
      check(item.userId === source.userId
        && item.executionMode === 'agent-session-v1' && item.manifestDigest === manifestDigest
        && item.batchId === manifest.batchId && isDeepStrictEqual(item.input, source.input));
      const group = groupFor(item);
      return { grant: itemGrant(location.files, group, item), recheck: (): Promise<void> => recheck([group]) };
    },
  };
}

/** Return a metadata-only fence for use under the mutation lock. File bytes are hashed
 * during capture, and by the item reader before release. Replay never enumerates. */
export async function checkPathBatch(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt,
): Promise<() => Promise<void>> {
  return checkFrozenPathFiles(artifactRoot, template, receipt);
}

/** Only ledger inspection may scope the file check to a verified, materialized row. */
export async function checkFrozenPathFiles(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, row?: StandaloneBatchItem,
): Promise<() => Promise<void>> {
  return guarded(async () => {
    const batch = await readFrozenBatch(artifactRoot, template, receipt, new AbortController().signal);
    const recheck = () => batch.recheck(row);
    await recheck();
    return recheck;
  });
}

/** Only for an already accepted, host-confirmed item. Verify the entire frozen receipt,
 * but only the files belonging to this claim can affect its availability. */
export async function reopenPathBatchItem(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, scope: StandaloneItemScope, signal: AbortSignal,
): Promise<StandaloneItemGrant> {
  return guarded(async () => {
    const batch = await readFrozenBatch(artifactRoot, template, receipt, signal);
    const item = batch.selectItem(scope);
    await item.recheck();
    return item.grant;
  }, signal);
}

/** Trusted host only. The caller first verifies the current request, plan and confirmed
 * claim. Expose the selected files to the host without returning the private snapshot. */
export async function reopenPathBatch(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, signal: AbortSignal,
): Promise<{ grant: StandaloneBatchGrant; item(scope: StandaloneItemScope): StandaloneItemGrant }> {
  return guarded(async () => {
    const frozen = await readFrozenBatch(artifactRoot, template, receipt, signal);
    await frozen.recheck();
    const { grant } = frozen;
    return {
      grant: {
        ...grant,
        async listInputs(active: AbortSignal): Promise<readonly StandaloneBatchCandidate[]> {
          active.throwIfAborted();
          await frozen.recheck();
          return grant.listInputs(active);
        },
      },
      item: scope => frozen.selectItem(scope).grant,
    };
  }, signal);
}
