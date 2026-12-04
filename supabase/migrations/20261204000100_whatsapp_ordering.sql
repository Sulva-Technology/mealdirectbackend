begin;

-- WhatsApp ordering channel.
--
-- A contact is a WhatsApp number (Meta's wa_id: digits only, no "+"). It becomes "linked" when a
-- signed-in customer proves control of the chat by entering the one-time code the bot sent to that
-- number. Only linked contacts can place orders; everything else only receives the link prompt.

create table public.whatsapp_contacts (
  wa_id text primary key,
  user_id uuid unique references public.profiles(id) on delete cascade,
  profile_name text,
  linked_at timestamptz,
  -- Set when the user sends STOP. Cleared when they message the bot again.
  opted_out_at timestamptz,
  -- Start of the free 24h customer-service window. Free-form replies are only sent inside it.
  last_inbound_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint whatsapp_contacts_wa_id_shape check (wa_id ~ '^[0-9]{7,15}$'),
  constraint whatsapp_contacts_link_consistent check ((user_id is null) = (linked_at is null))
);

comment on table public.whatsapp_contacts is 'WhatsApp numbers that have messaged the bot; linked ones are tied to a customer profile.';
comment on column public.whatsapp_contacts.last_inbound_at is 'Latest inbound message; free-form replies are free only within 24h of it.';

create trigger whatsapp_contacts_set_updated_at
before update on public.whatsapp_contacts
for each row execute function public.set_updated_at();

create table public.whatsapp_link_codes (
  id uuid primary key default gen_random_uuid(),
  wa_id text not null references public.whatsapp_contacts(wa_id) on delete cascade,
  -- sha256 of the code; the plaintext is only ever sent to the user on WhatsApp.
  code_hash text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint whatsapp_link_codes_hash_unique unique (code_hash)
);

create index whatsapp_link_codes_wa_idx on public.whatsapp_link_codes (wa_id, created_at desc);

create table public.whatsapp_sessions (
  wa_id text primary key references public.whatsapp_contacts(wa_id) on delete cascade,
  state text not null default 'idle',
  context jsonb not null default '{}'::jsonb,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  constraint whatsapp_sessions_context_object check (jsonb_typeof(context) = 'object')
);

comment on table public.whatsapp_sessions is 'Conversation state machine position and cart for each WhatsApp contact.';

create table public.whatsapp_inbound_messages (
  -- Meta message id (wamid...). Primary key gives webhook redelivery idempotency.
  wa_message_id text primary key,
  wa_id text not null,
  message_type text not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  outcome text,
  error text,
  constraint whatsapp_inbound_outcome_valid check (outcome is null or outcome in ('ok', 'failed', 'ignored'))
);

create index whatsapp_inbound_received_idx on public.whatsapp_inbound_messages (received_at desc);
create index whatsapp_inbound_failed_idx on public.whatsapp_inbound_messages (received_at desc) where outcome = 'failed';

create table public.whatsapp_outbound_messages (
  id uuid primary key default gen_random_uuid(),
  wa_id text not null,
  -- Meta message id returned by the send call; used to match delivery status webhooks.
  wa_message_id text unique,
  kind text not null,
  -- Set for order-status pushes so a retried outbox event never double-sends.
  notification_id uuid unique references public.notifications(id) on delete set null,
  order_id uuid references public.orders(id) on delete set null,
  status text not null default 'queued',
  error_code text,
  error_detail text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint whatsapp_outbound_kind_valid check (kind in ('text', 'interactive', 'template')),
  constraint whatsapp_outbound_status_valid check (status in ('queued', 'sent', 'delivered', 'read', 'failed'))
);

create index whatsapp_outbound_wa_idx on public.whatsapp_outbound_messages (wa_id, created_at desc);
create index whatsapp_outbound_failed_idx on public.whatsapp_outbound_messages (created_at desc) where status = 'failed';

create trigger whatsapp_outbound_set_updated_at
before update on public.whatsapp_outbound_messages
for each row execute function public.set_updated_at();

-- All WhatsApp tables are written only by the backend. Customers never read them directly.
alter table public.whatsapp_contacts enable row level security;
alter table public.whatsapp_link_codes enable row level security;
alter table public.whatsapp_sessions enable row level security;
alter table public.whatsapp_inbound_messages enable row level security;
alter table public.whatsapp_outbound_messages enable row level security;

revoke all on public.whatsapp_contacts from anon, authenticated;
revoke all on public.whatsapp_link_codes from anon, authenticated;
revoke all on public.whatsapp_sessions from anon, authenticated;
revoke all on public.whatsapp_inbound_messages from anon, authenticated;
revoke all on public.whatsapp_outbound_messages from anon, authenticated;

grant select, insert, update, delete on public.whatsapp_contacts to service_role;
grant select, insert, update, delete on public.whatsapp_link_codes to service_role;
grant select, insert, update, delete on public.whatsapp_sessions to service_role;
grant select, insert, update, delete on public.whatsapp_inbound_messages to service_role;
grant select, insert, update, delete on public.whatsapp_outbound_messages to service_role;

commit;
