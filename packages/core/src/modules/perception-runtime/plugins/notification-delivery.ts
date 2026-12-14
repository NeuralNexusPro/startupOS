import { createHash } from 'node:crypto';
import { ChannelDeliveryStore, type DeliveryReceipt } from '../../channel-runtime';
import type { PluginNotificationRequest } from './types';
import { PerceptionPluginHost } from './host';

/** Persists only delivery metadata; approval state remains in the collaboration ledger. */
export class PluginNotificationDeliveryService {
  private readonly receipts: ChannelDeliveryStore;
  private readonly active = new Map<string, Promise<DeliveryReceipt>>();

  constructor(private readonly host: PerceptionPluginHost, dataRoot: string) {
    this.receipts = new ChannelDeliveryStore(dataRoot);
  }

  dispatch(pluginId: string, connectorId: string, request: PluginNotificationRequest): Promise<DeliveryReceipt> {
    const messageId = `notification-${createHash('sha256').update(JSON.stringify([pluginId, connectorId, request.id])).digest('hex')}`;
    const previous = this.receipts.get(messageId);
    if (previous?.status === 'delivered') return Promise.resolve(previous);
    const active = this.active.get(messageId);
    if (active) return active;
    const pending = this.deliver(pluginId, connectorId, request, messageId, previous);
    this.active.set(messageId, pending);
    void pending.finally(() => { if (this.active.get(messageId) === pending) this.active.delete(messageId); }).catch(() => undefined);
    return pending;
  }

  private async deliver(pluginId: string, connectorId: string, request: PluginNotificationRequest,
    messageId: string, previous: DeliveryReceipt | null): Promise<DeliveryReceipt> {
    const attempt = (previous?.attempt ?? 0) + 1;
    try {
      const result = await this.host.deliverNotification(pluginId, connectorId, request);
      return this.receipts.save({ messageId, connectorId, attempt, status: result.status,
        ...(result.status === 'delivered' ? { deliveredAt: result.deliveredAt ?? new Date().toISOString() }
          : { safeCode: result.safeCode ?? 'NOTIFICATION_DELIVERY_FAILED' }) });
    } catch (error) {
      const code = error instanceof Error && /^NOTIFICATION_[A-Z_]+$/.test(error.message)
        ? error.message : 'NOTIFICATION_DELIVERY_FAILED';
      return this.receipts.save({ messageId, connectorId, attempt, status: 'failed', safeCode: code });
    }
  }
}
