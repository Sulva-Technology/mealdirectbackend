import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { DatabaseService } from '../../database/database.service.js';
import type {
  ConversationSession,
  ConversationState,
  DeliveryState,
  FailedWhatsAppMessage,
  SessionContext,
  WaId,
  WhatsAppContact,
  WhatsAppOverview
} from './whatsapp.types.js';

export type OutboundLogInput = {
  waId: WaId;
  kind: 'text' | 'interactive' | 'template';
  notificationId?: string;
  orderId?: string;
};

export type WhatsAppRepositoryContract = {
  upsertContactOnInbound(waId: WaId, profileName: string | null): Promise<WhatsAppContact>;
  findContact(waId: WaId): Promise<WhatsAppContact | undefined>;
  recordInbound(messageId: string, waId: WaId, messageType: string): Promise<boolean>;
  finishInbound(
    messageId: string,
    outcome: 'ok' | 'failed' | 'ignored',
    error: string | null
  ): Promise<void>;
  countRecentInbound(waId: WaId, withinSeconds: number): Promise<number>;
  getSession(waId: WaId): Promise<ConversationSession | undefined>;
  saveSession(session: ConversationSession, ttlSeconds: number): Promise<void>;
  clearSession(waId: WaId): Promise<void>;
  issueLinkCode(waId: WaId, codeHash: string, ttlSeconds: number): Promise<void>;
  consumeLinkCode(codeHash: string, userId: string): Promise<WaId | undefined>;
  findContactByUser(userId: string): Promise<WhatsAppContact | undefined>;
  unlinkByUser(userId: string): Promise<WaId | undefined>;
  markOptedOut(waId: WaId): Promise<void>;
  logOutbound(input: OutboundLogInput): Promise<string | undefined>;
  markOutboundSent(id: string, providerMessageId: string): Promise<void>;
  markOutboundFailed(
    id: string,
    errorCode: string | null,
    errorDetail: string | null
  ): Promise<void>;
  applyDeliveryStatus(
    providerMessageId: string,
    status: DeliveryState,
    errorCode: string | null,
    errorDetail: string | null
  ): Promise<void>;
};

type ContactRow = {
  waId: string;
  userId: string | null;
  profileName: string | null;
  linkedAt: string | null;
  optedOutAt: string | null;
  lastInboundAt: string | null;
};

const contactColumns = sql`
  wa_id as "waId",
  user_id::text as "userId",
  profile_name as "profileName",
  linked_at::text as "linkedAt",
  opted_out_at::text as "optedOutAt",
  last_inbound_at::text as "lastInboundAt"
`;

@Injectable()
export class WhatsAppRepository implements WhatsAppRepositoryContract {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async upsertContactOnInbound(waId: WaId, profileName: string | null): Promise<WhatsAppContact> {
    // A new message from the user re-opens the channel after STOP and refreshes the free window.
    const result = await sql<ContactRow>`
      insert into public.whatsapp_contacts (wa_id, profile_name, last_inbound_at)
      values (${waId}, ${profileName}, now())
      on conflict (wa_id) do update
        set last_inbound_at = now(),
            opted_out_at = null,
            profile_name = coalesce(excluded.profile_name, public.whatsapp_contacts.profile_name)
      returning ${contactColumns}
    `.execute(this.database.db);
    const row = result.rows[0];
    if (row === undefined) throw new Error('Contact upsert returned no row.');
    return row;
  }

  async findContact(waId: WaId): Promise<WhatsAppContact | undefined> {
    const result = await sql<ContactRow>`
      select ${contactColumns} from public.whatsapp_contacts where wa_id = ${waId}
    `.execute(this.database.db);
    return result.rows[0];
  }

  async findContactByUser(userId: string): Promise<WhatsAppContact | undefined> {
    const result = await sql<ContactRow>`
      select ${contactColumns} from public.whatsapp_contacts where user_id = ${userId}::uuid
    `.execute(this.database.db);
    return result.rows[0];
  }

  async recordInbound(messageId: string, waId: WaId, messageType: string): Promise<boolean> {
    const result = await sql<{ wa_message_id: string }>`
      insert into public.whatsapp_inbound_messages (wa_message_id, wa_id, message_type)
      values (${messageId}, ${waId}, ${messageType})
      on conflict (wa_message_id) do nothing
      returning wa_message_id
    `.execute(this.database.db);
    return result.rows.length > 0;
  }

