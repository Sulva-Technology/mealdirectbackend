/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { describe, expect, it, vi } from 'vitest';

import {
  WhatsAppNotificationHandler,
  composeOrderUpdate,
  type WhatsAppNotificationTarget
} from '../../src/worker/handlers/whatsapp-notification.handler.js';

const target = (
  overrides: Partial<WhatsAppNotificationTarget> = {}
): WhatsAppNotificationTarget => ({
  notificationId: 'n-1',
  waId: '2348012345678',
  lastInboundAt: new Date().toISOString(),
  orderId: 'o-1',
  orderNumber: 'MD-100',
  eventType: 'order.delivered',
  title: 'Delivered',
  body: 'Your order was delivered.',
  deliveryCode: null,
  ...overrides
});

const event = (eventType: string) => ({
  id: 'e-1',
  eventType,
  aggregateType: 'order',
  aggregateId: 'o-1',
  payload: {},
  attempts: 1
});

describe('composeOrderUpdate', () => {
  it('uses the same title and body as the in-app notification, plus the order number', () => {
    expect(composeOrderUpdate(target())).toBe(
      '*Delivered*\nYour order was delivered.\nOrder #MD-100'
    );
  });

  it('adds the hand-off code only while out for delivery', () => {
    const out = composeOrderUpdate(
      target({ eventType: 'order.out_for_delivery', deliveryCode: '4821' })
    );
    expect(out).toContain('*4821*');
    expect(composeOrderUpdate(target({ deliveryCode: '4821' }))).not.toContain('4821');
  });

  it('adds the pickup code and collection instructions when a pickup order is ready', () => {
    const out = composeOrderUpdate(
      target({
        eventType: 'order.ready',
        title: 'Ready for pickup',
        body: 'Your order is ready.',
        pickupCode: '7305',
        pickupInstructions: 'Stall 4, behind the library'
      })
    );
    expect(out).toContain('*7305*');
    expect(out).toContain('Where to collect: Stall 4, behind the library');
  });

  it('omits the pickup block for delivery orders', () => {
    const out = composeOrderUpdate(target({ eventType: 'order.ready', pickupCode: null }));
    expect(out).not.toContain('pickup code');
  });
});

describe('WhatsAppNotificationHandler', () => {
  it('does nothing when the channel is disabled', async () => {
    const reads = { findTargetsForEvent: vi.fn() };
    const notifier = { notify: vi.fn() };
    await new WhatsAppNotificationHandler(reads, notifier, false).handle(event('order.delivered'));
    expect(reads.findTargetsForEvent).not.toHaveBeenCalled();
  });

  it('skips the order-created event the bot already announced', async () => {
    const reads = { findTargetsForEvent: vi.fn() };
    const notifier = { notify: vi.fn() };
    await new WhatsAppNotificationHandler(reads, notifier, true).handle(
      event('order.pending_payment_created')
    );
    expect(reads.findTargetsForEvent).not.toHaveBeenCalled();
  });

  it('notifies every linked target', async () => {
    const reads = {
      findTargetsForEvent: vi.fn(async () => [target(), target({ notificationId: 'n-2' })])
    };
    const notifier = { notify: vi.fn(async () => 'sent' as const) };
    await new WhatsAppNotificationHandler(reads, notifier, true).handle(event('order.delivered'));
    expect(notifier.notify).toHaveBeenCalledTimes(2);
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationId: 'n-1',
        orderId: 'o-1',
        body: expect.stringContaining('Delivered') as string
      })
    );
  });

  it('keeps going after a failure, then rethrows so the outbox retries', async () => {
    const reads = {
      findTargetsForEvent: vi.fn(async () => [target(), target({ notificationId: 'n-2' })])
    };
    const notifier = {
      notify: vi.fn().mockRejectedValueOnce(new Error('rate limited')).mockResolvedValueOnce('sent')
    };
    await expect(
      new WhatsAppNotificationHandler(reads, notifier, true).handle(event('order.delivered'))
    ).rejects.toThrow('rate limited');
    expect(notifier.notify).toHaveBeenCalledTimes(2);
  });
});
