import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { currentToolCall } from './execution-scope';

/** The host supplies read-only inputs. No Tool.md names, output formats or workflow roles here. */
interface WorkerCollection {
  readonly manifest: { readonly workItemId: string; readonly items: readonly unknown[] };
  recheck(): Promise<void>;
  readFile<T>(itemId: string, ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>,
    signal?: AbortSignal): Promise<T>;
}

interface WorkerInputs {
  readonly sessionId: string;
  readonly agentBaseDir: string;
  readonly runId: string;
  readonly workItemId: string;
  readonly artifactRoot: string;
  readonly outputPath?: string;
  readonly collections: readonly WorkerCollection[];
  readonly hasBoardAttachments?: boolean;
  readonly boardInputs?: {
    readonly attachments: readonly { id: string; name: string; size: number }[];
    read(id: string): Promise<Uint8Array>;
  };
}

const active = new AsyncLocalStorage<{ inputs: WorkerInputs; closed: boolean }>();

/** The data/ alias must not turn host-owned inputs into ordinary paths for another Worker. */
export function isWorkerPrivateInput(file: string): boolean {
  if (!active.getStore()?.inputs.hasBoardAttachments) return false;
  const location = path.resolve(file).split(path.sep).join('/');
  return /\/agent-collaborations\/(?:\.board-uploads|[^/]+\/runs\/run-board-[^/]+\/(?:inputs|board-inputs\.json|binding\.json))(?:\/|$)/i
    .test(location);
}

export async function withWorkerInputs<T>(inputs: WorkerInputs, prompt: () => Promise<T>): Promise<T> {
  const scope = { inputs, closed: false };
  try { return await active.run(scope, prompt); }
  finally { scope.closed = true; }
}

/** This accessor belongs to the loaded private tool, never to its model-supplied arguments. */
export function workerInputsFor(agentBaseDir: string) {
  const scope = active.getStore();
  if (!scope) return;
  const { inputs } = scope;
  const call = currentToolCall();
  if (!call || call.context.sessionId !== inputs.sessionId || agentBaseDir !== inputs.agentBaseDir) {
    throw new Error('任务输入授权已失效');
  }
  const assertActive = () => {
    if (scope.closed || scope !== active.getStore() || currentToolCall() !== call) {
      throw new Error('任务输入授权已失效');
    }
  };
  assertActive();
  const { runId, workItemId, outputPath, boardInputs } = inputs;
  return Object.freeze({
    sessionId: inputs.sessionId, runId, workItemId, outputPath,
    ...(boardInputs ? {
      attachments: Object.freeze(boardInputs.attachments.map(({ id, name, size }) => Object.freeze({
        name, size,
        async read() {
          assertActive();
          const bytes = await boardInputs.read(id);
          assertActive();
          return bytes;
        },
      }))),
    } : {}),
    collections: Object.freeze(inputs.collections.map(input => Object.freeze({
      manifest: structuredClone(input.manifest),
      async recheck() {
        assertActive();
        await input.recheck();
        assertActive();
      },
      async readFile<T>(itemId: string, ref: string, consume: (data: AsyncIterable<Uint8Array>) => Promise<T>,
        signal?: AbortSignal) {
        assertActive();
        return input.readFile(itemId, ref, async data => {
          assertActive();
          const result = await consume(data);
          assertActive();
          return result;
        }, signal ? AbortSignal.any([call.signal, signal]) : call.signal);
      },
    }))),
  });
}

/** Every ordinary Worker has one declared delivery. Other files in the run are host-owned. */
export function checkWorkerWrite(file: string): void {
  const scope = active.getStore();
  if (!scope) return;
  const { artifactRoot, outputPath } = scope.inputs;
  const key = (value: string) => process.platform === 'win32' || process.platform === 'darwin'
    ? value.normalize().toLowerCase() : value;
  const run = key(path.dirname(artifactRoot));
  const target = key(path.resolve(file));
  if (scope.closed || isWorkerPrivateInput(file) || run === target || run.startsWith(target + path.sep)
    || (target.startsWith(run + path.sep) && target !== (outputPath && key(outputPath)))) {
    throw new Error('任务只允许写入约定的交付文件');
  }
}