  async finishInbound(
    messageId: string,
    outcome: 'ok' | 'failed' | 'ignored',
    error: string | null
  ): Promise<void> {
    await sql`
      update public.whatsapp_inbound_messages
      set processed_at = now(), outcome = ${outcome}, error = ${error === null ? null : error.slice(0, 500)}
      where wa_message_id = ${messageId}
    `.execute(this.database.db);
  }

  async countRecentInbound(waId: WaId, withinSeconds: number): Promise<number> {
    const result = await sql<{ count: string }>`
      select count(*)::text as "count"
      from public.whatsapp_inbound_messages
      where wa_id = ${waId} and received_at > now() - make_interval(secs => ${withinSeconds})
    `.execute(this.database.db);
    return Number(result.rows[0]?.count ?? 0);
  }

  async getSession(waId: WaId): Promise<ConversationSession | undefined> {
    const result = await sql<{ state: ConversationState; context: SessionContext }>`
      select state, context
      from public.whatsapp_sessions
      where wa_id = ${waId} and expires_at > now()
    `.execute(this.database.db);
    const row = result.rows[0];
    return row === undefined ? undefined : { waId, state: row.state, context: row.context };
  }

  async saveSession(session: ConversationSession, ttlSeconds: number): Promise<void> {
    await sql`
      insert into public.whatsapp_sessions (wa_id, state, context, expires_at)
      values (
        ${session.waId},
        ${session.state},
        ${JSON.stringify(session.context)}::jsonb,
        now() + make_interval(secs => ${ttlSeconds})
      )
      on conflict (wa_id) do update
        set state = excluded.state,
            context = excluded.context,
            expires_at = excluded.expires_at,
            updated_at = now()
    `.execute(this.database.db);
  }

  async clearSession(waId: WaId): Promise<void> {
    await sql`delete from public.whatsapp_sessions where wa_id = ${waId}`.execute(this.database.db);
  }

  async issueLinkCode(waId: WaId, codeHash: string, ttlSeconds: number): Promise<void> {
    await this.database.db.transaction().execute(async (trx) => {
      // One live code per number: issuing a fresh one retires any earlier unused code.
      await sql`
        update public.whatsapp_link_codes
        set expires_at = now()
        where wa_id = ${waId} and consumed_at is null and expires_at > now()
      `.execute(trx);
      await sql`
        insert into public.whatsapp_link_codes (wa_id, code_hash, expires_at)
        values (${waId}, ${codeHash}, now() + make_interval(secs => ${ttlSeconds}))
      `.execute(trx);
    });
  }

  async consumeLinkCode(codeHash: string, userId: string): Promise<WaId | undefined> {
    return this.database.db.transaction().execute(async (trx) => {
      const claimed = await sql<{ waId: string }>`
        update public.whatsapp_link_codes
        set consumed_at = now()
        where code_hash = ${codeHash} and consumed_at is null and expires_at > now()
        returning wa_id as "waId"
      `.execute(trx);
      const waId = claimed.rows[0]?.waId;
      if (waId === undefined) return undefined;

      // A customer has at most one linked number: re-linking moves it. A number belongs to at
      // most one customer: whoever proves control with a live code takes it over.
      await sql`
        update public.whatsapp_contacts
        set user_id = null, linked_at = null
        where user_id = ${userId}::uuid and wa_id <> ${waId}
      `.execute(trx);
      await sql`
        update public.whatsapp_contacts
        set user_id = ${userId}::uuid, linked_at = now(), opted_out_at = null
        where wa_id = ${waId}
      `.execute(trx);
      await sql`delete from public.whatsapp_sessions where wa_id = ${waId}`.execute(trx);
      return waId;
    });
  }

  async unlinkByUser(userId: string): Promise<WaId | undefined> {
    const result = await sql<{ waId: string }>`
      update public.whatsapp_contacts
      set user_id = null, linked_at = null
      where user_id = ${userId}::uuid
      returning wa_id as "waId"
    `.execute(this.database.db);
    const waId = result.rows[0]?.waId;
    if (waId !== undefined) {
      await this.clearSession(waId);
    }
    return waId;
  }

  async markOptedOut(waId: WaId): Promise<void> {
    await sql`
      update public.whatsapp_contacts set opted_out_at = now() where wa_id = ${waId}
    `.execute(this.database.db);
    await this.clearSession(waId);
  }

