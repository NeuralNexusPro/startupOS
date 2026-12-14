import type { ChannelReplyFile } from '../../../lib/integrations/pi-agent/channel-file-reply';
export type { ChannelReplyFile } from '../../../lib/integrations/pi-agent/channel-file-reply';
import type { JsonValue, PerceptionEventV1, PerceptionSource } from '../protocol/types';

export const PERCEPTION_PLUGIN_HOST_API_VERSION = '1.0' as const;

export type PerceptionPluginTransport = 'poll' | 'webhook' | 'stream';
export type PerceptionPluginCapability =
  | 'inbound-events'
  | 'outbound-reply'
  | 'outbound-notification'
  | 'outbound-files'
  | 'callback-handshake'
  | 'encrypted-payload'
  | 'attachments'
  | 'office-capabilities';
export type PerceptionPluginPermission =
  | 'credentials'
  | 'events'
  | 'network'
  | 'schedule'
  | 'state'
  | 'health'
  | 'audit'
  | 'replies'
  | 'notifications'
  | 'attachments'
  | 'office-capabilities';

export type PluginConfigurationFieldType = 'text' | 'password' | 'number' | 'boolean' | 'select';

export interface PluginConfigurationOption {
  value: string;
  label: string;
}

export interface PluginConfigurationField {
  key: string;
  type: PluginConfigurationFieldType;
  label: string;
  required?: boolean;
  sensitive?: boolean;
  help?: string;
  defaultValue?: JsonValue;
  options?: readonly PluginConfigurationOption[];
  min?: number;
  max?: number;
}

export interface PluginConfigurationSchema {
  version: '1.0';
  fields: readonly PluginConfigurationField[];
}

export interface PerceptionPluginManifest {
  id: string;
  name: string;
  version: string;
  hostApi: typeof PERCEPTION_PLUGIN_HOST_API_VERSION;
  entry: string;
  source: PerceptionSource;
  transport: PerceptionPluginTransport;
  capabilities: readonly PerceptionPluginCapability[];
  permissions: readonly PerceptionPluginPermission[];
  configurationSchema: PluginConfigurationSchema;
}

export interface PluginCredentialPort {
  bind(connectorId: string, name: string, secret: string): Promise<string>;
  resolve(connectorId: string, secretRef: string): Promise<string>;
  remove(connectorId: string, secretRef: string): Promise<void>;
}

export interface PluginEventPort {
  submit(event: PerceptionEventV1, options?: { onAccepted?: () => void | Promise<void> }): Promise<PluginEventDispatchResult[]>;
}

export interface PluginEventDispatchResult {
  status: 'denied' | 'duplicate' | 'dispatched' | 'failed' | 'pending' | 'ignored';
  responseText?: string;
  responseTexts?: string[];
}

export interface PluginNetworkRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Readonly<Record<string, string>>;
  body?: string;
}

export interface PluginNetworkResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
}

export interface PluginNetworkPort {
  request(input: PluginNetworkRequest): Promise<PluginNetworkResponse>;
}

export interface PluginSchedulePort {
  every(key: string, intervalMs: number, task: () => Promise<void>): void;
  cancel(key: string): void;
}
export interface PluginStatePort {
  read(key: string): Promise<JsonValue | undefined>;
  write(key: string, value: JsonValue): Promise<void>;
  remove(key: string): Promise<void>;
}

export type PluginHealthStatus = 'healthy' | 'degraded' | 'disconnected' | 'disabled';

export interface PluginHealthReport {
  pluginId?: string;
  connectorId?: string;
  status: PluginHealthStatus;
  safeCode?: string;
  detail?: JsonValue;
}

export interface PluginHealthPort {
  report(health: PluginHealthReport): Promise<void>;
}

export interface PluginAuditPort {
  record(action: string, detail?: JsonValue): Promise<void>;
}

export interface PluginReplyPort {
  register(replyHandle: string, deliver: (event: PluginReplyEvent) => Promise<PluginReplyReceipt>, options?: { supportsFiles?: boolean }): () => void;
}

