import { getElectronBridge, isElectron } from '../env';
import {
  ASSISTANT_WINDOW_VERSION,
  assistantWindowFailure,
  parseAssistantWindowDetach,
  parseAssistantWindowRequest,
  readAssistantStreamFrame,
  readAssistantTaskEvent,
  readAssistantWindowResponse,
  type AssistantStreamEventV1,
  type AssistantTaskEventV1,
  type AssistantWindowFailureV1,
  type AssistantWindowIdentityV1,
  type AssistantWindowOperation,
  type AssistantWindowRequestV1,
  type AssistantWindowResponseV1,
} from '../../pi-agent/assistant-window';

export const ASSISTANT_WINDOW_ENDPOINT = '/api/agent/sessions/window';

/** Best effort during Web document teardown. Normal closes still require preflight and confirmation. */
export function detachAssistantWindowDocument(identity: AssistantWindowIdentityV1): void {
  try {
    if (typeof window === 'undefined' || isElectron()) return;
    const body = parseAssistantWindowDetach({ version: ASSISTANT_WINDOW_VERSION, window: identity });
    if (!body) return;
    void fetch(ASSISTANT_WINDOW_ENDPOINT, {
      method: 'DELETE',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => undefined);
  } catch {
    // A closing document may no longer be able to start a request.
  }
}

type StreamRequest = AssistantWindowRequestV1<'send' | 'task-watch'>;
type ControlRequest = AssistantWindowRequestV1<Exclude<AssistantWindowOperation, StreamRequest['op']>>;

function post(request: AssistantWindowRequestV1, signal?: AbortSignal): Promise<Response> {
  const stream = request.op === 'send' || request.op === 'task-watch';
  return fetch(ASSISTANT_WINDOW_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify(request),
    signal,
    cache: 'no-store',
    redirect: 'error',
  });
}

async function readJson<R extends AssistantWindowRequestV1>(
  request: R, response: Response,
): Promise<AssistantWindowResponseV1<R['op']>> {
  const body: unknown = await response.json().catch(() => null);
  const result = readAssistantWindowResponse(request, body);
  if (!response.ok && result.success) return assistantWindowFailure('INVALID_RESPONSE');
  return result;
}

function invalidRequest(request: AssistantWindowRequestV1): AssistantWindowFailureV1 {
  return assistantWindowFailure(request.version === ASSISTANT_WINDOW_VERSION ? 'INVALID_REQUEST' : 'VERSION_MISMATCH');
}

/** No fallback to the legacy project/session endpoints, including /api/agent/abort. */
export async function requestAssistantWindow<R extends ControlRequest>(
  input: R,
): Promise<AssistantWindowResponseV1<R['op']>> {
  const request = parseAssistantWindowRequest(input) as R | null;
  if (!request) return invalidRequest(input);
  try {
    if (isElectron()) {
      const bridge = getElectronBridge().assistantWindow;
      if (!bridge) return assistantWindowFailure('UNAVAILABLE');
      return readAssistantWindowResponse(request, await bridge.invoke(request));
    }
    return await readJson(request, await post(request));
  } catch {
    return assistantWindowFailure('DISCONNECTED');
  }
}

/** First SSE data frame = invoke response. Later data frames = IPC event envelopes. */
async function* readFrames(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        if (data) yield JSON.parse(data);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface AssistantStreamHandlers<T> {
  /** Keep alive across selection changes. Disposing a Web stream disconnects that execution. */
  signal: AbortSignal;
  onEvent(event: T): void;
  /** Query status for the original target. Do not resubmit. */
  onDisconnect(failure: AssistantWindowFailureV1): void;
}

async function openStream<R extends StreamRequest, T>(
  input: R,
  handlers: AssistantStreamHandlers<T>,
  decode: (request: R, value: unknown) => T[],
  terminal: (event: T) => boolean,
): Promise<AssistantWindowResponseV1<R['op']>> {
  const request = parseAssistantWindowRequest(input) as R | null;
  if (!request) return invalidRequest(input);
  const { signal } = handlers;
  if (signal.aborted) return assistantWindowFailure('DISCONNECTED');

  let release: (() => void) | undefined;
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', dispose);
    release?.();
  };
  const dispatch = (events: T[]) => {
    for (const event of events) {
      if (closed) break;
      if (terminal(event)) dispose();
      handlers.onEvent(event);
    }
  };
  const disconnect = () => {
    if (closed) return;
    dispose();
    handlers.onDisconnect(assistantWindowFailure('DISCONNECTED'));
  };
  signal.addEventListener('abort', dispose, { once: true });

  try {
    let result: AssistantWindowResponseV1<R['op']>;
    let pending: T[] | undefined = [];
    let frames: AsyncGenerator<unknown> | undefined;
    if (isElectron()) {
      const bridge = getElectronBridge().assistantWindow;
      if (!bridge) {
        dispose();
        return assistantWindowFailure('UNAVAILABLE');
      }
      // Subscribe before invoking, but don't deliver even an early event until authorization succeeds.
      const receive = (value: unknown) => {
        if (closed) return;
        const events = decode(request, value);
        if (pending) pending.push(...events);
        else dispatch(events);
      };
      release = request.op === 'send' ? bridge.onEvent(receive) : bridge.onTask(receive);
      result = readAssistantWindowResponse(request, await bridge.invoke(request));
    } else {
      const response = await post(request, signal);
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
        dispose();
        const rejection = await readJson(request, response);
        return rejection.success ? assistantWindowFailure('INVALID_RESPONSE') : rejection;
      }
      if (closed) {
        await response.body.cancel().catch(() => undefined);
        return assistantWindowFailure('DISCONNECTED');
      }
      const reader = response.body.getReader();
      frames = readFrames(reader);
      release = () => {
        // Returning a generator alone cannot interrupt a pending reader.read().
        void reader.cancel().catch(() => undefined);
        void frames?.return(undefined).catch(() => undefined);
      };
      const first = await frames.next();
      result = first.done ? assistantWindowFailure('DISCONNECTED') : readAssistantWindowResponse(request, first.value);
    }
    if (closed || !result.success || ('saved' in result.data && (result.data.saved || result.data.state === 'save_failed'))) {
      dispose();
      return result;
    }
    const early = pending;
    pending = undefined;
    dispatch(early);
    if (frames) {
      const consume = async (source: AsyncGenerator<unknown>) => {
        for await (const frame of source) {
          dispatch(decode(request, frame));
          if (closed) return;
        }
      };
      void consume(frames).then(disconnect, disconnect);
    }
    return result;
  } catch {
    dispose();
    return assistantWindowFailure('DISCONNECTED');
  }
}

export function sendAssistantWindowStream(
  request: AssistantWindowRequestV1<'send'>, handlers: AssistantStreamHandlers<AssistantStreamEventV1>,
): Promise<AssistantWindowResponseV1<'send'>> {
  return openStream(request, handlers, readAssistantStreamFrame, event => event.type === 'settled');
}

export function watchAssistantWindowTask(
  request: AssistantWindowRequestV1<'task-watch'>, handlers: AssistantStreamHandlers<AssistantTaskEventV1>,
): Promise<AssistantWindowResponseV1<'task-watch'>> {
  return openStream(request, handlers, (target, value) => {
    const event = readAssistantTaskEvent(target, value);
    return event ? [event] : [];
  }, () => false);
}
