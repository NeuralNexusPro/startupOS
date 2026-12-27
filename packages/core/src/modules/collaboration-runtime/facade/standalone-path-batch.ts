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

interface VerifiedBatch {
  grant: StandaloneBatchGrant;
  receipt: StandaloneBatchReceipt;
  root: string;
  groups: PathGroup[];
  recheck(): Promise<void>;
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

/** Nothing on disk selects the scope, template or membership on replay. The ledger's
 * verified source and its exact ordered receipt must agree before opening any member. */
async function reopen(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, signal: AbortSignal,
): Promise<VerifiedBatch> {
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
  const recheck = (): Promise<void> => guarded(async () => {
    await saved.recheck();
    await checkMembers(location.files, groups, signal);
    check((await pathLocation(artifactRoot, scope.sessionId)).identity === location.identity);
  }, signal);
  await recheck();
  return { grant, receipt: expected, groups, root: location.files, recheck };
}

/** Return a metadata-only fence for use under the mutation lock. File bytes are hashed
 * during capture, and by the item reader before release. Replay never enumerates. */
export async function checkPathBatch(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt,
): Promise<() => Promise<void>> {
  return guarded(async () => (await reopen(artifactRoot, template, receipt, new AbortController().signal)).recheck);
}

/** Trusted host only. The caller first verifies the current request, plan and confirmed
 * claim. Expose the selected files to the host without returning the private snapshot. */
export async function reopenPathBatch(
  artifactRoot: string, template: string, receipt: StandaloneBatchReceipt, signal: AbortSignal,
): Promise<{ grant: StandaloneBatchGrant; item(scope: StandaloneItemScope): StandaloneItemGrant }> {
  return guarded(async () => {
    const frozen = await reopen(artifactRoot, template, receipt, signal);
    const { source, manifest, manifestDigest } = frozen.receipt;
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
      item(scope: StandaloneItemScope): StandaloneItemGrant {
        signal.throwIfAborted();
        const index = manifest.entries.findIndex(row => row.inputRef === scope.inputRef);
        const row = manifest.entries[index];
        check(row && scope.userId === source.userId && scope.runId === source.runId
          && scope.executionMode === 'agent-session-v1' && scope.manifestDigest === manifestDigest
          && scope.batchId === manifest.batchId && isDeepStrictEqual(scope.input, source.input)
          && row.sourceKey === scope.sourceKey && row.digest === scope.digest
          && scope.itemId === `item-${hashJson([scope.runId, scope.workItemId, manifestDigest, row.sourceKey])}`);
        const group = frozen.groups[index]!;
        const parent = group.relative.endsWith('/') ? group.relative : path.posix.dirname(group.relative);
        const inputRoot = path.resolve(frozen.root, parent);
        const [primary, ...additionalFiles] = group.files.map(({ relativePath, bytes, digest }) => ({
          relativePath: path.posix.relative(parent, relativePath), displayName: path.posix.basename(relativePath), bytes, digest,
        }));
        return {
          scope, inputRoot, relativePath: primary!.relativePath, inputBytes: primary!.bytes,
          primaryName: primary!.displayName, ...(additionalFiles.length ? { additionalFiles } : {}),
        };
      },
    };
  }, signal);
}
