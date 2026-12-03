begin;

-- ============================================================================
-- Batch chat lifecycle.
--
--   * The chat opens the moment a rider ACCEPTS a batch (delivery_assignments.status
--     becomes 'accepted'): the rider posts an automatic greeting, which pushes to every
--     customer on the batch through the existing outbox -> notifications -> FCM pipeline.
--   * It closes batch_chat_ttl_hours (default 24) after acceptance. Until then only people
--     on the batch can read or post; after that the chat is gone for them and
--     purge_expired_batch_chats() deletes its messages, roster and chat notifications.
--   * The rider can share a location pin (kind = 'location') so customers know where
--     they are. Only the rider can post one.
-- ============================================================================

insert into public.platform_settings (key, value, description)
values ('batch_chat_ttl_hours', to_jsonb(24), 'Hours a batch chat stays open after the rider accepts the batch; it is deleted afterwards.')
on conflict (key) do nothing;

-- 1) Location messages -------------------------------------------------------
alter table public.batch_messages
  add column kind text not null default 'text',
  add column latitude double precision,
  add column longitude double precision;

alter table public.batch_messages
  add constraint batch_messages_kind_check check (kind in ('text', 'location')),
  add constraint batch_messages_location_check check (
    (kind = 'text' and latitude is null and longitude is null)
    or (
      kind = 'location'
      and latitude is not null and longitude is not null
      and latitude between -90 and 90
      and longitude between -180 and 180
    )
  );

comment on column public.batch_messages.kind is 'text = ordinary message; location = rider-shared map pin (latitude/longitude set).';

-- 2) Chat window -------------------------------------------------------------
create or replace function public.batch_chat_expires_at(p_batch_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select da.accepted_at + make_interval(hours => public.platform_setting_int('batch_chat_ttl_hours', 24))
  from public.delivery_assignments da
  where da.batch_id = p_batch_id
    and da.rider_id is not null
    and da.accepted_at is not null
    and da.status in ('accepted', 'picked_up', 'completed');
$$;

comment on function public.batch_chat_expires_at(uuid) is 'When the batch chat closes (rider acceptance + TTL), or null while no rider has accepted the batch.';

create or replace function public.batch_chat_is_open(p_batch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(public.batch_chat_expires_at(p_batch_id) > now(), false);
$$;

comment on function public.batch_chat_is_open(uuid) is 'True from rider acceptance until the chat TTL runs out.';

-- Raw membership (no time window); the service uses it to tell "not yours" from "closed".
create or replace function public.is_batch_chat_member(p_batch_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.batch_chat_participants
    where batch_id = p_batch_id and user_id = p_user_id
  );
$$;

-- Backs the RLS read policies: a participant only sees the chat while it is open.
create or replace function public.is_batch_chat_participant(p_batch_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.is_batch_chat_member(p_batch_id, p_user_id)
     and public.batch_chat_is_open(p_batch_id);
$$;

comment on function public.is_batch_chat_participant(uuid, uuid) is 'True when the user is on the batch AND the chat is open (rider accepted, TTL not over). Backs RLS.';

grant execute on function public.is_batch_chat_member(uuid, uuid) to authenticated;

-- 3) Message guard: the chat must be open (admins/Support excepted), only the rider may
--    share a location --------------------------------------------------------
create or replace function public.batch_chat_stamp_message()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_participant public.batch_chat_participants%rowtype;
  v_status public.batch_status;
begin
  select * into v_participant
  from public.batch_chat_participants
  where batch_id = new.batch_id
    and user_id = new.sender_user_id;

  if not found then
    raise exception 'sender is not a participant of batch %', new.batch_id
      using errcode = '42501';
  end if;

  select status into v_status
  from public.delivery_batches
  where id = new.batch_id;

  if v_status in ('completed', 'cancelled') then
    raise exception 'batch % chat is read-only', new.batch_id
      using errcode = '23514';
  end if;

  if v_participant.role <> 'admin' and not public.batch_chat_is_open(new.batch_id) then
    raise exception 'batch % chat is not open', new.batch_id
      using errcode = '23514';
  end if;

  if new.kind = 'location' and v_participant.role <> 'rider' then
    raise exception 'only the rider can share a location'
      using errcode = '42501';
  end if;

  new.sender_label := v_participant.label;
  new.sender_role := v_participant.role;

  return new;
end;
$$;

-- 4) Open the chat the instant a rider accepts -------------------------------
create or replace function public.batch_chat_open_on_accept()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid;
  v_name text;
  v_customer uuid;
  v_hours integer;
begin
  if new.rider_id is null then
    return new;
  end if;

  select r.user_id, r.display_name into v_user_id, v_name
  from public.riders r
  where r.id = new.rider_id;

  if v_user_id is null then
    return new;
  end if;

  perform public.upsert_batch_chat_participant(new.batch_id, v_user_id, 'rider', false);

  for v_customer in
    select distinct o.customer_id
    from public.delivery_batch_orders dbo
    join public.orders o on o.id = dbo.order_id
    where dbo.batch_id = new.batch_id
      and o.customer_id is not null
  loop
    perform public.upsert_batch_chat_participant(new.batch_id, v_customer, 'customer', false);
  end loop;

  v_hours := public.platform_setting_int('batch_chat_ttl_hours', 24);

  insert into public.batch_messages (batch_id, sender_user_id, body)
  values (
    new.batch_id,
    v_user_id,
    'Hi! I''m ' || coalesce(nullif(btrim(v_name), ''), 'your rider')
      || ', and I''ve accepted your delivery batch. I''ll share my location here so you know when I''m close. This chat closes '
      || v_hours::text || ' hours after I accepted.'
  );

  return new;
end;
$$;

comment on function public.batch_chat_open_on_accept() is 'Posts the rider greeting (and so pushes every customer) the moment a rider accepts a batch.';

create trigger delivery_assignments_open_chat_on_accept
after update of status on public.delivery_assignments
for each row
when (new.status = 'accepted' and old.status is distinct from 'accepted')
execute function public.batch_chat_open_on_accept();

-- 5) Notifications: same fan-out as before, but the push opens the right screen in each
--    app instead of a path neither app has.
create or replace function public.create_batch_chat_notifications()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_message_id uuid;
  v_sender_user_id uuid;
  v_sender_role text;
  v_sender_label text;
  v_body text;
  v_kind text;
  v_recipient record;
  v_preferences public.notification_preferences%rowtype;
  v_link_path text;
