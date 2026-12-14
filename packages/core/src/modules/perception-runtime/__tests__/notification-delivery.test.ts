import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PluginNotificationDeliveryService, type PerceptionPluginHost } from '../plugins';

const request = { id: 'hitl-1', recipientId: 'user-1', summary: '待验收', boardUrl: '/desktop' };

describe('PluginNotificationDeliveryService', () => {
  it('persists a successful receipt and avoids duplicate sends after restart', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'originos-notify-'));
    const deliverNotification = vi.fn(async () => ({ notificationId: request.id, connectorId: 'wecom-main', status: 'delivered' as const }));
    const host = { deliverNotification } as unknown as PerceptionPluginHost;
    const first = await new PluginNotificationDeliveryService(host, root).dispatch('wecom', 'wecom-main', request);
    expect(first).toMatchObject({ status: 'delivered', attempt: 1 });
    expect(await new PluginNotificationDeliveryService(host, root).dispatch('wecom', 'wecom-main', request)).toEqual(first);
    expect(deliverNotification).toHaveBeenCalledTimes(1);
  });

  it('records failure without exposing provider errors and retries with an incremented attempt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'originos-notify-'));
    const deliverNotification = vi.fn().mockRejectedValueOnce(new Error('secret token'))
      .mockResolvedValueOnce({ notificationId: request.id, connectorId: 'wecom-main', status: 'delivered' });
    const host = { deliverNotification } as unknown as PerceptionPluginHost;
    const service = new PluginNotificationDeliveryService(host, root);
    const failed = await service.dispatch('wecom', 'wecom-main', request);
    expect(failed).toMatchObject({ status: 'failed', attempt: 1, safeCode: 'NOTIFICATION_DELIVERY_FAILED' });
    expect(JSON.stringify(failed)).not.toContain('secret');
    expect(await service.dispatch('wecom', 'wecom-main', request)).toMatchObject({ status: 'delivered', attempt: 2 });
  });
});
