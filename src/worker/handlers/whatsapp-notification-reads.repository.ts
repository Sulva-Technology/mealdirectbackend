import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { DatabaseService } from '../../database/database.service.js';
import type {
  WhatsAppNotificationReads,
  WhatsAppNotificationTarget
} from './whatsapp-notification.handler.js';

@Injectable()
export class WhatsAppNotificationReadsRepository implements WhatsAppNotificationReads {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async findTargetsForEvent(outboxEventId: string): Promise<WhatsAppNotificationTarget[]> {
    // Only order-aggregate notifications for a linked, opted-in customer number. Notifications
    // already successfully sent are filtered by the messenger's per-notification idempotency.
    const result = await sql<WhatsAppNotificationTarget>`
      select
        n.id::text as "notificationId",
        c.wa_id as "waId",
        c.last_inbound_at::text as "lastInboundAt",
        n.aggregate_id::text as "orderId",
        o.order_number as "orderNumber",
        n.event_type as "eventType",
        n.title as "title",
        n.body as "body",
        case when n.event_type = 'order.out_for_delivery' then o.delivery_code else null end as "deliveryCode",
        case when n.event_type = 'order.ready' and o.fulfillment_type = 'pickup' then o.delivery_code else null end as "pickupCode",
        case when n.event_type = 'order.ready' and o.fulfillment_type = 'pickup' then v.pickup_instructions else null end as "pickupInstructions"
      from public.notifications n
      join public.whatsapp_contacts c on c.user_id = n.recipient_user_id
      join public.orders o on o.id = n.aggregate_id and o.customer_id = n.recipient_user_id
      join public.vendors v on v.id = o.vendor_id
      where n.source_outbox_event_id = ${outboxEventId}::uuid
        and n.aggregate_type = 'order'
        and c.linked_at is not null
        and c.opted_out_at is null
    `.execute(this.database.db);
    return result.rows;
  }
}
