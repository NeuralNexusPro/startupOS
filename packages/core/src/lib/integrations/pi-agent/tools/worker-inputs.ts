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
  /** Only a host-selected collection has a per-attempt directory. The run root stays unchanged. */
  readonly delivery?: {
    readonly directory: string;
    readonly template: string;
    readonly upstreamFiles: readonly string[];
    allows(relative: string): boolean;
  };
  readonly collections: readonly WorkerCollection[];
  readonly boardInputs?: {
    readonly attachments: readonly { id: string; name: string; size: number }[];
    read(id: string): Promise<Uint8Array>;
  };
}

const active = new AsyncLocalStorage<{ inputs: WorkerInputs; closed: boolean }>();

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
    ...(inputs.delivery && { outputRoot: inputs.delivery.directory, outputTemplate: inputs.delivery.template }),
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

/** File tools run inside the prompt, including their asynchronous commit checks. */
export function workerDelivery() {
  const scope = active.getStore();
  if (!scope?.inputs.delivery) return;
  const call = currentToolCall();
  if (scope.closed || call && call.context.sessionId !== scope.inputs.sessionId) {
    throw new Error('本轮交付授权已失效');
  }
  return scope.inputs.delivery;
}

/** A direct upstream file may be read, but its containing directory is never a grant. */
export function checkWorkerRead(file: string): void {
  const delivery = workerDelivery();
  if (!delivery) return;
  const target = path.resolve(file);
  if (target !== delivery.directory && !target.startsWith(delivery.directory + path.sep)
    && !delivery.upstreamFiles.includes(target)) throw new Error('只能读取本轮交付目录或已验收的上游文件');
}

/** Every ordinary Worker has one declared delivery. Other files in the run are host-owned. */
export function checkWorkerWrite(file: string): void {
  const scope = active.getStore();
  if (!scope) return;
  const delivery = workerDelivery();
  if (delivery) {
    const target = path.resolve(file);
    const prefix = delivery.directory + path.sep;
    if (!target.startsWith(prefix) || !delivery.allows(target.slice(prefix.length).split(path.sep).join('/'))) {
      throw new Error('只能写入本轮交付目录中符合约定路径的文件');
    }
    return;
  }
  const { artifactRoot, outputPath } = scope.inputs;
  const key = (value: string) => process.platform === 'win32' || process.platform === 'darwin'
    ? value.normalize().toLowerCase() : value;
  const run = key(path.dirname(artifactRoot));
  const target = key(path.resolve(file));
  if (scope.closed || run === target || run.startsWith(target + path.sep)
    || (target.startsWith(run + path.sep) && target !== (outputPath && key(outputPath)))) {
    throw new Error('任务只允许写入约定的交付文件');
  }
}
