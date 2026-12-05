begin;

-- Ready-for-pickup notification.
--
-- For self-pickup orders the customer notification for order.ready said "ready for pickup by a
-- rider", and order.delivered said "delivered". Both are wrong without a rider. This re-creates the
-- customer notification trigger function with pickup-specific copy; every other event and every
-- delivery order is unchanged.

create or replace function public.create_notification_for_outbox_event()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_recipient_user_id uuid;
  v_preferences public.notification_preferences%rowtype;
  v_title text;
  v_body text;
  v_link_path text;
  v_pickup boolean := false;
begin
  if new.aggregate_type <> 'order' then
    return new;
  end if;

  select customer_id, (fulfillment_type = 'pickup')
    into v_recipient_user_id, v_pickup
  from public.orders
  where id = new.aggregate_id;

  if v_recipient_user_id is null then
    return new;
  end if;

  insert into public.notification_preferences (user_id)
  values (v_recipient_user_id)
  on conflict (user_id) do nothing;

  select * into v_preferences
  from public.notification_preferences
  where user_id = v_recipient_user_id;

  if not v_preferences.in_app_enabled or not public.notification_topic_enabled(v_preferences, new.event_type) then
    return new;
  end if;

  v_title := case new.event_type
    when 'order.pending_payment_created' then 'Order created'
    when 'payment.successful' then 'Payment received'
    when 'order.accepted' then 'Order accepted'
    when 'order.preparing' then 'Order is being prepared'
    when 'order.ready' then 'Order ready'
    when 'order.out_for_delivery' then 'Out for delivery'
    when 'order.delivered' then 'Delivered'
    when 'order.confirmed' then 'Delivery confirmed'
    when 'order.cancelled' then 'Order cancelled'
    when 'order.refunded' then 'Order refunded'
    when 'order.escalation_opened' then 'Escalation opened'
    else null
  end;

  v_body := case new.event_type
    when 'order.pending_payment_created' then 'Your order is waiting for payment.'
    when 'payment.successful' then 'Your payment was verified successfully.'
    when 'order.accepted' then 'The vendor accepted your order.'
    when 'order.preparing' then 'The vendor is preparing your order.'
    when 'order.ready' then 'Your order is ready for pickup by a rider.'
    when 'order.out_for_delivery' then 'Your rider is on the way.'
    when 'order.delivered' then 'Your order was delivered.'
    when 'order.confirmed' then 'Thanks for confirming your delivery.'
    when 'order.cancelled' then 'Your order was cancelled.'
    when 'order.refunded' then 'Your order was refunded.'
    when 'order.escalation_opened' then 'Your issue was sent to the campus admin team.'
    else null
  end;

  -- Self-pickup orders have no rider: tell the customer to come and collect.
  if v_pickup then
    if new.event_type = 'order.ready' then
      v_title := 'Ready for pickup';
      v_body := 'Your order is ready. Go to the vendor and show your 4-digit pickup code.';
    elsif new.event_type = 'order.delivered' then
      v_title := 'Order collected';
      v_body := 'Your order was handed over. Enjoy your meal!';
    end if;
  end if;

  if v_title is null or v_body is null then
    return new;
  end if;

  v_link_path := '/orders/' || new.aggregate_id::text;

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
    v_recipient_user_id,
    new.id,
    new.event_type,
    new.aggregate_type,
    new.aggregate_id,
    v_title,
    v_body,
    v_link_path
  )
  on conflict (recipient_user_id, source_outbox_event_id) where source_outbox_event_id is not null do nothing;

  return new;
end;
$$;

comment on function public.create_notification_for_outbox_event() is 'Materializes supported order-related outbox events into user-facing notifications, covering the full order lifecycle; self-pickup orders get collect-from-vendor copy.';

commit;
