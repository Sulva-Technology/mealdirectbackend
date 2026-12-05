import type { NotifyOutcome } from '../../modules/whatsapp/whatsapp-messenger.service.js';
import type { OutboxEvent } from '../outbox.repository.js';

export type WhatsAppNotificationTarget = {
  notificationId: string;
  waId: string;
  lastInboundAt: string | null;
  orderId: string;
  orderNumber: string | null;
  eventType: string;
  title: string;
  body: string;
  // Only populated while the order is out for delivery.
  deliveryCode: string | null;
  // Only populated for a pickup order that is ready to collect.
  pickupCode?: string | null;
  pickupInstructions?: string | null;
};

export type WhatsAppNotificationReads = {
  findTargetsForEvent(outboxEventId: string): Promise<WhatsAppNotificationTarget[]>;
};

export type WhatsAppNotifier = {
  notify(input: {
    waId: string;
    lastInboundAt: string | null;
    notificationId: string;
    orderId: string;
    body: string;
  }): Promise<NotifyOutcome>;
};

// The bot already tells the user the order was created and where to pay.
const skippedEvents = new Set(['order.pending_payment_created']);

export function composeOrderUpdate(target: WhatsAppNotificationTarget): string {
  const lines = [`*${target.title}*`, target.body];
  if (target.orderNumber !== null) {
    lines.push(`Order #${target.orderNumber}`);
  }
  if (target.eventType === 'order.out_for_delivery' && target.deliveryCode !== null) {
    lines.push(`Give the rider this code on arrival: *${target.deliveryCode}*`);
  }
  if (target.eventType === 'order.ready' && target.pickupCode) {
    lines.push(`Show this pickup code to the vendor: *${target.pickupCode}*`);
    if (target.pickupInstructions) lines.push(`Where to collect: ${target.pickupInstructions}`);
  }
  return lines.join('\n');
}

/**
 * Mirrors the customer's in-app order notifications to WhatsApp for linked, opted-in numbers.
 * It reuses the notification rows the order triggers already create (same title/body), so
 * WhatsApp can never drift from what the app says. Idempotent per notification.
 */
export class WhatsAppNotificationHandler {
  constructor(
    private readonly reads: WhatsAppNotificationReads,
    private readonly notifier: WhatsAppNotifier,
    private readonly enabled: boolean
  ) {}

  handle = async (event: OutboxEvent): Promise<void> => {
    if (!this.enabled || skippedEvents.has(event.eventType)) return;

    const targets = await this.reads.findTargetsForEvent(event.id);
    const failures: unknown[] = [];

    for (const target of targets) {
      try {
        await this.notifier.notify({
          waId: target.waId,
          lastInboundAt: target.lastInboundAt,
          notificationId: target.notificationId,
          orderId: target.orderId,
          body: composeOrderUpdate(target)
        });
      } catch (error) {
        failures.push(error);
      }
    }

    if (failures.length > 0) {
      // Rethrow so the outbox retries with backoff; targets already sent are skipped on retry.
      const first = failures[0];
      throw first instanceof Error ? first : new Error(String(first));
    }
  };
}
