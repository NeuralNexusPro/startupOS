import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentEvent, AgentTool } from '@originos/pi-agent-adapter';

import {
  acceptedOutputPin, inspectItemFile, itemInputPath, itemOutputDirectory, recheckItemFile, snapshotItemFile, writeItemFile,
} from './standalone-item-files';
import {
  acceptStandaloneItemDetails, standaloneItemFileRef, standaloneItemScope, verifyStandaloneItemReceipt,
  type StandaloneItemAttempt, type StandaloneItemFile, type StandaloneItemOutput, type StandaloneItemScope,
} from './standalone-item-receipt';

export interface StandaloneItemGrant {
  readonly scope: StandaloneItemScope;
  /** Canonical host-owned grant root and one slash-separated relative file. Never tool arguments. */
  readonly inputRoot: string;
  readonly relativePath: string;
  readonly inputBytes: number;
}

/** A stable, non-bearer reference is valid only for this original input, owner and run. */
export type StandaloneSupplementScope = Pick<StandaloneItemAttempt,
  'definitionId' | 'runId' | 'workItemId' | 'itemId' | 'userId' | 'manifestDigest' | 'inputRef' | 'digest'>
  & { readonly reference: string };
export interface StandaloneSupplementGrant extends Omit<StandaloneItemGrant, 'scope'> {
  readonly scope: StandaloneSupplementScope;
  readonly digest: string;
  readonly displayName?: string;
}

export interface StandaloneItemAccess {
  readonly userId: string;
  readonly toolName: string;
  /** Resolve the original batch grant and opaque inputRef, checking the requesting user's access anew. */
  authorize(
    scope: StandaloneItemScope, purpose: 'execute' | 'submit' | 'read', signal: AbortSignal,
  ): Promise<StandaloneItemGrant | null>;
  /** Resolve an additional file independently. Never accept a path or a grant from the caller. */
  authorizeSupplement?(scope: StandaloneSupplementScope, signal: AbortSignal): Promise<StandaloneSupplementGrant | null>;
}

export interface StandaloneItemHost extends StandaloneItemAccess {
  readonly executionMode?: undefined;
  /** Host-only implementation, subject to the same isolation check as a session tool. */
  readonly executionTool?: AgentTool;
  /** Attest the loaded implementation, not a model-supplied name or a tool's self-description. */
  isIsolatedTool(execute: unknown): boolean;
}

