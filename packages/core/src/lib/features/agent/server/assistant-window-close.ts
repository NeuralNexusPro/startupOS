import { randomUUID } from 'node:crypto';
import {
  assistantTurnRef, type AssistantClosePreviewV1, type AssistantCloseResultV1,
  type AssistantTurnV1, type AssistantWindowDataV1, type AssistantWindowRequestV1,
} from '../../../integrations/pi-agent/assistant-window';
import { requireWindow, type AssistantWindowSession } from './assistant-window-session';
import { within } from './assistant-window-turn';

type CloseCommand = AssistantWindowRequestV1<'confirm' | 'retry' | 'cancel'>;
type Results = Extract<AssistantCloseResultV1, { outcome?: 'incomplete' }>['results'];
type Resolution = AssistantCloseResultV1 | AssistantWindowDataV1['cancel'];
type Command = { close: AssistantWindowClose; request: CloseCommand };
type ClosePlan = Command & { preview: AssistantClosePreviewV1; results: Results };

export function sameTurn(a: AssistantTurnV1, b: AssistantTurnV1): boolean {
  return a.sessionId === b.sessionId && a.requestId === b.requestId && a.streamId === b.streamId;
}

/** A preflight freezes admission, never the work already accepted. */
export class AssistantWindowClose {
  private revision = 0;
  private preview?: AssistantClosePreviewV1;
  private confirmed = false;
  private inFlight?: Promise<Map<AssistantWindowClose, AssistantCloseResultV1>>;

  constructor(
    private readonly sessions: Map<string, AssistantWindowSession>,
    private readonly commitRelease: (session: AssistantWindowSession) => void,
    private readonly closed: () => void,
  ) {}

  get frozen() { return !!this.preview; }

  private active() {
    const active = [...this.sessions.values()].flatMap(session => session.active
      ? [{ ...session.active.ref, title: session.title.trim() || session.scope.entryId }] : []);
    const counts = new Map<string, number>();
    for (const { title } of active) counts.set(title, (counts.get(title) ?? 0) + 1);
    return active.map((item, index) => counts.get(item.title) === 1
      ? item : { ...item, title: item.title + ' (' + (index + 1) + ')' });
  }

  preflight(): AssistantClosePreviewV1 {
    this.preview ??= { closeId: randomUUID(), revision: ++this.revision, executions: this.active() };
    return structuredClone(this.preview);
  }

  async resolve(request: CloseCommand, timeoutMs: number): Promise<Resolution> {
    const results = await AssistantWindowClose.resolveAll([{ close: this, request }], timeoutMs);
    return results[0]!;
  }

  /** A single window and an application quit share one commit boundary. */
  static async resolveAll(
    commands: Command[],
    timeoutMs: number,
    checkWindows?: () => void,
  ): Promise<Resolution[]> {
    const op = commands[0]?.request.op;
    if (!op) return [];
    const plans = commands.map(({ close, request }): ClosePlan => {
      const preview = close.preview;
      requireWindow(request.op === op && preview && request.closeId === preview.closeId
        && request.revision === preview.revision, 'CLOSE_CHANGED');
      if (op === 'retry') requireWindow(close.confirmed, 'CLOSE_CHANGED');
      if (op === 'cancel') requireWindow(!close.inFlight, 'WINDOW_CLOSING');
      return { close, request, preview, results: [] };
    });
    if (op === 'cancel') return plans.map(({ close, preview }) => {
      close.reset();
      return { outcome: 'cancelled', closeId: preview.closeId, revision: preview.revision };
    });

    let changed = false;
    for (const { close, request, preview } of plans) {
      if (request.op === 'confirm' && (request.targets.length !== preview.executions.length
        || preview.executions.some(turn => !request.targets.some(target => sameTurn(turn, target))))) changed = true;
      if (close.active().some(turn => !preview.executions.some(target => sameTurn(turn, target)))) {
        close.reset();
        changed = true;
      }
    }
    if (changed) return plans.map(({ close }) => ({ outcome: 'reconfirm', preview: close.preflight() }));

    // A repeated confirmation may join this batch, but cannot combine two independent commits.
    let batch = plans[0]!.close.inFlight;
    requireWindow(plans.every(({ close }) => close.inFlight === batch), 'WINDOW_CLOSING');
    if (!batch) {
      batch = Promise.resolve().then(() => this.finish(plans, timeoutMs, checkWindows)).finally(() => {
        for (const { close } of plans) close.inFlight = undefined;
      });
      for (const { close } of plans) {
        close.confirmed = true;
        close.inFlight = batch;
      }
    }
    const receipts = await batch;
    return plans.map(({ close }) => receipts.get(close)!);
  }

  private reset(): void {
    this.preview = undefined;
    this.confirmed = false;
  }

  private async stop(item: AssistantTurnV1, timeoutMs: number): Promise<Results[number]> {
    const session = this.sessions.get(item.sessionId);
    const turn = session?.active;
    if (!turn) {
      const state = session?.records.get(item.requestId)?.execution.state;
      return { ...assistantTurnRef(item), state: state === 'stopped' || state === 'paused' ? 'stopped' : 'completed' };
    }
    requireWindow(sameTurn(item, turn.ref), 'CLOSE_CHANGED');
    const result = await turn.stop(timeoutMs);
    return result.saved
      ? { ...turn.ref, state: result.state === 'stopped' || result.state === 'paused' ? 'stopped' : 'completed' }
      : { ...turn.ref, state: result.state === 'save_failed' ? 'save_failed'
        : result.state === 'unknown' && result.code === 'STOP_FAILED' ? 'stop_failed' : 'unknown',
        code: 'code' in result ? result.code : 'STOP_TIMEOUT' };
  }

  private static async finish(plans: ClosePlan[], timeoutMs: number, checkWindows?: () => void) {
    await Promise.all(plans.map(async plan => {
      plan.results = await Promise.all(plan.preview.executions.map(item => plan.close.stop(item, timeoutMs)));
    }));

    let ready = plans.every(({ close, results }) =>
      !close.active().length && results.every(item => item.state === 'stopped' || item.state === 'completed'));
    if (ready) {
      const bindings = plans.flatMap(({ close, results }) =>
        [...close.sessions.values()].map(session => ({ session, results })));
      const prepared = await Promise.all(bindings.map(({ session }) =>
        within(session.prepareRelease().then(() => true, () => false), timeoutMs, () => false)));
      for (const [index, { session, results }] of bindings.entries()) {
        if (!prepared[index] || !session.canRelease()) {
          ready = false;
          results.push({ sessionId: session.id, state: 'release_failed', code: 'RELEASE_FAILED' });
        }
      }
    }

    // Recheck membership after the last await. Until here even a successful peer retains
    // its runtime, subscriptions, window credential and original selection.
    if (ready) checkWindows?.();
    const receipts = new Map<AssistantWindowClose, AssistantCloseResultV1>();
    for (const { close, preview: { closeId, revision }, results } of plans) {
      if (ready) {
        for (const session of close.sessions.values()) close.commitRelease(session);
        close.closed();
        receipts.set(close, { outcome: 'closed', closeId, revision });
      } else {
        receipts.set(close, { outcome: 'incomplete', closeId, revision, results });
      }
    }
    return receipts;
  }
}
