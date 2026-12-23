import { assistantWindowService, type AssistantWindowHost } from '@originos/core/lib/features/agent/server';
import { launch } from '@originos/core/lib/features/services/launcher';
import {
  assistantWindowFailure, type AssistantStreamEventV1, type AssistantTaskEventV1,
  type AssistantWindowRequestV1,
} from '@originos/core/lib/integrations/electron';

export function streamWindow(host: AssistantWindowHost, input: AssistantWindowRequestV1<'send' | 'task-watch'>,
  request: Request): Response {
  const connection = new AbortController();
  const encoder = new TextEncoder();
  let cancel: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller): void {
      let pending: (AssistantStreamEventV1 | AssistantTaskEventV1)[] | undefined = [];
      let ended = false;
      let closed = false;
      const close = (cancelled = false): void => {
        if (closed) { return; }
        closed = true;
        // Node's Request owns the controller that forwards a socket abort.
        // Retain the request (not just its signal) until this stream is done.
        request.signal.removeEventListener('abort', disconnect);
        if (!cancelled) { controller.close(); }
        // Only this stream owns the signal. Core binds it to the original turn
        // or to the watcher subscription, never to the foreground selection.
        if (!ended) { connection.abort(); }
      };
      const disconnect = (): void => close();
      cancel = (): void => close(true);
      request.signal.addEventListener('abort', disconnect, { once: true });
      if (request.signal.aborted) { return disconnect(); }

      const write = (value: unknown): void => {
        if (!closed) { controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`)); }
      };
      const event = (value: AssistantStreamEventV1 | AssistantTaskEventV1): void => {
        if (closed || ended) { return; }
        if (pending) { pending.push(value); }
        else { write(value); }
      };
      const onEnd = (): void => {
        ended = true;
        // Replays and image validation may finish before handle returns.
        if (!pending) { close(); }
      };
      const invoke = async (): Promise<void> => {
        const receipt = await assistantWindowService.handle(host, input, {
          launch, signal: connection.signal, onEnd,
          ...(input.op === 'send' ? { onEvent: event } : { onTask: event }),
        });
        if (closed) { return; }
        write(receipt);
        const early = pending;
        pending = undefined;
        if (!receipt.success) { return onEnd(); }
        for (const item of early ?? []) { write(item); }
        if (ended) { close(); }
      };
      void invoke().catch(() => {
        if (pending) { write(assistantWindowFailure('INTERNAL_ERROR', true)); }
        close();
      });
    },
    cancel(): void { cancel(); },
  });
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  } });
}
