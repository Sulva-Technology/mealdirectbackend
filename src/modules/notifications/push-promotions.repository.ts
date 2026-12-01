import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { DatabaseService } from '../../database/database.service.js';

export const PUSH_PROMOTION_EVENT = 'promotion.push_requested';

type PromotionMessage = { title: string; body: string };
type PromotionRequest = PromotionMessage & { campusId: string | null };
export type QueuedPushPromotion = { id: string; queuedCount: number };

const eligibleCustomer = sql`
  from public.profiles p
  join public.notification_preferences pref on pref.user_id = p.id
  join public.campuses c on c.id = p.default_campus_id and c.active
  join auth.users u on u.id = p.id
  where p.account_status = 'active'
    and coalesce(u.raw_app_meta_data->>'meal_direct_role', u.raw_app_meta_data->>'role', 'customer') = 'customer'
    and pref.push_enabled and pref.promotional_push_enabled
    and exists (
      select 1 from public.device_tokens d where d.user_id = p.id and d.disabled_at is null
    )
`;

@Injectable()
export class PushPromotionsRepository {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async queue(
    userId: string,
    key: string,
    { title, body, campusId }: PromotionRequest
  ): Promise<QueuedPushPromotion> {
    return this.database.db.transaction().execute(async (trx) => {
      const created = await sql<{ id: string }>`
        insert into public.push_promotions (created_by, idempotency_key, campus_id, title, body)
        select ${userId}::uuid, ${key}, ${campusId}::uuid, ${title}, ${body}
        where ${campusId}::uuid is null or exists (
          select 1 from public.campuses where id = ${campusId}::uuid and active
        )
        on conflict (created_by, idempotency_key) do nothing
        returning id
      `.execute(trx);
      const promotion = created.rows[0];

      if (promotion === undefined) {
        const existing = await sql<QueuedPushPromotion & PromotionRequest>`
          select id, queued_count as "queuedCount", campus_id as "campusId", title, body
          from public.push_promotions
          where created_by = ${userId}::uuid and idempotency_key = ${key}
        `.execute(trx);
        const prior = existing.rows[0];
        if (prior === undefined) {
          throw new NotFoundException({
            code: ErrorCodes.NOT_FOUND,
            message: 'Active campus not found.'
          });
        }
        if (prior.title !== title || prior.body !== body || prior.campusId !== campusId) {
          throw new ConflictException({
            code: ErrorCodes.CONFLICT,
            message: 'This idempotency key was already used for a different promotion.'
          });
        }
        return { id: prior.id, queuedCount: prior.queuedCount };
      }

      const jobs = await sql`
        insert into public.outbox_events (event_type, aggregate_type, aggregate_id, payload)
        select ${PUSH_PROMOTION_EVENT}, 'push_promotion', ${promotion.id}::uuid,
               jsonb_build_object('userId', p.id)
        ${eligibleCustomer}
          and (${campusId}::uuid is null or c.id = ${campusId}::uuid)
      `.execute(trx);
      const queuedCount = Number(jobs.numAffectedRows ?? 0);
      await sql`
        update public.push_promotions set queued_count = ${queuedCount} where id = ${promotion.id}::uuid
      `.execute(trx);
      return { id: promotion.id, queuedCount };
    });
  }

  async findMessageForRecipient(
    promotionId: string,
    userId: string
  ): Promise<PromotionMessage | undefined> {
    const result = await sql<PromotionMessage>`
      select promo.title, promo.body
      from public.push_promotions promo
      where promo.id = ${promotionId}::uuid and exists (
        select 1
        ${eligibleCustomer}
          and p.id = ${userId}::uuid
          and (promo.campus_id is null or promo.campus_id = c.id)
      )
    `.execute(this.database.db);
    return result.rows[0];
  }
}