  async logOutbound(input: OutboundLogInput): Promise<string | undefined> {
    // A notification maps to at most one outbound row, so a retried outbox event can never
    // double-send. A previous FAILED attempt (or one stuck "queued" after a crash) is re-armed
    // and re-sent; a sent/delivered/read row makes this a no-op (undefined).
    const result = await sql<{ id: string }>`
      insert into public.whatsapp_outbound_messages (wa_id, kind, notification_id, order_id)
      values (
        ${input.waId},
        ${input.kind},
        ${input.notificationId ?? null}::uuid,
        ${input.orderId ?? null}::uuid
      )
      on conflict (notification_id) do update
        set status = 'queued', error_code = null, error_detail = null
        where public.whatsapp_outbound_messages.status = 'failed'
           or (public.whatsapp_outbound_messages.status = 'queued'
               and public.whatsapp_outbound_messages.updated_at < now() - interval '5 minutes')
      returning id::text as "id"
    `.execute(this.database.db);
    return result.rows[0]?.id;
  }

  async markOutboundSent(id: string, providerMessageId: string): Promise<void> {
    await sql`
      update public.whatsapp_outbound_messages
      set status = 'sent', wa_message_id = ${providerMessageId}
      where id = ${id}::uuid
    `.execute(this.database.db);
  }

  async markOutboundFailed(
    id: string,
    errorCode: string | null,
    errorDetail: string | null
  ): Promise<void> {
    await sql`
      update public.whatsapp_outbound_messages
      set status = 'failed',
          error_code = ${errorCode},
          error_detail = ${errorDetail === null ? null : errorDetail.slice(0, 500)}
      where id = ${id}::uuid
    `.execute(this.database.db);
  }

  async applyDeliveryStatus(
    providerMessageId: string,
    status: DeliveryState,
    errorCode: string | null,
    errorDetail: string | null
  ): Promise<void> {
    // Statuses can arrive out of order (read before delivered); never move backwards, and
    // never let a late "sent" overwrite a terminal state.
    await sql`
      update public.whatsapp_outbound_messages
      set status = ${status}::text,
          error_code = coalesce(${errorCode}::text, error_code),
          error_detail = coalesce(${errorDetail === null ? null : errorDetail.slice(0, 500)}::text, error_detail)
      where wa_message_id = ${providerMessageId}
        and (
          array_position(array['queued','sent','delivered','read'], status)
            < array_position(array['queued','sent','delivered','read'], ${status}::text)
          or ${status}::text = 'failed'
        )
    `.execute(this.database.db);
  }

  // ---- Admin read models ----------------------------------------------------------------

  async overview(): Promise<WhatsAppOverview> {
    const result = await sql<WhatsAppOverview>`
      select
        (select count(*)::int from public.whatsapp_contacts) as "contactsTotal",
        (select count(*)::int from public.whatsapp_contacts where user_id is not null) as "contactsLinked",
        (select count(*)::int from public.whatsapp_inbound_messages where received_at > now() - interval '24 hours') as "inboundLast24h",
        (select count(*)::int from public.whatsapp_inbound_messages where outcome = 'failed' and received_at > now() - interval '24 hours') as "inboundFailedLast24h",
        (select count(*)::int from public.whatsapp_outbound_messages where created_at > now() - interval '24 hours') as "outboundLast24h",
        (select count(*)::int from public.whatsapp_outbound_messages where status = 'failed' and created_at > now() - interval '24 hours') as "outboundFailedLast24h"
    `.execute(this.database.db);
    const row = result.rows[0];
    if (row === undefined) throw new Error('Overview query returned no row.');
    return row;
  }

  async recentFailures(limit: number): Promise<FailedWhatsAppMessage[]> {
    // The number is partially masked: admins need to correlate, not harvest phone numbers.
    const result = await sql<FailedWhatsAppMessage>`
      select * from (
        select 'inbound'::text as "direction",
               overlay(wa_id placing '****' from 4 for greatest(length(wa_id) - 6, 0)) as "waId",
               error as "detail",
               received_at::text as "occurredAt"
        from public.whatsapp_inbound_messages where outcome = 'failed'
        union all
        select 'outbound'::text,
               overlay(wa_id placing '****' from 4 for greatest(length(wa_id) - 6, 0)),
               concat_ws(' ', error_code, error_detail),
               created_at::text
        from public.whatsapp_outbound_messages where status = 'failed'
      ) failures
      order by "occurredAt" desc
      limit ${limit}
    `.execute(this.database.db);
    return result.rows;
  }
}