export interface PluginAttachmentPort {
  store(connectorId: string, file: { fileName: string; bytes: Uint8Array }): Promise<string>;
}

export type PluginReplyEvent =
  | { type: 'file'; file: ChannelReplyFile; signal?: AbortSignal }
  | { type: 'accepted'; sessionId: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'assistant_message'; content: string }
  | { type: 'tool_status'; label: string; state: 'running' | 'completed' | 'failed' }
  | { type: 'hitl_request'; requestId: string; summary: string }
  | { type: 'completed'; resultRef: string }
  | { type: 'cancelled' }
  | { type: 'failed'; safeCode: string };

export interface PluginReplyReceipt {
  messageId: string;
  connectorId: string;
  status: 'delivered' | 'retrying' | 'failed' | 'expired';
  attempt: number;
  deliveredAt?: string;
  safeCode?: string;
}

/** Proactive delivery has an explicit recipient; it never reuses an inbound reply handle. */
export interface PluginNotificationRequest {
  id: string;
  recipientId: string;
  summary: string;
  boardUrl: string;
}

export interface PluginNotificationReceipt {
  notificationId: string;
  connectorId: string;
  status: 'delivered' | 'failed';
  deliveredAt?: string;
  safeCode?: string;
}

export interface PerceptionPluginHostPorts {
  log?: import('./logging').PluginLogSink;
  credentials: PluginCredentialPort;
  events: PluginEventPort;
  network: PluginNetworkPort;
  schedule: PluginSchedulePort;
  state: PluginStatePort;
  health: PluginHealthPort;
  audit: PluginAuditPort;
  replies?: PluginReplyPort;
  attachments?: PluginAttachmentPort;
}

export type PerceptionPluginRuntimePorts = Partial<Omit<PerceptionPluginHostPorts, 'log'>> & { log?: import('./logging').PluginLogPort };

export interface PerceptionPluginRuntimeContext {
  pluginId: string;
  connectorId: string;
  settings: Readonly<Record<string, JsonValue>>;
  ports: Readonly<PerceptionPluginRuntimePorts>;
  /** Host-owned, connector-scoped directory for an office CLI's local authorization. */
  officeAuthDir?: string;
}

export interface PerceptionPluginProvisionContext extends PerceptionPluginRuntimeContext {
  secrets: Readonly<Record<string, string>>;
}

export interface PerceptionPluginProvisionResult {
  settings?: Readonly<Record<string, JsonValue>>;
  secretRefs?: Readonly<Record<string, string>>;
}

/** Input delivered by the webhook gateway to a webhook-capable plugin. */
export interface PerceptionPluginWebhookRequest {
  payload: JsonValue;
  headers: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string>>;
  receivedAt: string;
  rawBody?: string;
}

export interface PerceptionPluginWebhookResult {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: JsonValue | string;
}

export interface PerceptionPlugin {
  readonly manifest: PerceptionPluginManifest;
  readonly officeCapabilities?: import('./capabilities').PluginCapabilityProvider;
  provision?(context: PerceptionPluginProvisionContext): Promise<PerceptionPluginProvisionResult>;
  handleWebhook?(context: PerceptionPluginRuntimeContext, request: PerceptionPluginWebhookRequest): Promise<PerceptionPluginWebhookResult>;
  start(context: PerceptionPluginRuntimeContext): Promise<void>;
  stop(context: PerceptionPluginRuntimeContext): Promise<void>;
  health?(context: PerceptionPluginRuntimeContext): Promise<PluginHealthReport>;
  deliverNotification?(context: PerceptionPluginRuntimeContext, request: PluginNotificationRequest): Promise<PluginNotificationReceipt>;
}

export interface PerceptionPluginCatalogEntry {
  plugin: PerceptionPlugin;
  approvedPermissions: readonly PerceptionPluginPermission[];
}

export type PerceptionPluginLifecycleState = 'registered' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface PerceptionPluginInstanceStatus {
  pluginId: string;
  connectorId: string;
  state: PerceptionPluginLifecycleState;
  safeCode?: string;
}
