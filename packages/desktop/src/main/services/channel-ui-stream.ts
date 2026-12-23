import type { ChatFileReference, ChatImageReference } from '@originos/core/types/chat-image';
import { randomUUID } from 'node:crypto';
import type { AgentSession } from '@originos/core/types';
import type { AgentTokenUsage } from '@originos/core/types';
import type {
  AgentOutputEvent,
  ChannelFlowMessageIngress,
  ChannelRuntimeTarget,
} from '@originos/core/modules/channel-runtime';
import {
  getVisibleStreamDelta,
  reconcileFinalStreamContent,
} from '@originos/core/lib/integrations/pi-agent/stream-dedupe';
import { StreamEventBatcher } from './stream-event-batcher';

interface UiChannelStreamRequest {
  ingress: ChannelFlowMessageIngress;
  session: AgentSession;
  content: string;
  images?: ChatImageReference[];
  chatFiles?: ChatFileReference[];
  streamId?: string;
  send(payload: Record<string, unknown>): void;
  onToolResult?(event: Extract<AgentOutputEvent, { type: 'tool_result' }>): Promise<void> | void;
}

export function toUiChannelTarget(session: AgentSession): ChannelRuntimeTarget {
  const entryType = session.projectContext.entryType
    ?? (session.agentType === 'assistant' ? 'agent' : session.agentType);
  const projectId = session.projectContext.projectId;
  const entryId = session.projectContext.entryId
    ?? (entryType === 'skill' && projectId.startsWith('skill-') ? projectId.slice('skill-'.length) : projectId);
  if (entryType === 'role-agent') return { kind: 'role-agent', id: entryId };
  if (entryType === 'agent') return { kind: 'agent', id: entryId };
  if (entryType === 'skill') {
    return { kind: 'skill', id: entryId, ownership: { mode: 'ephemeral' } };
  }
  return {
    kind: 'project-agent',
    id: session.projectContext.projectId,
    projectId: session.projectContext.projectId,
  };
}

export async function runUiChannelStream(request: UiChannelStreamRequest): Promise<void> {
  const { session, streamId, send } = request;
  const sendPayload = (type: string, data: unknown): void => send({
    type,
    sessionId: session.sessionId,
    streamId,
    data,
  });
  const batcher = new StreamEventBatcher({
    onFlush: (events) => send({
      type: 'batch_events',
      sessionId: session.sessionId,
      streamId,
      events,
    }),
  });
  let assistantContent = '';
  let usage: AgentTokenUsage | undefined;
  let failed = false;
  let terminalSent = false;

  const emit = async (event: AgentOutputEvent): Promise<void> => {
    switch (event.type) {
      case 'accepted':
        return;
      case 'text_delta': {
        const merged = getVisibleStreamDelta(assistantContent, event.delta);
        assistantContent = merged.content;
        if (merged.delta) batcher.push({ type: 'text_delta', data: { delta: merged.delta } });
        return;
      }
      case 'tool_status':
        batcher.flush();
        if (event.state === 'running') sendPayload('tool_start', {
          toolName: event.label,
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          ...(event.args === undefined ? {} : { args: event.args }),
        });
        return;
      case 'tool_result':
        batcher.flush();
        await request.onToolResult?.(event);
        sendPayload('tool_end', {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        });
        return;
      case 'hitl_request':
        batcher.flush();
        sendPayload('hitl_request', { requestId: event.requestId, summary: event.summary });
        return;
      case 'artifact_changed':
        batcher.flush();
        sendPayload('artifact_changed', {
          filename: event.filename,
          filePath: event.filePath,
          artifactType: event.artifactType,
        });
        return;
      case 'assistant_message':
        assistantContent = reconcileFinalStreamContent(assistantContent, event.content);
        usage = event.usage;
        batcher.flush();
        sendPayload('assistant_message', { content: assistantContent, isStreaming: false });
        return;
      case 'failed':
        failed = true;
        batcher.flush();
        sendPayload('error', { ...(event.message ? { code: event.safeCode } : {}), message: event.message ?? event.safeCode });
        sendPayload('agent_error', { ...(event.message ? { code: event.safeCode } : {}), message: event.message ?? event.safeCode });
        return;
      case 'cancelled':
        failed = true;
        batcher.flush();
        sendPayload('error', { message: 'CHANNEL_RUNTIME_CANCELLED' });
        return;
      case 'completed':
        return;
    }
  };

  try {
    const packets = request.ingress.sendPackets({
      message: {
        protocolVersion: '1.0',
        id: randomUUID(),
        origin: 'originos-ui',
        connectorId: 'desktop',
        conversationId: session.sessionId,
        actorId: session.projectContext.userId ?? 'local-user',
        content: {
          text: request.content,
          ...(request.images?.length ? { images: request.images } : {}),
          ...(request.chatFiles && { chatFiles: request.chatFiles }),
        },
        receivedAt: new Date().toISOString(),
      },
      target: toUiChannelTarget(session),
      sessionId: session.sessionId,
      sessionProjectId: session.projectContext.projectId,
    });
    for await (const packet of packets) await emit(packet.payload);
  } catch {
    failed = true;
    sendPayload('error', { message: 'CHANNEL_RUNTIME_FAILED' });
    sendPayload('agent_error', { message: 'CHANNEL_RUNTIME_FAILED' });
  } finally {
    batcher.dispose();
    if (!terminalSent) {
      terminalSent = true;
      sendPayload('done', { content: assistantContent, failed, ...(usage ? { usage } : {}) });
    }
  }
}
