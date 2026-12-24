import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  inspectItemFile, itemInputPath, itemOutputDirectory, recheckItemFile, snapshotItemFile, writeItemFile,
} from './standalone-item-files';
import {
  acceptStandaloneItemDetails, standaloneItemFileRef, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemFile, type StandaloneItemOutput, type StandaloneItemScope,
} from './standalone-item-receipt';

export interface StandaloneItemGrant {
  readonly scope: StandaloneItemScope;
  /** Canonical host-owned grant root and one slash-separated relative file. Never tool arguments. */
  readonly inputRoot: string;
  readonly relativePath: string;
  readonly inputBytes: number;
}

export interface StandaloneItemAccess {
  readonly userId: string;
  readonly toolName: string;
  /** Resolve the original batch grant and opaque inputRef, checking the requesting user's access anew. */
  authorize(
    scope: StandaloneItemScope, purpose: 'execute' | 'submit' | 'read', signal: AbortSignal,
  ): Promise<StandaloneItemGrant | null>;
}

export interface StandaloneItemHost extends StandaloneItemAccess {
  /** Attest the loaded implementation, not a model-supplied name or a tool's self-description. */
  isIsolatedTool(execute: unknown): boolean;
}

export interface StandaloneItemToolParameters {
  readonly mode: 'item-files-v1';
  readonly source: StandaloneItemScope;
  readonly input: StandaloneItemFile;
  readInput(): AsyncIterable<Uint8Array>;
  writeOutput(displayName: string, data: AsyncIterable<Uint8Array>): Promise<StandaloneItemOutput>;
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('逐项文件授权或回执无效');
}

async function authorizedInput(
  host: StandaloneItemAccess, source: StandaloneItemScope,
  purpose: 'execute' | 'submit' | 'read', signal: AbortSignal,
) {
  signal.throwIfAborted();
  check(host.userId === source.userId && host.toolName === source.toolName);
  const grant = await host.authorize(source, purpose, signal);
  check(grant && isDeepStrictEqual(grant.scope, source));
  const { inputRoot, relativePath, inputBytes } = grant;
  check(Number.isSafeInteger(inputBytes) && inputBytes >= 0);
  signal.throwIfAborted();
  return { file: await itemInputPath(inputRoot, relativePath), bytes: inputBytes, digest: source.digest };
}

/** Prepare only inside captureAgentToolReceipt, after the real tool_execution_start event. */
export async function prepareStandaloneItemTool(
  root: string, host: StandaloneItemHost, source: StandaloneItemScope, signal: AbortSignal,
) {
  const input = await authorizedInput(host, source, 'execute', signal);
  const snapshot = await snapshotItemFile(input.file, input, signal);
  try {
    signal.throwIfAborted();
    const folder = await itemOutputDirectory(root, source, true);
    let active = true;
    let consumed = false;
    let writing = 0;
    let invalid = false;
    const outputs: StandaloneItemOutput[] = [];
    const names = new Set<string>();
    const parameters: StandaloneItemToolParameters = Object.freeze({
      mode: 'item-files-v1' as const, source, input: snapshot.metadata,
      async *readInput() {
        check(active && !signal.aborted);
        yield* snapshot.read();
        consumed = true;
      },
      async writeOutput(displayName: string, data: AsyncIterable<Uint8Array>) {
        check(active && !signal.aborted);
        writing++;
        try {
          check(typeof displayName === 'string' && displayName.length <= 255 && !names.has(displayName));
          const index = names.size;
          names.add(displayName);
          const ref = standaloneItemFileRef(source, displayName);
          const metadata = await writeItemFile(folder, ref, data, signal);
          check(active && !signal.aborted);
          const output = Object.freeze({ ...metadata, ref, displayName });
          outputs[index] = output;
          return output;
        } catch {
          invalid = true;
          throw new Error('逐项工具写入失败');
        } finally {
          writing--;
        }
      },
    });
    return {
      parameters,
      accept(details: unknown) {
        active = false;
        check(consumed && !invalid && !writing && !signal.aborted);
        return acceptStandaloneItemDetails(details, source, snapshot.metadata, outputs);
      },
      async close() {
        active = false;
        await snapshot.close();
      },
    };
  } catch (error) {
    await snapshot.close();
    throw error;
  }
}

/** Hash outside the ledger lock. The caller must recheck identity, access and current claim inside it. */
export async function checkStandaloneItemFiles(
  root: string, host: StandaloneItemAccess, value: unknown, attempt: StandaloneItemAttempt, evidenceHash: string,
  purpose: 'submit' | 'read' = 'submit',
) {
  const receipt = verifyStandaloneItemReceipt(value, attempt, evidenceHash);
  const { source, outputs } = receipt;
  const signal = new AbortController().signal;
  try {
    const input = await authorizedInput(host, source, purpose, signal);
    check(input.bytes === receipt.input.bytes);
    await inspectItemFile(input.file, receipt.input, signal);
    const folder = await itemOutputDirectory(root, source);
    for (const file of outputs) await inspectItemFile(path.join(folder, file.ref), file, signal);
    return {
      receipt,
      async recheck() {
        try {
          const current = await authorizedInput(host, source, purpose, signal);
          check(isDeepStrictEqual(input, current) && folder === await itemOutputDirectory(root, source));
          await recheckItemFile(input.file, receipt.input);
          for (const file of outputs) await recheckItemFile(path.join(folder, file.ref), file);
        } catch {
          throw new Error('逐项文件已变更或授权已失效');
        }
      },
    };
  } catch {
    throw new Error('逐项文件缺失、越界、已变更或未获授权');
  }
}

/** Only pass an already registered ledger receipt and independently confirmed historical attempt.
 * The consumer sees a stream of the verified bytes, never an address it could reopen later. */
export async function readStandaloneItemArtifact<T>(
  root: string, host: StandaloneItemAccess, value: unknown, attempt: StandaloneItemAttempt, evidenceHash: string,
  ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>, signal = new AbortController().signal,
): Promise<T> {
  const receipt = verifyStandaloneItemReceipt(value, attempt, evidenceHash);
  const output = receipt.outputs.find(file => file.ref === ref);
  check(output);
  const { source } = receipt;
  try {
    const input = await authorizedInput(host, source, 'read', signal);
    check(input.bytes === receipt.input.bytes);
    await inspectItemFile(input.file, receipt.input, signal);
    const folder = await itemOutputDirectory(root, source);
    const file = path.join(folder, output.ref);
    const snapshot = await snapshotItemFile(file, output, signal);
    try {
      check(isDeepStrictEqual(input, await authorizedInput(host, source, 'read', signal)));
      await recheckItemFile(input.file, receipt.input);
      await recheckItemFile(file, output);
      return await consume(snapshot.read());
    } finally {
      await snapshot.close();
    }
  } catch {
    throw new Error('逐项产物缺失、越界、已变更或未获授权');
  }
}
