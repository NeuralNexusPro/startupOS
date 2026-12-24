import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  BoardRequestConflictError, getPublishedAgentCollaborationExecutionPlan, normalizeBoardRequest,
  readAgentCollaborationRunBinding, readBoardRequestIndex,
} from '@originos/core/lib/features/agent-collaboration';
import { collaborationIdPattern } from '@originos/core/lib/features/agent-collaboration/editor';
import { SolutionExecutionContractStore, type SolutionExecutionContractPort } from '@originos/core/lib/features/solution';
import { getDataRoot } from '@originos/core/lib/paths';
import type {
  StandaloneBoardHost, StandaloneBoardHostOptions, StandaloneItemCapacity,
} from '@originos/core/modules/collaboration-runtime/facade';
import { IPC_CHANNELS, type StandaloneBatchCommand, type StandaloneBatchResult } from '../ipc-protocol';

const channel = IPC_CHANNELS.COLLAB_STANDALONE_BATCH_DISPATCH;
const identifier = z.string().regex(collaborationIdPattern);
const commandSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('launch'), definitionId: identifier, version: z.number(), requestId: z.string(), message: z.string(),
  }).strict(),
  z.object({ action: z.literal('advance'), definitionId: identifier, runId: identifier }).strict(),
]);

function parseCommand(value: unknown): StandaloneBatchCommand {
  const command = commandSchema.parse(value);
  return command.action === 'launch' ? { action: 'launch', ...normalizeBoardRequest(command) } : command;
}

function contractPort(root: string): SolutionExecutionContractPort {
  const contracts = new SolutionExecutionContractStore(root);
  return { load: input => contracts.load(input), verifyIntegrity: async contract => contracts.verifyIntegrity(contract) };
}

async function readOnlyStore(root: string) {
  const { CollaborationExecutionStore } = await import('@originos/core/modules/collaboration-runtime/facade');
  return new CollaborationExecutionStore(contractPort(root), root);
}

type DesktopBatchOptions = StandaloneBoardHostOptions & {
  readonly root: string;
  readonly capacity: StandaloneItemCapacity;
};

interface Registration {
  readonly host: StandaloneBoardHost;
  readonly current: () => boolean;
}

/** One trusted grant for the local single-user desktop. No renderer or window owns its lifetime. */
export class StandaloneBatchIpc {
  private registration?: Registration;
  private disposed = false;

  constructor(private readonly isTaskBoardSender: (event: IpcMainInvokeEvent) => boolean) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => this.dispatch(event, args));
  }

  /** Main-process composition only. Reuse the resource pool across grants while prior attempts may still be live. */
  async install(options: DesktopBatchOptions) {
    const { StandaloneBoardHost, StandaloneItemCapacity } = await import('@originos/core/modules/collaboration-runtime/facade');
    const { root, capacity, dependencies } = options;
    const { standaloneBatchHost: batch, standaloneItemHost: item } = dependencies;
    const batchTool = batch.toolName;
    const itemTool = item.toolName;
    const current = () => root === getDataRoot() && batch.userId === 'default' && item.userId === 'default'
      && batch.toolName === batchTool && item.toolName === itemTool && options.capabilities?.supportsForEach === true;
    if (this.disposed || this.active() || !current() || !(capacity instanceof StandaloneItemCapacity)
      || !itemTool?.trim() || typeof batch.authorize !== 'function' || typeof options.onError !== 'function') {
      throw new Error('无法登记桌面批量执行宿主');
    }
    const authorize = batch.authorize.bind(batch);
    const host = new StandaloneBoardHost(contractPort(root), {
      ...options,
      dependencies: {
        ...dependencies,
        // Core also checks this grant under the claim lock, including autonomous refills without an IPC call.
        standaloneBatchHost: {
          userId: batch.userId, toolName: batchTool,
          authorize: async (scope, signal) => {
            const grant = current() ? await authorize(scope, signal) : null;
            return current() ? grant : null;
          },
        },
      },
    });
    this.registration = { host, current };
    return {
      setLimit: (total: number) => {
        if (this.active() === host) capacity.setLimit(total);
      },
      close: () => {
        if (this.registration?.host === host) this.release();
      },
      drain: () => host.drain(),
    };
  }

  private active(): StandaloneBoardHost | undefined {
    if (this.registration && !this.registration.current()) this.release();
    return this.registration?.host;
  }

  private release(): void {
    const registration = this.registration;
    this.registration = undefined;
    registration?.host.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release();
    ipcMain.removeHandler(channel);
  }

  private async dispatch(event: IpcMainInvokeEvent, args: unknown[]): Promise<StandaloneBatchResult> {
    const forbidden = { status: 'rejected', code: 403 } as const;
    const uncertain = { status: 'uncertain' } as const;
    let failure: StandaloneBatchResult = forbidden;
    try {
      const frame = event.senderFrame;
      const trusted = () => frame && event.senderFrame === frame && this.isTaskBoardSender(event);
      if (!trusted()) return forbidden;
      if (this.disposed) return { status: 'rejected', code: 503 };
      failure = { status: 'rejected', code: 400 };
      if (args.length !== 1) return failure;
      const command = parseCommand(args[0]);
      const root = getDataRoot();
      const host = this.active();
      const valid = () => !this.disposed && this.active() === host && root === getDataRoot() && trusted();
      const { definitionId } = command;
      let batch: boolean;
      let reserved = false;
      if (command.action === 'launch') {
        // Replay must follow the original frozen binding, even if the Agent catalog has since changed.
        failure = uncertain;
        const index = await readBoardRequestIndex(command.requestId, root);
        if (index && (index.definitionId !== definitionId || index.version !== command.version)) {
          throw new BoardRequestConflictError();
        }
        reserved = !!index;
        const binding = index && await readAgentCollaborationRunBinding(definitionId, index.runId, root);
        if (binding && binding.boardRequest?.message !== command.message) throw new BoardRequestConflictError();
        if (!reserved) failure = { status: 'rejected', code: 400 };
        const plan = binding?.plan ?? await getPublishedAgentCollaborationExecutionPlan(definitionId, command.version, root);
        batch = plan.levels.some(level => level.some(step => step.execution?.mode === 'forEach'));
      } else {
        failure = { status: 'rejected', code: 409 };
        const store = host?.store ?? await readOnlyStore(root);
        const { binding, ledger } = await store.inspectStandaloneRunWithBinding(definitionId, command.runId);
        if (!binding.boardRequest) return forbidden;
        batch = ledger.workItems.some(item => item.execution?.mode === 'forEach');
      }
      if (!valid()) return reserved ? uncertain : forbidden;
      if (!batch) return { status: 'ordinary' };
      if (!host) return reserved ? uncertain : { status: 'rejected', code: 503 };

      // After crossing the command boundary, a failed response cannot establish non-acceptance.
      failure = uncertain;
      const ledger = command.action === 'launch' ? (await host.launch(command)).ledger : await host.advance(command);
      if (!valid()) return uncertain;
      return { status: 'accepted', definitionId: ledger.scope.definitionId, runId: ledger.runId,
        definitionVersion: ledger.definitionVersion };
    } catch (error) {
      if (error instanceof BoardRequestConflictError) return { status: 'rejected', code: 409 };
      return failure;
    }
  }
}
