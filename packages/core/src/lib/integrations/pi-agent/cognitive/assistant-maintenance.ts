import path from 'node:path';
import type { CognitiveProvider } from './types';

export interface SessionEndProvider extends CognitiveProvider {
  releaseHistoryForMaintenance?(): void;
  on_session_end?(messages: unknown[], options?: { incremental?: boolean }): Promise<unknown>;
}

/** Only provider state and the receipt for turns already accepted by this instance. */
export interface AssistantMaintenance {
  directory: string;
  recorded: Promise<void>;
  memory?: SessionEndProvider;
  pattern?: SessionEndProvider;
}

async function maintain({ recorded, memory, pattern }: AssistantMaintenance): Promise<void> {
  await recorded;
  try {
    await memory?.on_session_end?.([], { incremental: true });
  } catch {
    console.warn('[AssistantMaintenance] MEMORY_ANALYSIS_FAILED');
  }
  try {
    await pattern?.on_session_end?.([]);
  } catch {
    console.warn('[AssistantMaintenance] PATTERN_ANALYSIS_FAILED');
  }
}

/** Owned by the process-wide AgentManager. Never join this queue during close or restore. */
export class AssistantMaintenanceQueue {
  private readonly tails = new Map<string, Promise<void>>();

  enqueue(batch: AssistantMaintenance): void {
    const key = path.resolve(batch.directory).normalize('NFC').toLowerCase();
    const previous = this.tails.get(key) ?? Promise.resolve();
    const work = previous
      // Give the host its close receipt before even the synchronous part of analysis.
      .then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(() => maintain(batch))
      .catch(() => { console.warn('[AssistantMaintenance] MAINTENANCE_FAILED'); })
      .finally(() => {
        if (this.tails.get(key) === work) this.tails.delete(key);
      });
    this.tails.set(key, work);
  }

  async drain(timeoutMs = 1_000): Promise<void> {
    if (!this.tails.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(this.tails.values()),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            console.warn('[AssistantMaintenance] SHUTDOWN_TIMEOUT');
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
