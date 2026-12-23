import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { assistantWindowService, type AssistantNativeHost } from '@originos/core/lib/features/agent/server';
import { launch } from '@originos/core/lib/features/services/launcher';
import { getUserAgent } from '@originos/core/lib/features/user-registry';
import {
  assistantWindowFailure, parseAssistantWindowRequest, type AssistantWindowResponseV1, type AssistantWindowScopeV1,
} from '@originos/core/lib/integrations/electron';
import { IPC_CHANNELS } from '../ipc-protocol';
import { confirmAssistantClose } from './assistant-window-close';
import { StreamEventBatcher } from './stream-event-batcher';

const assistantTypes = new Set(['agent', 'assistant', 'unknown']);

/** Only the home renderer creates ordinary assistant windows. Role/project dialogs use the same page. */
export function registeredAssistant(query: Record<string, string>): AssistantWindowScopeV1 | undefined {
  const id = query['agentId'];
  if (!id || query['windowType'] !== 'agent' || !assistantTypes.has(query['agentType'] ?? 'agent')
    || !assistantTypes.has(query['entryType'] ?? '') || query['entryId'] !== id || query['projectId'] !== id) return;
  const agent = getUserAgent(id);
  if (agent && assistantTypes.has(agent.agentType)) {
    return { entryType: 'agent', entryId: agent.id, projectId: agent.id };
  }
  return undefined;
}

export function isWindowSender(event: IpcMainInvokeEvent, window: BrowserWindow | null, url: string): boolean {
  const { sender, senderFrame } = event;
  return !!window && !window.isDestroyed() && sender === window.webContents && !sender.isDestroyed()
    && BrowserWindow.fromWebContents(sender) === window && !!senderFrame && senderFrame === sender.mainFrame
    && senderFrame.url === url;
}

interface Registration {
  window: BrowserWindow;
  url: string;
  host: AssistantNativeHost;
  lifetime: AbortController;
  closing?: 'renderer' | 'native' | 'approved';
}

/** A BrowserWindow ID is not a credential. Bind one document of one registered WebContents. */
export class AssistantWindowIpc {
  private readonly windows = new WeakSet<BrowserWindow>();
  private readonly registrations = new Map<WebContents, Registration>();
  private exiting = false;
  private exitApproved = false;

  constructor() {
    ipcMain.handle(IPC_CHANNELS.AGENT_SESSION_WINDOW, (event, input: unknown) =>
      this.invoke(event, input).catch(() => assistantWindowFailure('INTERNAL_ERROR', true)));
  }

  get quitting(): boolean { return this.exiting; }

  owns(window: BrowserWindow): boolean {
    return this.windows.has(window);
  }

  isSender(event: IpcMainInvokeEvent, window: BrowserWindow): boolean {
    const current = this.registrations.get(window.webContents);
    return !!current && isWindowSender(event, window, current.url);
  }