begin
  if new.aggregate_type <> 'batch_chat' or new.event_type <> 'batch_chat.message' then
    return new;
  end if;

  v_message_id := (new.payload ->> 'message_id')::uuid;
  v_sender_user_id := (new.payload ->> 'sender_user_id')::uuid;
  v_sender_role := new.payload ->> 'sender_role';

  select sender_label, kind, left(body, 140) into v_sender_label, v_kind, v_body
  from public.batch_messages
  where id = v_message_id;

  if v_sender_label is null then
    return new;
  end if;

  if v_kind = 'location' then
    v_body := 'Shared their location. Open the chat to see where they are.';
  end if;

  for v_recipient in
    select p.user_id, p.role
    from public.batch_chat_participants p
    where p.batch_id = new.aggregate_id
      and p.hidden = false
      and p.user_id <> v_sender_user_id
      and (
        (v_sender_role = 'rider' and p.role = 'customer')
        or (v_sender_role = 'customer' and p.role = 'rider')
        or (v_sender_role = 'admin' and p.role in ('rider', 'customer'))
      )
  loop
    insert into public.notification_preferences (user_id)
    values (v_recipient.user_id)
    on conflict (user_id) do nothing;

    select * into v_preferences
    from public.notification_preferences
    where user_id = v_recipient.user_id;

    if not v_preferences.in_app_enabled
       or not public.notification_topic_enabled(v_preferences, new.event_type) then
      continue;
    end if;

    -- Riders and customers use different apps with different routes.
    v_link_path := case v_recipient.role
      when 'rider' then '/?view=assigned_orders&chat=' || new.aggregate_id::text
      else '/?chat=' || new.aggregate_id::text
    end;

    insert into public.notifications (
      recipient_user_id,
      source_outbox_event_id,
      event_type,
      aggregate_type,
      aggregate_id,
      title,
      body,
      link_path
    )
    values (
      v_recipient.user_id,
      new.id,
      new.event_type,
      new.aggregate_type,
      new.aggregate_id,
      'New message from ' || v_sender_label,
      v_body,
      v_link_path
    )
    on conflict (recipient_user_id, source_outbox_event_id)
      where source_outbox_event_id is not null do nothing;
  end loop;

  return new;
end;
$$;

-- 6) Disappear after the TTL -------------------------------------------------
create or replace function public.purge_expired_batch_chats()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
  v_expired uuid[];
begin
  select coalesce(array_agg(distinct da.batch_id), '{}')
  into v_expired
  from public.delivery_assignments da
  where da.rider_id is not null
    and da.accepted_at is not null
    and da.accepted_at + make_interval(hours => public.platform_setting_int('batch_chat_ttl_hours', 24)) <= now();

  delete from public.batch_messages where batch_id = any (v_expired);
  get diagnostics v_deleted = row_count;

  delete from public.notifications
  where aggregate_type = 'batch_chat' and aggregate_id = any (v_expired);

  delete from public.batch_chat_participants where batch_id = any (v_expired);

  return v_deleted;
end;
$$;

comment on function public.purge_expired_batch_chats() is 'Deletes the messages, roster and chat notifications of batch chats whose TTL has run out. Returns the number of messages removed. Run hourly.';

revoke all on function public.purge_expired_batch_chats() from public, anon, authenticated;

commit;
