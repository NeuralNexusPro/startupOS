import type { AgentMessage } from '@originos/pi-agent-adapter';
import type {
  Api,
  AssistantMessage,
  Model,
} from '@originos/pi-agent-adapter/ai';
import { encodeCommunicationUserMessage, type CommunicationSource } from '../../../shared/cognitive';
import { hasToolFailureStatus } from './tool-event-status';

export interface PersistedRuntimeMessage {
  id?: string;
  role: 'user' | 'assistant' | 'system' | 'tool' | 'toolResult';
  content: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
  toolCallId?: unknown;
  toolName?: unknown;
  isError?: boolean;
  details?: unknown;
  runtimeTermination?: unknown;
}

export type RestorableRuntimeApi =
  | 'anthropic-messages'
  | 'openai-completions'
  | 'google'
  | 'azure-openai-responses';

function isRestorableRuntimeApi(api: Api): api is RestorableRuntimeApi {
  return api === 'anthropic-messages'
    || api === 'openai-completions'
    || api === 'google'
    || api === 'azure-openai-responses';
}

export function toRestorableRuntimeModel(
  model: Model<Api>,
): Model<RestorableRuntimeApi> {
  if (!isRestorableRuntimeApi(model.api)) {
    throw new Error(`不支持恢复消息的 Runtime API: ${model.api}`);
  }

  return {
    ...model,
    api: model.api,
  };
}

function createRestoredUsage(): AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

export function mapPersistedMessagesForRuntime(
  messages: readonly PersistedRuntimeMessage[],
  model: Model<RestorableRuntimeApi>,
  sessionId?: string,
): AgentMessage[] {
  return messages.flatMap((message): AgentMessage[] => {
    if (message.role === 'system' || message.metadata?.['presentationReceipt'] === true) {
      return [];
    }
    if (message.role === 'user') {
      const source = persistedCommunicationSource(message, sessionId);
      return [{
        role: 'user',
        content: source
          ? encodeCommunicationUserMessage(message.content, source, attachmentRefs(message.metadata))
          : message.content,
        ...(message.metadata ? { metadata: message.metadata } : {}),
        timestamp: message.timestamp,
      }];
    }
    if (message.role === 'assistant') {
      const metadata = assistantVisibility(message.metadata);
      return [{
        role: 'assistant',
        content: [{ type: 'text', text: message.content }],
        ...(metadata ? { metadata } : {}),
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: createRestoredUsage(),
        stopReason: 'stop',
        timestamp: message.timestamp,
      }];
    }

    const label = message.role === 'toolResult' ? 'Tool result' : 'Tool output';
    const termination = persistedToolTermination(message);
    const restoredToolMessage = {
      role: 'user' as const,
      content: `[${label} from restored history]\n${message.content}`,
      timestamp: message.timestamp,
      runtimeRestoredToolResult: true,
      ...(hasToolFailureStatus(message) ? { isError: true } : {}),
      ...(typeof message.toolName === 'string' ? { toolName: message.toolName } : {}),
      ...(typeof message.toolCallId === 'string' ? { toolCallId: message.toolCallId } : {}),
      ...(message.id ? { restoredMessageId: message.id } : {}),
      ...(termination ? { runtimeTermination: termination } : {}),
    };
    return [restoredToolMessage];
  });
}

// Compaction needs visibility flags, but other stored assistant metadata is private.
function assistantVisibility(metadata?: Record<string, unknown>) {
  if (!metadata) return undefined;
  const flags: Record<string, true | 'internal'> = {};
  for (const key of ['internal', 'hidden', 'recoveryOnly']) {
    if (metadata[key] === true) flags[key] = true;
  }
  if (metadata['visibility'] === 'internal') flags['visibility'] = 'internal';
  return Object.keys(flags).length ? flags : undefined;
}

/** Preserve control metadata, never parse a tool body or user text as control. */
function persistedToolTermination(message: PersistedRuntimeMessage): Record<string, unknown> | undefined {
  if (message.role !== 'toolResult'
    || typeof message.toolCallId !== 'string' || !message.toolCallId
    || typeof message.toolName !== 'string' || !message.toolName) return undefined;
  const details = message.details && typeof message.details === 'object' && !Array.isArray(message.details)
    ? message.details as Record<string, unknown> : undefined;
  const reasons = new Set(['tool_requested_stop', 'repeated_preparation_failure', 'unchanged_tool_outcome', 'batch_cancelled']);
  for (const value of [message.runtimeTermination, details?.['runtimeTermination']]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const control = value as Record<string, unknown>;
    if (!['schema', 'version', 'reason', 'toolCallId', 'toolName'].every((key) => Object.prototype.hasOwnProperty.call(control, key))
      || control['schema'] !== 'originos-tool-termination-v1' || control['version'] !== 1
      || typeof control['reason'] !== 'string' || !reasons.has(control['reason'])
      || control['toolCallId'] !== message.toolCallId || control['toolName'] !== message.toolName
      || (control['observations'] !== undefined && (typeof control['observations'] !== 'number'
        || !Number.isSafeInteger(control['observations']) || control['observations'] <= 0))) continue;
    return {
      schema: control['schema'], version: 1, reason: control['reason'],
      toolCallId: message.toolCallId, toolName: message.toolName,
      ...(control['observations'] !== undefined ? { observations: control['observations'] } : {}),
    };
  }
  return undefined;
}

function persistedCommunicationSource(message: PersistedRuntimeMessage, sessionId?: string): CommunicationSource | undefined {
  if (!sessionId) return undefined;
  const channel = message.metadata?.['channel'];
  if (!channel || typeof channel !== 'object' || Array.isArray(channel)) return undefined;
  const value = channel as Record<string, unknown>;
  const origin = stringField(value, 'origin');
  if (!origin) return undefined;
  const conversationKind = value['conversationKind'];
  return {
    origin,
    connectorId: stringField(value, 'connectorId'),
    conversationKind: conversationKind === 'direct' || conversationKind === 'group' || conversationKind === 'thread' ? conversationKind : undefined,
    conversationId: stringField(value, 'conversationId'),
    actorId: stringField(value, 'actorId'),
    actorDisplayName: stringField(value, 'actorDisplayName'),
    sessionId,
    messageId: stringField(value, 'id') ?? message.id,
    observedAt: stringField(value, 'occurredAt') ?? stringField(value, 'receivedAt'),
  };
}

function attachmentRefs(metadata?: Record<string, unknown>): string[] {
  const refs = metadata?.['attachmentRefs'];
  return Array.isArray(refs) ? refs.filter((value): value is string => typeof value === 'string') : [];
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  return typeof value[key] === 'string' && value[key].length > 0 ? value[key] : undefined;
}
