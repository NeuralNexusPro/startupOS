import { createHash } from 'node:crypto';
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

export function managedItemPath(tools: ReadonlySet<string>, artifactPath = 'result.md') {
  if (![...tools].every(name => builtins.has(name)) || !isDeliveryArtifactPath(artifactPath)) return;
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
  return !failed && latest?.data.bytesWritten ? latest : undefined;
}

export async function managedItemResult(
  request: Parameters<StandaloneItemSessionReader>[0], output: string, assertCurrent: () => Promise<void>,
) {
  const { attempt, input, calls, agentBaseDir, signal } = request;
  const final = finalWrite(calls, output);
  if (!final || attempt.executionMode !== 'agent-session-v1' || input.digest !== attempt.digest) return null;
  const { call: { toolName, callId }, data } = final;
  await assertCurrent();
  const file = await itemInputPath(agentBaseDir, output);
  const pin = await inspectItemFile(file, {
    bytes: data.bytesWritten, digest: data.digest, managedVersion: data.version,
  }, signal);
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