  attach(window: BrowserWindow, url: string, scope: AssistantWindowScopeV1): void {
    this.windows.add(window);
    const contents = window.webContents;
    const retire = () => {
      const current = this.registrations.get(contents);
      if (!current) return;
      this.registrations.delete(contents);
      current.lifetime.abort();
      if (current.closing !== 'approved' && !this.exitApproved) {
        void assistantWindowService.destroy(current.host).catch(() => console.warn('[IPC] Assistant cleanup failed'));
      }
    };
    contents.on('will-navigate', event => {
      if (event.url !== url) event.preventDefault();
    });
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) retire();
    });
    contents.on('did-navigate', (_event, location) => {
      if (location !== url || window.isDestroyed()) return;
      this.registrations.set(contents, {
        window, url, lifetime: new AbortController(),
        host: { kind: 'electron', nativeWindowId: window.id, instanceId: randomUUID(), scope },
      });
    });
    contents.on('render-process-gone', retire);
    contents.once('destroyed', retire);
    window.once('closed', retire);
    contents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key.toLowerCase() === 'w' && !input.alt && !input.shift
        && (process.platform === 'darwin' ? input.meta : input.control)) {
        event.preventDefault();
        if (!input.isAutoRepeat) window.close();
      }
    });
    window.on('close', event => {
      const current = this.registrations.get(contents);
      if (this.exitApproved || current?.closing === 'approved') return;
      if (!current && !this.exiting) return;
      event.preventDefault();
      if (this.exiting || !current || current.closing) return;
      current.closing = 'native';
      void confirmAssistantClose(window, current.host).then(approved => {
        if (this.registrations.get(contents) !== current || window.isDestroyed()) return;
        current.closing = approved ? 'approved' : undefined;
        if (approved) window.close();
      }).catch(() => { current.closing = undefined; });
    });
  }

  async confirmExit(parent?: BrowserWindow): Promise<boolean> {
    if (this.exitApproved) return true;
    const windows = [...this.registrations.values()];
    if (this.exiting || windows.some(item => item.closing && item.closing !== 'approved')) return false;
    this.exiting = true;
    try {
      this.exitApproved = await confirmAssistantClose(parent ?? windows[0]?.window);
      return this.exitApproved;
    } finally {
      if (!this.exitApproved) this.exiting = false;
    }
  }

  private async invoke(event: IpcMainInvokeEvent, input: unknown): Promise<AssistantWindowResponseV1> {
    const { sender, senderFrame } = event;
    const current = this.registrations.get(sender);
    if (!current || !senderFrame || !isWindowSender(event, current.window, current.url)) {
      return assistantWindowFailure('OWNERSHIP_MISMATCH');
    }
    const request = parseAssistantWindowRequest(input);
    if (!request) return assistantWindowFailure(input && typeof input === 'object' && 'version' in input
      && input.version !== 1 ? 'VERSION_MISMATCH' : 'INVALID_REQUEST');
    const closing = ['preflight', 'confirm', 'retry', 'cancel'].includes(request.op);
    if (current.closing === 'approved' || ((this.exiting || current.closing === 'native')
      && (closing || request.op === 'issue'))) return assistantWindowFailure('WINDOW_CLOSING');

    const live = () => this.registrations.get(sender) === current && !sender.isDestroyed()
      && !current.window.isDestroyed() && sender.mainFrame === senderFrame && senderFrame.url === current.url;
    let ended = false;
    const send = (channel: string, payload: unknown) => {
      // A delayed batch can race renderer teardown outside Core's callback.
      try {
        if (!ended && live()) senderFrame.send(channel, payload);
      } catch {
        ended = true;
      }
    };
    const batcher = request.op === 'send' ? new StreamEventBatcher({
      onFlush: events => send(IPC_CHANNELS.AGENT_EVENT, {
        version: 1, type: 'batch_events', windowId: request.window.windowId,
        sessionId: request.sessionId, streamId: request.streamId, requestId: request.requestId, events,
      }),
    }) : undefined;
    const onEnd = () => {
      batcher?.dispose();
      ended = true;
    };
    // Core enters preflight synchronously. Do not open a second native dialog over an in-app one.
    const checking = request.op === 'preflight' && !current.closing;
    if (checking) current.closing = 'renderer';
    try {
      const response = await assistantWindowService.handle(current.host, request, {
        launch,
        // Omitting a signal on task-watch selects Core's single replaceable native subscription.
        signal: request.op === 'send' ? current.lifetime.signal : undefined,
        onEnd,
        onEvent: item => {
          if (ended || request.op !== 'send' || item.windowId !== request.window.windowId
            || item.sessionId !== request.sessionId || item.requestId !== request.requestId
            || item.streamId !== request.streamId) return;
          if (item.type === 'text_delta') batcher?.push({ type: item.type, data: item.data });
          else {
            batcher?.flush();
            send(IPC_CHANNELS.AGENT_EVENT, item);
          }
        },
        onTask: item => {
          if (request.op === 'task-watch' && item.windowId === request.window.windowId
            && item.sessionId === request.sessionId && item.snapshot.sessionId === request.sessionId) {
            send(IPC_CHANNELS.AGENT_TASK_EVENT, item);
          }
        },
      });
      if (!live()) return assistantWindowFailure('WINDOW_EXPIRED');
      if (!response.success) {
        onEnd();
        if (checking) current.closing = undefined;
      } else if (response.op === 'cancel') current.closing = undefined;
      else if ((response.op === 'confirm' || response.op === 'retry') && response.data.outcome === 'closed') {
        current.closing = 'approved';
      }
      return response;
    } catch {
      onEnd();
      if (checking) current.closing = undefined;
      return assistantWindowFailure('INTERNAL_ERROR', true);
    }
  }
}
