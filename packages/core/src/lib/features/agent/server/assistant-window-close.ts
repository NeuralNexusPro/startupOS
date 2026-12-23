import { randomUUID } from 'node:crypto';
import {
  assistantTurnRef, type AssistantClosePreviewV1, type AssistantCloseResultV1,
  type AssistantTurnV1, type AssistantWindowRequestV1,
} from '../../../integrations/pi-agent/assistant-window';
import { requireWindow, type AssistantWindowSession } from './assistant-window-session';
import { within } from './assistant-window-turn';

type CloseCommand = AssistantWindowRequestV1<'confirm' | 'retry' | 'cancel'>;
type Results = Extract<AssistantCloseResultV1, { outcome?: 'incomplete' }>['results'];

export function sameTurn(a: AssistantTurnV1, b: AssistantTurnV1): boolean {
  return a.sessionId === b.sessionId && a.requestId === b.requestId && a.streamId === b.streamId;
}

/** A preflight freezes admission, never the work already accepted. */
export class AssistantWindowClose {
  private revision = 0;
  private preview?: AssistantClosePreviewV1;
  private confirmed = false;
  private inFlight?: Promise<AssistantCloseResultV1>;
  private results = new Map<string, Results[number]>();

  constructor(
    private readonly sessions: Map<string, AssistantWindowSession>,
    private readonly release: (session: AssistantWindowSession) => Promise<void>,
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

  resolve(request: CloseCommand, timeoutMs: number) {
    const preview = this.preview;
    requireWindow(preview && request.closeId === preview.closeId && request.revision === preview.revision, 'CLOSE_CHANGED');
    if (request.op === 'cancel') {
      requireWindow(!this.inFlight, 'WINDOW_CLOSING');
      this.reset();
      return { outcome: 'cancelled' as const, closeId: preview.closeId, revision: preview.revision };
    }
    if (request.op === 'confirm') {
      const targets = request.targets;
      if (targets.length !== preview.executions.length
        || preview.executions.some(turn => !targets.some(target => sameTurn(turn, target)))) {
        return { outcome: 'reconfirm' as const, preview: this.preflight() };
      }
    } else requireWindow(this.confirmed, 'CLOSE_CHANGED');
    if (this.inFlight) return this.inFlight;
    if (this.active().some(turn => !preview.executions.some(target => sameTurn(turn, target)))) {
      this.reset();
      return { outcome: 'reconfirm' as const, preview: this.preflight() };
    }
    this.confirmed = true;
    this.inFlight = this.finish(preview, timeoutMs).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  private reset(): void {
    this.preview = undefined;
    this.confirmed = false;
    this.results.clear();
  }

  private async finish(preview: AssistantClosePreviewV1, timeoutMs: number): Promise<AssistantCloseResultV1> {
    const { closeId, revision } = preview;
    const incomplete = (): AssistantCloseResultV1 => ({
      outcome: 'incomplete', closeId, revision, results: [...this.results.values()],
    });
    await Promise.all(preview.executions.map(async item => {
      const turn = this.sessions.get(item.sessionId)?.active;
      const previous = this.results.get(item.sessionId);
      if (previous?.state === 'release_failed') return;
      if (!turn) {
        const state = this.sessions.get(item.sessionId)?.records.get(item.requestId)?.execution.state;
        if (!previous || previous.state === 'unknown' || previous.state === 'stopping') {
          this.results.set(item.sessionId, { ...assistantTurnRef(item),
            state: state === 'stopped' || state === 'paused' ? 'stopped' : 'completed' });
        }
        return;
      }
      requireWindow(sameTurn(item, turn.ref), 'CLOSE_CHANGED');
      const result = await turn.stop(timeoutMs);
      this.results.set(item.sessionId, result.saved
        ? { ...turn.ref, state: result.state === 'stopped' || result.state === 'paused' ? 'stopped' : 'completed' }
        : { ...turn.ref, state: result.state === 'save_failed' ? 'save_failed'
          : result.state === 'unknown' && result.code === 'STOP_FAILED' ? 'stop_failed' : 'unknown',
          code: 'code' in result ? result.code : 'STOP_TIMEOUT' });
    }));
    if (this.active().length) return incomplete();
    let failed = false;
    await Promise.all([...this.sessions.values()].map(async session => {
      const ok = await within(this.release(session).then(() => true, () => false), timeoutMs, () => false);
      if (!ok) {
        failed = true;
        this.results.set(session.id, { sessionId: session.id, state: 'release_failed', code: 'RELEASE_FAILED' });
      }
    }));
    if (failed || this.sessions.size) return incomplete();
    this.closed();
    return { outcome: 'closed', closeId, revision };
  }
}
