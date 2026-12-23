import { requestAssistantWindow } from '../../electron/services/assistant-window';
import {
  assistantTurnRef, type AssistantClosePreviewV1, type AssistantCloseResultV1, type AssistantWindowIdentityV1,
} from '../assistant-window';
import { command, createAssistantWindowState, failure, type AssistantCloseState, type AssistantWindowStore } from './assistant-window-state';

type Incomplete = NonNullable<AssistantCloseState['incomplete']>;

/** Only the host decides whether the confirmed execution set is still current. */
export class AssistantWindowClose {
  private checking?: Promise<AssistantClosePreviewV1 | null>;
  private confirming?: Promise<AssistantCloseResultV1 | null>;
  private cancelling?: Promise<boolean>;
  private disposed = false;

  constructor(
    private readonly store: AssistantWindowStore,
    private readonly authorize: () => Promise<AssistantWindowIdentityV1 | null>,
    private readonly verifyPreview: (preview: AssistantClosePreviewV1) => Promise<boolean>,
    private readonly reconcile: (result: Incomplete) => void,
    private readonly release: () => void,
  ) {}

  private get state(): AssistantCloseState {
    return this.store.getState().close;
  }

  private update(patch: Partial<AssistantCloseState>): void {
    if (!this.disposed) this.store.setState({ close: { ...this.state, ...patch } });
  }

  preflight(): Promise<AssistantClosePreviewV1 | null> {
    if (this.checking) return this.checking;
    if (this.disposed || this.confirming || this.cancelling || this.state.phase === 'closed') return Promise.resolve(null);
    if (this.state.preview && this.state.phase !== 'failed') return Promise.resolve(this.state.preview);
    this.checking = this.check().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async check(): Promise<AssistantClosePreviewV1 | null> {
    this.update({ phase: 'checking', error: null });
    const owner = await this.authorize();
    if (!owner || this.disposed) {
      this.update({ phase: 'failed', error: this.store.getState().operationError ?? failure('UNAVAILABLE') });
      return null;
    }
    const result = await requestAssistantWindow({ ...command(owner), op: 'preflight' });
    if (this.disposed) return null;
    if (result.success === false) {
      this.update({ phase: 'failed', error: result.error });
      return null;
    }
    if (!await this.verifyPreview(result.data)) {
      this.update({ phase: 'failed', preview: result.data, error: failure('CLOSE_CHANGED') });
      return null;
    }
    if (this.disposed) return null;
    this.update({ phase: 'preview', preview: result.data });
    return result.data;
  }

  confirm(retry = false): Promise<AssistantCloseResultV1 | null> {
    if (this.confirming) return this.confirming;
    const { phase, preview } = this.state;
    if (this.disposed || !preview || (retry ? phase !== 'incomplete' : phase !== 'preview')) return Promise.resolve(null);
    this.confirming = this.finish(preview, retry).finally(() => { this.confirming = undefined; });
    return this.confirming;
  }

  private async finish(preview: AssistantClosePreviewV1, retry: boolean): Promise<AssistantCloseResultV1 | null> {
    this.update({ phase: 'confirming', error: null });
    const owner = await this.authorize();
    if (this.disposed || !owner) return null;
    const { closeId, revision, executions } = preview;
    const base = { ...command(owner), closeId, revision };
    const result = await requestAssistantWindow(retry
      ? { ...base, op: 'retry' }
      : { ...base, op: 'confirm', targets: executions.map(assistantTurnRef) });
    if (this.disposed) return null;
    if (result.success === false) {
      this.update({ phase: 'incomplete', error: result.error });
      return null;
    }
    const receipt = result.data;
    switch (receipt.outcome) {
      case 'reconfirm':
        this.update({ phase: 'preview', preview: receipt.preview, incomplete: null });
        break;
      case 'incomplete':
        this.reconcile(receipt);
        this.update({ phase: 'incomplete', incomplete: receipt });
        break;
      case 'closed':
        this.release();
        this.update({ phase: 'closed', incomplete: null });
        break;
    }
    return receipt;
  }

  cancel(): Promise<boolean> {
    if (this.cancelling) return this.cancelling;
    if (this.disposed || this.checking || this.confirming || this.state.phase === 'closed') return Promise.resolve(false);
    this.cancelling = this.unlock().finally(() => { this.cancelling = undefined; });
    return this.cancelling;
  }

  private async unlock(): Promise<boolean> {
    const { preview, phase } = this.state;
    if (preview) {
      this.update({ phase: 'cancelling' });
      const owner = await this.authorize();
      if (!owner || this.disposed) return false;
      const { closeId, revision } = preview;
      const result = await requestAssistantWindow({ ...command(owner), op: 'cancel', closeId, revision });
      if (this.disposed) return false;
      if (result.success === false) {
        this.update({ phase, error: result.error });
        return false;
      }
    }
    this.update(createAssistantWindowState().close);
    return true;
  }

  dispose(): void {
    this.disposed = true;
  }
}