export interface StandaloneItemToolParameters {
  readonly mode: 'item-files-v1';
  /** The host consumes this listener before invoking the private tool. Never part of the model schema. */
  readonly observeConversation?: (event: AgentEvent) => void;
  readonly source: StandaloneItemScope;
  readonly input: StandaloneItemFile;
  readInput(): AsyncIterable<Uint8Array>;
  /** Only when source.supplement.reference is present. The original input always stays separate. */
  readSupplement?(): AsyncIterable<Uint8Array>;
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

async function authorizedSupplement(
  host: StandaloneItemAccess, attempt: StandaloneItemAttempt, reference: string, signal: AbortSignal,
) {
  const { definitionId, runId, workItemId, itemId, userId, manifestDigest, inputRef, digest } = attempt;
  check(host.userId === userId && host.toolName === attempt.toolName && reference !== inputRef
    && reference !== attempt.input.ref);
  const scope = Object.freeze({ definitionId, runId, workItemId, itemId, userId, manifestDigest, inputRef, digest, reference });
  const grant = await host.authorizeSupplement?.(scope, signal);
  signal.throwIfAborted();
  check(grant && isDeepStrictEqual(grant.scope, scope) && /^[0-9a-f]{64}$/.test(grant.digest)
    && Number.isSafeInteger(grant.inputBytes) && grant.inputBytes > 0);
  return { file: await itemInputPath(grant.inputRoot, grant.relativePath), bytes: grant.inputBytes, digest: grant.digest, displayName: grant.displayName };
}

async function checkedSupplement(
  host: StandaloneItemAccess, attempt: StandaloneItemAttempt, reference: string, primary: string, signal: AbortSignal,
) {
  const file = await authorizedSupplement(host, attempt, reference, signal);
  check(file.file !== primary);
  const metadata = await inspectItemFile(file.file, file, signal);
  return {
    digest: metadata.digest,
    async recheck() {
      check(isDeepStrictEqual(file, await authorizedSupplement(host, attempt, reference, signal)));
      await recheckItemFile(file.file, metadata);
    },
  };
}

/** Read-only preflight on the previous attempt. The reserved read scope never produces a tool event or receipt. */
export async function checkResumeInputs(
  host: StandaloneItemAccess, previous: StandaloneItemAttempt, reference: string | undefined, signal: AbortSignal,
) {
  const scope = standaloneItemScope(previous, 'resume-input');
  const input = await authorizedInput(host, scope, 'read', signal);
  const metadata = await inspectItemFile(input.file, input, signal);
  const extra = reference ? await checkedSupplement(host, previous, reference, input.file, signal) : undefined;
  return {
    digest: extra?.digest,
    async recheck() {
      check(isDeepStrictEqual(input, await authorizedInput(host, scope, 'read', signal)));
      await extra?.recheck();
      await recheckItemFile(input.file, metadata);
    },
  };
}

// Session input grants precede the first turn. The reserved scope can never be submitted as evidence.
export async function prepareSessionInputs(
  host: StandaloneItemAccess, source: StandaloneItemScope, displayName: string, signal: AbortSignal,
) {
  const input = await authorizedInput(host, source, 'execute', signal);
  const primary = await snapshotItemFile(input.file, input, signal);
  const snapshots = [primary];
  const close = async () => { await Promise.all(snapshots.map(file => file.close())); };
  try {
    const attachment = (name: string, file: typeof primary) => ({
      name, bytes: file.metadata.bytes, digest: file.metadata.digest, read: () => file.read(),
    });
    const attachments = [attachment(displayName, primary)];
    const ref = source.supplement?.reference;
    const extra = ref ? await authorizedSupplement(host, source, ref, signal) : undefined;
    if (extra) {
      check(extra.file !== input.file && extra.digest === source.supplement?.digest);
      const file = await snapshotItemFile(extra.file, extra, signal);
      snapshots.push(file);
      attachments.push(attachment(extra.displayName ?? path.basename(extra.file), file));
    }
    return {
      input: Object.freeze({ ...primary.metadata, displayName }), attachments, close,
      async recheck() {
        check(isDeepStrictEqual(input, await authorizedInput(host, source, 'execute', signal)));
        if (ref && extra) {
          check(isDeepStrictEqual(extra, await authorizedSupplement(host, source, ref, signal)));
          await recheckItemFile(extra.file, snapshots[1]!.metadata);
        }
        await recheckItemFile(input.file, primary.metadata);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Prepare only inside captureAgentToolReceipt, after the real tool_execution_start event. */
export async function prepareStandaloneItemTool(
  root: string, host: StandaloneItemHost, source: StandaloneItemScope, signal: AbortSignal,
) {
  const input = await authorizedInput(host, source, 'execute', signal);
  const snapshot = await snapshotItemFile(input.file, input, signal);
  let attachment: Awaited<ReturnType<typeof snapshotItemFile>> | undefined;
  const close = async () => { await Promise.all([snapshot.close(), attachment?.close()]); };
  try {
    if (source.supplement?.reference) {
      const file = await authorizedSupplement(host, source, source.supplement.reference, signal);
      check(file.file !== input.file && file.digest === source.supplement.digest);
      attachment = await snapshotItemFile(file.file, file, signal);
    }
    let received = !attachment;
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
      ...(attachment ? {
        async *readSupplement() {
          check(active && attachment && !signal.aborted);
          yield* attachment.read();
          received = true;
        },
      } : {}),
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
        check(consumed && received && !invalid && !writing && !signal.aborted);
        return acceptStandaloneItemDetails(details, source, snapshot.metadata, outputs);
      },
      async close() {
        active = false;
        await close();
      },
    };
  } catch (error) {
    await close();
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
    const extra = purpose === 'submit' && source.supplement?.reference
      ? await checkedSupplement(host, source, source.supplement.reference, input.file, signal) : undefined;
    if (extra) check(extra.digest === source.supplement?.digest);
    const folder = await itemOutputDirectory(root, source);
    const pins: StandaloneItemOutput[] = [];
    for (const output of outputs) {
      const file = path.join(folder, output.ref);
      const pin = purpose === 'read' ? await acceptedOutputPin(root, file, output) : output;
      await inspectItemFile(file, pin, signal);
      pins.push(pin);
    }
    return {
      receipt,
      async recheck() {
        try {
          const current = await authorizedInput(host, source, purpose, signal);
          check(isDeepStrictEqual(input, current) && folder === await itemOutputDirectory(root, source));
          await extra?.recheck();
          await recheckItemFile(input.file, receipt.input);
          for (const file of pins) await recheckItemFile(path.join(folder, file.ref), file);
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
    const pin = await acceptedOutputPin(root, file, output);
    const snapshot = await snapshotItemFile(file, pin, signal);
    try {
      check(isDeepStrictEqual(input, await authorizedInput(host, source, 'read', signal)));
      await recheckItemFile(input.file, receipt.input);
      await recheckItemFile(file, pin);
      return await consume(snapshot.read());
    } finally {
      await snapshot.close();
    }
  } catch {
    throw new Error('逐项产物缺失、越界、已变更或未获授权');
  }
}
