import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { isDeliveryArtifactPath } from '../../../lib/features/agent-collaboration';
import { inspectItemFile, itemInputPath, recheckItemFile, snapshotItemFile } from './standalone-item-files';
import type { StandaloneItemReceipt } from './standalone-item-receipt';
import { digest } from './standalone-item-schema';
import type { StandaloneItemSessionCall, StandaloneItemSessionReader, StandaloneItemSessionResult } from './standalone-item-session-result';

// loadItemTools reserves these names for the isolated built-ins. A managed write cannot attest
// completion of an Agent's private tools, including a failed or incomplete native export.
const builtins = new Set([
  'read_file', 'write_file', 'edit_file', 'delete_file', 'list_files', 'ask_user_question', 'Skill', 'list_skills',
]);

export function isManagedItemTool(name: string) {
  return builtins.has(name);
}

export function managedItemPath(artifactPath = 'result.md') {
  if (!isDeliveryArtifactPath(artifactPath)) return;
  return artifactPath.startsWith('output/') ? artifactPath : `output/${artifactPath}`;
}

const write = z.object({
  success: z.literal(true), previousVersion: z.string(), version: z.string().min(1),
  bytesWritten: z.number().int().safe().nonnegative(), digest,
});

/** A closed chain starts with creation in this session. Never promote a pre-existing file, a draft
 * at a different path, or the old version after a failed final edit or deletion. */
function finalWrite(calls: readonly StandaloneItemSessionCall[], output: string) {
  let latest: { call: StandaloneItemSessionCall; data: z.infer<typeof write> } | undefined;
  let failed = false;
  for (const call of calls) {
    const { toolName, details } = call;
    if (toolName !== 'write_file' && toolName !== 'edit_file' && toolName !== 'delete_file') continue;
    if (!details || typeof details !== 'object' || !('filePath' in details) || typeof details.filePath !== 'string') return;
    if (details.filePath !== output && !(toolName === 'delete_file' && output.startsWith(`${details.filePath}/`))) continue;
    failed = call.isError || !('success' in details) || details.success !== true;
    if (failed) continue;
    if (toolName === 'delete_file') {
      latest = undefined;
      continue;
    }
    const result = write.safeParse(details);
    if (!result.success || result.data.previousVersion !== (latest?.data.version ?? 'missing')
      || !latest && toolName !== 'write_file') return;
    latest = { call, data: result.data };
  }
  return { latest, deliverable: !failed && !!latest?.data.bytesWritten };
}

async function inspectWrite(agentBaseDir: string, output: string, data: z.infer<typeof write>, signal: AbortSignal) {
  const file = await itemInputPath(agentBaseDir, output);
  const pin = await inspectItemFile(file, {
    bytes: data.bytesWritten, digest: data.digest, managedVersion: data.version,
  }, signal);
  return { file, pin };
}

/** A reader declining a possible delivery is not proof of failure. Check the captured writes
 * independently and reject any unexplained file, lost version or broken chain. */
export async function missingManagedDelivery(request: Parameters<StandaloneItemSessionReader>[0], output: string) {
  const { calls, agentBaseDir, signal } = request;
  for (const { toolName, details, isError } of calls) {
    // Pi can sanitize an exception thrown before the built-in ran, including a lost grant.
    if (isError || !details || typeof details !== 'object') return false;
    if (toolName !== 'ask_user_question' && (!('success' in details) || typeof details.success !== 'boolean')) return false;
  }
  const final = finalWrite(calls, output);
  if (!final || final.deliverable) return false;
  if (final.latest) {
    // An empty write or a failed final edit leaves a known, non-deliverable version behind.
    await inspectWrite(agentBaseDir, output, final.latest.data, signal);
    return true;
  }
  try {
    await lstat(await itemInputPath(agentBaseDir, output));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return await realpath(agentBaseDir) === agentBaseDir;
  }
}

export async function managedItemResult(
  request: Parameters<StandaloneItemSessionReader>[0], output: string, assertCurrent: () => Promise<void>,
) {
  const { attempt, input, calls, agentBaseDir, signal } = request;
  const final = finalWrite(calls, output);
  if (!final?.deliverable || !final.latest || attempt.executionMode !== 'agent-session-v1' || input.digest !== attempt.digest) return null;
  const { call: { toolName, callId }, data } = final.latest;
  await assertCurrent();
  const { file, pin } = await inspectWrite(agentBaseDir, output, data, signal);
  const displayName = path.posix.basename(output);
  const buildId = createHash('sha256').update(JSON.stringify([attempt, input, output, toolName, callId, pin])).digest('hex');
  const source = { toolName, callId, inputDigest: input.digest, buildId };
  await assertCurrent();
  const result: StandaloneItemSessionResult = {
    attempt, stopped: true, source, expectedFiles: [displayName],
    files: [{
      ...source, displayName, bytes: pin.bytes, digest: pin.digest,
      async *read() {
        await assertCurrent();
        const snapshot = await snapshotItemFile(file, pin, signal);
        try {
          yield* snapshot.read();
          await recheckItemFile(file, pin);
        } finally { await snapshot.close(); }
      },
    }],
  };
  // Keep the original write evidence private even when the host wraps the reader or its byte stream.
  async function recheck(receipt: StandaloneItemReceipt) {
    const { sessionResult, toolCallId } = receipt.source;
    const [saved] = receipt.outputs;
    if (toolCallId !== callId || sessionResult?.toolName !== toolName || sessionResult.buildId !== buildId
      || sessionResult.files[0]?.callId !== callId || receipt.outputs.length !== 1
      || saved?.displayName !== displayName || saved.bytes !== pin.bytes || saved.digest !== pin.digest) {
      throw new Error('归档文件与本次工具写入不一致');
    }
    await recheckItemFile(file, pin);
  }
  return { result, recheck };
}
