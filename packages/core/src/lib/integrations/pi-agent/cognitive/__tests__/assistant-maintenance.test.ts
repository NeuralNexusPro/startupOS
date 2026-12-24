// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantMaintenanceQueue, type SessionEndProvider } from '../assistant-maintenance';
import { CognitiveManager } from '../manager';
import type { TurnCognitiveData } from '../types';

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

function provider(name: string) {
  return {
    name,
    sync_turn: vi.fn(async (_data: TurnCognitiveData) => {}),
    releaseHistoryForMaintenance: vi.fn<[], void>(),
    on_session_end: vi.fn<Parameters<NonNullable<SessionEndProvider['on_session_end']>>, Promise<void>>().mockResolvedValue(undefined),
    prefetch: async () => null,
    system_prompt_block: async () => '',
  } satisfies SessionEndProvider;
}

function fixture(directory: string) {
  const manager = new CognitiveManager(directory);
  const memory = provider('memory'), pattern = provider('pattern');
  manager.register(memory);
  manager.register(pattern);
  manager.bindAssistantWindow(directory);
  return { manager, memory, pattern };
}

function turn(turnNumber: number): TurnCognitiveData {
  return {
    turnNumber, userMessage: 'private request', assistantMessage: 'private answer', assistantThinking: '',
    toolCalls: [], outcome: { resolved: true, toolChainLength: 0 }, timestamp: Date.now(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('T14 assistant maintenance handoff', () => {
  it('retains the final immediate and asynchronous writes, invalidates a cancelled preparation and consumes once', async () => {
    const queue = new AssistantMaintenanceQueue();
    const { manager, memory, pattern } = fixture('/trusted/assistant');
    const entered = gate(), finish = gate();
    memory.sync_turn.mockImplementationOnce(async () => { entered.open(); await finish.promise; });
    await manager.on_turn_end(turn(1));
    await manager.on_session_end([]);
    await manager.on_turn_end(turn(2));
    expect(manager.takeAssistantMaintenance()).toBeUndefined();
    await manager.on_session_end([]);
    expect(memory.releaseHistoryForMaintenance).not.toHaveBeenCalled();
    const batch = manager.takeAssistantMaintenance();
    expect(batch).toBeDefined();
    expect(manager.takeAssistantMaintenance()).toBeUndefined();
    expect(memory.releaseHistoryForMaintenance).toHaveBeenCalledOnce();
    expect(pattern.releaseHistoryForMaintenance).not.toHaveBeenCalled();
    queue.enqueue(batch!);
    await entered.promise;
    expect(memory.on_session_end).not.toHaveBeenCalled();
    expect(pattern.on_session_end).not.toHaveBeenCalled();
    finish.open();
    await queue.drain();
    expect(memory.sync_turn.mock.calls.map(([data]) => data.turnNumber)).toEqual([1, 2]);
    expect(pattern.sync_turn).toHaveBeenCalledTimes(2);
    expect(memory.on_session_end).toHaveBeenCalledOnce();
    expect(memory.on_session_end).toHaveBeenCalledWith([], { incremental: true });
    expect(pattern.on_session_end).toHaveBeenCalledOnce();
    expect(pattern.sync_turn.mock.invocationCallOrder.at(-1)).toBeLessThan(memory.on_session_end.mock.invocationCallOrder[0]!);
  });

  it('hands off only once even if releasing the cached history fails', async () => {
    const { manager, memory } = fixture('/trusted/assistant');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    memory.releaseHistoryForMaintenance.mockImplementation(() => { throw new Error('private history'); });
    await manager.on_turn_end(turn(1));
    await manager.on_session_end([]);
    await manager.on_session_end([]);
    expect(memory.releaseHistoryForMaintenance).not.toHaveBeenCalled();
    const batch = manager.takeAssistantMaintenance();
    expect(batch?.memory).toBe(memory);
    expect(manager.takeAssistantMaintenance()).toBeUndefined();
    expect(memory.releaseHistoryForMaintenance).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([['[CognitiveManager] HISTORY_RELEASE_FAILED']]);
    await batch?.recorded;
  });

  it('serializes both stages by canonical directory, releases other owners and isolates sanitized failures', async () => {
    const queue = new AssistantMaintenanceQueue();
    const first = fixture('/trusted/assistant'), second = fixture('/trusted/./assistant');
    const other = fixture('/trusted/other');
    const blocked = gate(), entered = gate(), independent = gate();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    first.memory.on_session_end.mockRejectedValueOnce(new Error('private prompt'));
    first.pattern.on_session_end.mockImplementationOnce(async () => {
      entered.open();
      await blocked.promise;
      throw new Error('private output');
    });
    other.pattern.on_session_end.mockImplementationOnce(async () => independent.open());
    for (const { manager } of [first, second, other]) {
      await manager.on_turn_end(turn(1));
      await manager.on_session_end([]);
      queue.enqueue(manager.takeAssistantMaintenance()!);
    }
    await Promise.all([entered.promise, independent.promise]);
    expect(second.memory.on_session_end).not.toHaveBeenCalled();
    blocked.open();
    await queue.drain();
    expect(second.memory.on_session_end).toHaveBeenCalledOnce();
    expect(second.pattern.on_session_end).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([
      ['[AssistantMaintenance] MEMORY_ANALYSIS_FAILED'],
      ['[AssistantMaintenance] PATTERN_ANALYSIS_FAILED'],
    ]);
  });

  it('limits shutdown to one shared budget even when multiple owners never finish', async () => {
    vi.useFakeTimers();
    const queue = new AssistantMaintenanceQueue();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = gate();
    for (const directory of ['/a', '/b']) queue.enqueue({ directory, recorded: blocked.promise });
    const drained = vi.fn();
    const shutdown = queue.drain().then(drained);
    await vi.advanceTimersByTimeAsync(999);
    expect(drained).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(warn.mock.calls).toEqual([['[AssistantMaintenance] SHUTDOWN_TIMEOUT']]);
    blocked.open();
    await queue.drain();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a mismatched directory and preserves awaited, full-message hooks on unbound entries', async () => {
    const manager = new CognitiveManager('/role');
    expect(() => manager.bindAssistantWindow('/other')).toThrow('ASSISTANT_OWNER_MISMATCH');
    const memory = provider('memory'), pattern = provider('pattern');
    manager.register(memory);
    manager.register(pattern);
    const finish = gate();
    memory.on_session_end.mockImplementationOnce(() => finish.promise);
    const history = [{ role: 'user', content: 'previous' }];
    const legacy = manager.on_session_end(history);
    expect(memory.on_session_end.mock.calls).toEqual([[history]]);
    expect(pattern.on_session_end).not.toHaveBeenCalled();
    finish.open();
    await legacy;
    expect(pattern.on_session_end.mock.calls).toEqual([[history]]);
    expect(manager.takeAssistantMaintenance()).toBeUndefined();
  });
});
