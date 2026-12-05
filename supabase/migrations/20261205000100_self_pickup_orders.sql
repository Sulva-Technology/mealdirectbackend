begin;

-- Self-pickup orders (MVP). A customer can order from a vendor that has opted in to pickup and
-- collect the food at the vendor themselves: no delivery location/zone, zero delivery fee, never
-- batched or assigned to a rider. The vendor hands the order over by entering the customer's
-- 4-digit code (orders.delivery_code, reused as the pickup code), which moves ready -> delivered.

alter table public.vendors
  add column pickup_enabled boolean not null default false,
  add column pickup_instructions text;

alter table public.vendors
  add constraint vendors_pickup_instructions_length
  check (pickup_instructions is null or length(pickup_instructions) <= 500);

comment on column public.vendors.pickup_enabled is 'Vendor offers customer self-pickup. Orders with fulfillment_type = pickup are only accepted for vendors with this set.';
comment on column public.vendors.pickup_instructions is 'Where/how the customer collects a pickup order (shown on the receipt).';

alter table public.orders
  add column fulfillment_type text not null default 'delivery',
  add column pickup_code_attempts integer not null default 0;

alter table public.orders
  add constraint orders_fulfillment_type_valid check (fulfillment_type in ('delivery', 'pickup')),
  add constraint orders_pickup_code_attempts_non_negative check (pickup_code_attempts >= 0);

alter table public.orders
  alter column location_id drop not null,
  alter column zone_id drop not null;

-- Delivery orders keep their location + zone; pickup orders have neither, no point surcharge,
-- and a zero delivery fee.
alter table public.orders
  add constraint orders_fulfillment_shape check (
    (fulfillment_type = 'delivery' and location_id is not null and zone_id is not null)
    or (
      fulfillment_type = 'pickup'
      and location_id is null
      and zone_id is null
      and delivery_fee_kobo = 0
      and point_delivery = false
    )
  );

comment on column public.orders.fulfillment_type is 'delivery (rider/vendor delivers to location_id) or pickup (customer collects from the vendor; no location, zone or delivery fee).';
comment on column public.orders.pickup_code_attempts is 'Failed handover code entries for a pickup order; the vendor is locked out after 5 and an admin must complete the order.';

-- The create RPCs gain a trailing p_fulfillment_type argument. Drop the exact 18-argument
-- signatures first so no stale overload is left for callers to bind to (existing 18-argument
-- calls keep working through the new argument's default).
drop function public.create_pending_order_and_reserve_inventory(uuid, uuid, uuid, date, uuid, uuid, public.delivery_mode, jsonb, text, text, text, text, integer, integer, integer, integer, boolean, boolean);
drop function public.create_paid_order_from_wallet(uuid, uuid, uuid, date, uuid, uuid, public.delivery_mode, jsonb, text, text, text, text, integer, integer, integer, integer, boolean, boolean);

create or replace function public.create_pending_order_and_reserve_inventory(
  p_customer_id uuid,
  p_campus_id uuid,
  p_vendor_id uuid,
  p_service_date date,
  p_delivery_slot_id uuid,
  p_location_id uuid,
  p_delivery_mode public.delivery_mode,
  p_items jsonb,
  p_idempotency_key text,
  p_request_hash text default null,
  p_promotion_code text default null,
  p_special_instructions text default null,
  p_service_fee_kobo integer default 0,
  p_max_order_total_kobo integer default 249000,
  p_large_order_surcharge_bps integer default 150,
  p_large_order_surcharge_flat_kobo integer default 10000,
  p_accept_large_order boolean default false,
  p_point_delivery boolean default false,
  p_fulfillment_type text default 'delivery'
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing_resource_id uuid;
  v_location_zone_id uuid;
  v_delivery_fee integer;
  v_service_fee integer := 0;
  v_order_id uuid;
  v_order_number text;
  v_food_subtotal integer := 0;
  v_spoon_units integer := 0;
  v_delivery_mode public.delivery_mode;
  v_is_pickup boolean := coalesce(p_fulfillment_type, 'delivery') = 'pickup';
  v_item record;
  v_catalog record;
  v_inventory record;
  v_remaining integer;
  v_promo record;
  v_discount integer := 0;
  v_total integer;
  v_surcharge integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'order must contain at least one item' using errcode = '23514';
  end if;

  v_service_fee := greatest(coalesce(p_service_fee_kobo, 0), 0);

  select resource_id
  into v_existing_resource_id
  from public.idempotency_keys
  where actor_user_id = p_customer_id
    and operation = 'create_order'
    and idempotency_key = p_idempotency_key
    and expires_at > now();

  if v_existing_resource_id is not null then
    return v_existing_resource_id;
  end if;

  insert into public.idempotency_keys (
    actor_user_id,
    operation,
    idempotency_key,
    request_hash,
    expires_at
  )
  values (
    p_customer_id,
    'create_order',
    p_idempotency_key,
    p_request_hash,
    now() + interval '24 hours'
  )
  on conflict (actor_user_id, operation, idempotency_key) do nothing;

  -- A concurrent request with the same key won the insert (and blocked us until it committed).
  -- Return the order it created instead of creating a second one.
  if not found then
    select resource_id
    into v_existing_resource_id
    from public.idempotency_keys
    where actor_user_id = p_customer_id
      and operation = 'create_order'
      and idempotency_key = p_idempotency_key;

    if v_existing_resource_id is not null then
      return v_existing_resource_id;
    end if;

    raise exception 'a concurrent order for this idempotency key is still being created; retry shortly'
      using errcode = '40001';
  end if;

  if coalesce(p_fulfillment_type, 'delivery') not in ('delivery', 'pickup') then
    raise exception 'fulfillment type must be delivery or pickup' using errcode = '23514';
  end if;

  if v_is_pickup then
    -- Self-pickup: no delivery location, zone, point surcharge or delivery fee. The vendor must
    -- have opted in to pickup (vendors.pickup_enabled) for this campus.
    if not exists (
      select 1 from public.vendors v
      where v.id = p_vendor_id and v.campus_id = p_campus_id and v.pickup_enabled
    ) then
      raise exception 'vendor does not offer pickup' using errcode = '23514';
    end if;
    p_location_id := null;
    p_point_delivery := false;
    v_location_zone_id := null;
    v_delivery_fee := 0;
  else
    select cl.zone_id,
           coalesce(cz.delivery_fee_kobo, public.platform_setting_int('fee_delivery_base_kobo', 30000))
           + case when p_point_delivery then public.platform_setting_int('fee_point_surcharge_kobo', 10000) else 0 end
    into v_location_zone_id, v_delivery_fee
    from public.campus_locations cl
    join public.campus_zones cz on cz.id = cl.zone_id
    where cl.id = p_location_id
      and cl.campus_id = p_campus_id
      and cl.active;

    if v_location_zone_id is null then
      raise exception 'delivery location is not active for campus' using errcode = '23514';
    end if;
  end if;

  if now() >= public.effective_ordering_cutoff_at(p_service_date, p_delivery_slot_id) then
    raise exception 'orders are closed for this delivery slot' using errcode = '23514';
  end if;

  select coalesce(p_delivery_mode, v.default_delivery_mode)
  into v_delivery_mode
  from public.vendors v
  where v.id = p_vendor_id
    and v.campus_id = p_campus_id
    and v.status = 'approved'
    and v.active;

  if v_delivery_mode is null then
    raise exception 'vendor is not active for campus' using errcode = '23514';
  end if;

  for v_item in
    select menu_item_id::uuid, quantity::integer, soup_option_id::uuid
    from jsonb_to_recordset(p_items) as x(menu_item_id uuid, quantity integer, soup_option_id uuid)
  loop
    if v_item.quantity <= 0 then
      raise exception 'item quantity must be positive' using errcode = '23514';
    end if;

    select mi.name,
           mi.price_kobo,
           mi.requires_soup,
           ut.code as unit_code,
           ut.counts_toward_spoon_limit,
           ut.max_quantity
    into v_catalog
    from public.menu_items mi
    join public.unit_types ut on ut.id = mi.unit_type_id
    where mi.id = v_item.menu_item_id
      and mi.vendor_id = p_vendor_id
      and mi.active
      and ut.active;

    if not found then
      raise exception 'menu item % is not active for vendor', v_item.menu_item_id using errcode = '23514';
    end if;

    if v_catalog.max_quantity is not null and v_item.quantity > v_catalog.max_quantity then
      raise exception 'menu item % exceeds its maximum quantity of % per order', v_item.menu_item_id, v_catalog.max_quantity using errcode = '23514';
    end if;

    -- Soup pick: exactly one, required, must be an active soup owned by this vendor.
    if v_catalog.requires_soup then
      if v_item.soup_option_id is null then
        raise exception 'menu item % requires a soup selection', v_item.menu_item_id using errcode = '23514';
      end if;
      if not exists (
        select 1
        from public.vendor_soup_options so
        where so.id = v_item.soup_option_id
          and so.vendor_id = p_vendor_id
          and so.active
      ) then
        raise exception 'soup selection % is not valid for menu item %', v_item.soup_option_id, v_item.menu_item_id using errcode = '23514';
      end if;
    end if;

    if not exists (
      select 1
      from public.available_menu_items(p_campus_id, p_service_date, p_delivery_slot_id) ami
      where ami.menu_item_id = v_item.menu_item_id
        and ami.vendor_id = p_vendor_id
    ) then
      raise exception 'menu item % is not orderable for this date and slot', v_item.menu_item_id using errcode = '23514';
    end if;

    select inv.id,
           inv.quantity_total,
           inv.quantity_adjusted,
           inv.quantity_reserved,
           inv.quantity_sold,
           inv.quantity_total + inv.quantity_adjusted - inv.quantity_reserved - inv.quantity_sold as remaining_quantity
    into v_inventory
    from public.menu_item_inventory inv
    where inv.menu_item_id = v_item.menu_item_id
      and inv.service_date = p_service_date
      and inv.delivery_slot_id = p_delivery_slot_id
      and inv.active
    for update;

    if not found then
      raise exception 'inventory missing for menu item %', v_item.menu_item_id using errcode = '23514';
    end if;

    v_remaining := v_inventory.remaining_quantity;
    if v_remaining < v_item.quantity then
      raise exception 'insufficient inventory for menu item %', v_item.menu_item_id using errcode = '23514';
    end if;

    update public.menu_item_inventory
    set quantity_reserved = quantity_reserved + v_item.quantity,
        version = version + 1
    where id = v_inventory.id;

    v_food_subtotal := v_food_subtotal + (v_catalog.price_kobo * v_item.quantity);
    if v_catalog.counts_toward_spoon_limit then
      v_spoon_units := v_spoon_units + v_item.quantity;
    end if;
  end loop;

  if v_spoon_units > 3 then
    raise exception 'one takeaway package cannot contain more than three spoon-based units' using errcode = '23514';
  end if;

  if p_promotion_code is not null then
    select * into v_promo
    from public.promotions
    where code = p_promotion_code
      and active
    for update;

    if not found then
      raise exception 'promotion code is not valid' using errcode = '23514';
    end if;

    if now() < v_promo.starts_at or (v_promo.ends_at is not null and now() > v_promo.ends_at) then
      raise exception 'promotion code is not currently active' using errcode = '23514';
    end if;

    if v_food_subtotal < v_promo.min_order_kobo then
      raise exception 'order subtotal is below the promotion minimum' using errcode = '23514';
    end if;

    if (select count(*) from public.promotion_redemptions where promotion_id = v_promo.id and user_id = p_customer_id) >= v_promo.per_user_limit then
      raise exception 'promotion code usage limit reached for this user' using errcode = '23514';
    end if;

    if v_promo.total_usage_limit is not null
       and (select count(*) from public.promotion_redemptions where promotion_id = v_promo.id) >= v_promo.total_usage_limit then
      raise exception 'promotion code usage limit reached' using errcode = '23514';
    end if;

    if v_promo.discount_type = 'fixed' then
      v_discount := v_promo.discount_value;
    else
      v_discount := floor((v_food_subtotal * v_promo.discount_value) / 100.0);
      if v_promo.max_discount_kobo is not null then
        v_discount := least(v_discount, v_promo.max_discount_kobo);
      end if;
    end if;

    v_discount := least(v_discount, v_food_subtotal);
  end if;

  v_total := v_food_subtotal + v_delivery_fee + v_service_fee - v_discount;

  -- Large-order surcharge: over the standard cap, require opt-in and add the surcharge on top.
  if p_max_order_total_kobo is not null and v_total > p_max_order_total_kobo then
    if not coalesce(p_accept_large_order, false) then
      raise exception 'order total exceeds the standard maximum; large-order surcharge not accepted' using errcode = '23514';
    end if;

    v_surcharge := (
      round(v_total::numeric * coalesce(p_large_order_surcharge_bps, 0)::numeric / 10000.0)
      + greatest(coalesce(p_large_order_surcharge_flat_kobo, 0), 0)
    )::integer;
    v_total := v_total + v_surcharge;
  end if;

  insert into public.orders (
    customer_id,
    campus_id,
    vendor_id,
    service_date,
    delivery_slot_id,
    location_id,
    zone_id,
    delivery_mode,
    point_delivery,
    fulfillment_type,
    food_subtotal_kobo,
    delivery_fee_kobo,
    service_fee_kobo,
    discount_kobo,
    large_order_surcharge_kobo,
    total_kobo,
    special_instructions,
    inventory_reservation_expires_at
  )
  values (
    p_customer_id,
    p_campus_id,
    p_vendor_id,
    p_service_date,
    p_delivery_slot_id,
    p_location_id,
    v_location_zone_id,
    v_delivery_mode,
    p_point_delivery,
    case when v_is_pickup then 'pickup' else 'delivery' end,
    v_food_subtotal,
    v_delivery_fee,
    v_service_fee,
    v_discount,
    v_surcharge,
    v_total,
    nullif(btrim(coalesce(p_special_instructions, '')), ''),
    least(public.effective_ordering_cutoff_at(p_service_date, p_delivery_slot_id), now() + interval '15 minutes')
  )
  returning id, order_number into v_order_id, v_order_number;

  -- Pickup orders carry no delivery fee, so every delivery share is zero (the legacy column
  -- defaults of 7500 would otherwise leak into settlement).
  if v_is_pickup then
    update public.orders
    set platform_delivery_share_kobo = 0,
        fulfiller_delivery_share_kobo = 0
    where id = v_order_id;
  end if;

  -- Only reference v_promo (assigned) when a promo code was supplied.
  if p_promotion_code is not null then
    insert into public.promotion_redemptions (promotion_id, user_id, order_id, discount_kobo)
    values (v_promo.id, p_customer_id, v_order_id, v_discount);
  end if;

  for v_item in
    select menu_item_id::uuid, quantity::integer, customization, soup_option_id::uuid
    from jsonb_to_recordset(p_items) as x(menu_item_id uuid, quantity integer, customization jsonb, soup_option_id uuid)
  loop
    select mi.name, mi.price_kobo, mi.requires_soup, ut.code as unit_code
    into v_catalog
    from public.menu_items mi
    join public.unit_types ut on ut.id = mi.unit_type_id
    where mi.id = v_item.menu_item_id;

    insert into public.order_items (
      order_id,
      menu_item_id,
      item_name,
      unit_type,
      unit_price_kobo,
      quantity,
      line_total_kobo,
      customization,
      soup_option_id
    )
    values (
      v_order_id,
      v_item.menu_item_id,
      v_catalog.name,
      v_catalog.unit_code,
      v_catalog.price_kobo,
      v_item.quantity,
      v_catalog.price_kobo * v_item.quantity,
      case
        when v_item.customization is null or jsonb_typeof(v_item.customization) <> 'object'
          then '{}'::jsonb
        else v_item.customization
      end,
      case when v_catalog.requires_soup then v_item.soup_option_id else null end
    );
  end loop;

  insert into public.order_status_history (order_id, from_status, to_status, actor_user_id, reason)
  values (v_order_id, null, 'pending_payment', p_customer_id, 'order created and inventory reserved');

  insert into public.payments (order_id, provider, provider_reference, status, expected_amount_kobo)
  select v_order_id, 'paystack', v_order_number, 'initialized', total_kobo
  from public.orders
  where id = v_order_id;

  insert into public.outbox_events (event_type, aggregate_type, aggregate_id, payload)
  values ('order.pending_payment_created', 'order', v_order_id, jsonb_build_object('order_number', v_order_number));

  update public.idempotency_keys
  set response_status = 201,
      response_body = jsonb_build_object('order_id', v_order_id),
      resource_id = v_order_id
  where actor_user_id = p_customer_id
    and operation = 'create_order'
    and idempotency_key = p_idempotency_key;

  return v_order_id;
end;
$$;

comment on function public.create_pending_order_and_reserve_inventory(uuid, uuid, uuid, date, uuid, uuid, public.delivery_mode, jsonb, text, text, text, text, integer, integer, integer, integer, boolean, boolean, text) is 'Creates a pending-payment order, reserves inventory under row locks, enforces cutoff/spoon/per-unit-max-quantity limits and required soup selections, applies the zone delivery fee (base from campus_zones or the fee_delivery_base_kobo setting) plus the fee_point_surcharge_kobo point-delivery surcharge when p_point_delivery, a flat per-order service fee, and an optional promotion code, and for totals above the standard cap requires customer opt-in and applies a large-order surcharge (bps + flat), persisting per-item customization, chosen soup, order special instructions, point_delivery, and the surcharge, and records idempotency. On a concurrent duplicate idempotency key it returns the winning request''s order rather than creating a second one. With p_fulfillment_type = ''pickup'' (vendor must have pickup_enabled) the order has no location, zone, point surcharge or delivery fee and zero delivery shares; it is never batched or assigned to a rider.';

create or replace function public.create_paid_order_from_wallet(
  p_customer_id uuid,
  p_campus_id uuid,
  p_vendor_id uuid,
  p_service_date date,
  p_delivery_slot_id uuid,
  p_location_id uuid,
  p_delivery_mode public.delivery_mode,
  p_items jsonb,
  p_idempotency_key text,
  p_request_hash text default null,
  p_promotion_code text default null,
  p_special_instructions text default null,
  p_service_fee_kobo integer default 0,
  p_max_order_total_kobo integer default 249000,
  p_large_order_surcharge_bps integer default 150,
  p_large_order_surcharge_flat_kobo integer default 10000,
  p_accept_large_order boolean default false,
  p_point_delivery boolean default false,
  p_fulfillment_type text default 'delivery'
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_existing_resource_id uuid;
  v_location_zone_id uuid;
  v_delivery_fee integer;
  v_service_fee integer := 0;
  v_order_id uuid;
  v_order_number text;
  v_food_subtotal integer := 0;
  v_spoon_units integer := 0;
  v_delivery_mode public.delivery_mode;
  v_is_pickup boolean := coalesce(p_fulfillment_type, 'delivery') = 'pickup';
  v_item record;
  v_catalog record;
  v_inventory record;
  v_remaining integer;
  v_promo record;
  v_discount integer := 0;
  v_total integer;
  v_surcharge integer := 0;
  v_wallet_id uuid;
  v_wallet_status public.wallet_status;
  v_balance integer;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'order must contain at least one item' using errcode = '23514';
  end if;

  v_service_fee := greatest(coalesce(p_service_fee_kobo, 0), 0);

  select resource_id
  into v_existing_resource_id
  from public.idempotency_keys
  where actor_user_id = p_customer_id
    and operation = 'create_order'
    and idempotency_key = p_idempotency_key
    and expires_at > now();

  if v_existing_resource_id is not null then
    return v_existing_resource_id;
  end if;

  insert into public.idempotency_keys (
    actor_user_id, operation, idempotency_key, request_hash, expires_at
  )
  values (
    p_customer_id, 'create_order', p_idempotency_key, p_request_hash, now() + interval '24 hours'
  )
  on conflict (actor_user_id, operation, idempotency_key) do nothing;

  -- A concurrent request with the same key won the insert (and blocked us until it committed).
  -- Return the order it created instead of debiting the wallet and creating a second order.
  if not found then
    select resource_id
    into v_existing_resource_id
    from public.idempotency_keys
    where actor_user_id = p_customer_id
      and operation = 'create_order'
      and idempotency_key = p_idempotency_key;

    if v_existing_resource_id is not null then
      return v_existing_resource_id;
    end if;

    raise exception 'a concurrent order for this idempotency key is still being created; retry shortly'
      using errcode = '40001';
  end if;

  if coalesce(p_fulfillment_type, 'delivery') not in ('delivery', 'pickup') then
    raise exception 'fulfillment type must be delivery or pickup' using errcode = '23514';
  end if;

  if v_is_pickup then
    -- Self-pickup: no delivery location, zone, point surcharge or delivery fee. The vendor must
    -- have opted in to pickup (vendors.pickup_enabled) for this campus.
    if not exists (
      select 1 from public.vendors v
      where v.id = p_vendor_id and v.campus_id = p_campus_id and v.pickup_enabled
    ) then
      raise exception 'vendor does not offer pickup' using errcode = '23514';
    end if;
    p_location_id := null;
    p_point_delivery := false;
    v_location_zone_id := null;
    v_delivery_fee := 0;
  else
    select cl.zone_id,
           coalesce(cz.delivery_fee_kobo, public.platform_setting_int('fee_delivery_base_kobo', 30000))
           + case when p_point_delivery then public.platform_setting_int('fee_point_surcharge_kobo', 10000) else 0 end
    into v_location_zone_id, v_delivery_fee
    from public.campus_locations cl
    join public.campus_zones cz on cz.id = cl.zone_id
    where cl.id = p_location_id
      and cl.campus_id = p_campus_id
      and cl.active;

    if v_location_zone_id is null then
      raise exception 'delivery location is not active for campus' using errcode = '23514';
    end if;
  end if;

  if now() >= public.effective_ordering_cutoff_at(p_service_date, p_delivery_slot_id) then
    raise exception 'orders are closed for this delivery slot' using errcode = '23514';
  end if;

  select coalesce(p_delivery_mode, v.default_delivery_mode)
  into v_delivery_mode
  from public.vendors v
  where v.id = p_vendor_id
    and v.campus_id = p_campus_id
    and v.status = 'approved'
    and v.active;

  if v_delivery_mode is null then
    raise exception 'vendor is not active for campus' using errcode = '23514';
  end if;

  for v_item in
    select menu_item_id::uuid, quantity::integer, soup_option_id::uuid
    from jsonb_to_recordset(p_items) as x(menu_item_id uuid, quantity integer, soup_option_id uuid)
  loop
    if v_item.quantity <= 0 then
      raise exception 'item quantity must be positive' using errcode = '23514';
    end if;

    select mi.name,
           mi.price_kobo,
           mi.requires_soup,
           ut.code as unit_code,
           ut.counts_toward_spoon_limit,
           ut.max_quantity
    into v_catalog
    from public.menu_items mi
    join public.unit_types ut on ut.id = mi.unit_type_id
    where mi.id = v_item.menu_item_id
      and mi.vendor_id = p_vendor_id
      and mi.active
      and ut.active;

    if not found then
      raise exception 'menu item % is not active for vendor', v_item.menu_item_id using errcode = '23514';
    end if;

    if v_catalog.max_quantity is not null and v_item.quantity > v_catalog.max_quantity then
      raise exception 'menu item % exceeds its maximum quantity of % per order', v_item.menu_item_id, v_catalog.max_quantity using errcode = '23514';
    end if;

    if v_catalog.requires_soup then
      if v_item.soup_option_id is null then
        raise exception 'menu item % requires a soup selection', v_item.menu_item_id using errcode = '23514';
      end if;
      if not exists (
        select 1
        from public.vendor_soup_options so
        where so.id = v_item.soup_option_id
          and so.vendor_id = p_vendor_id
          and so.active
      ) then
        raise exception 'soup selection % is not valid for menu item %', v_item.soup_option_id, v_item.menu_item_id using errcode = '23514';
      end if;
    end if;

    if not exists (
      select 1
      from public.available_menu_items(p_campus_id, p_service_date, p_delivery_slot_id) ami
      where ami.menu_item_id = v_item.menu_item_id
        and ami.vendor_id = p_vendor_id
    ) then
      raise exception 'menu item % is not orderable for this date and slot', v_item.menu_item_id using errcode = '23514';
    end if;

    select inv.id,
           inv.quantity_total,
           inv.quantity_adjusted,
           inv.quantity_reserved,
           inv.quantity_sold,
           inv.quantity_total + inv.quantity_adjusted - inv.quantity_reserved - inv.quantity_sold as remaining_quantity
    into v_inventory
    from public.menu_item_inventory inv
    where inv.menu_item_id = v_item.menu_item_id
      and inv.service_date = p_service_date
      and inv.delivery_slot_id = p_delivery_slot_id
      and inv.active
    for update;

    if not found then
      raise exception 'inventory missing for menu item %', v_item.menu_item_id using errcode = '23514';
    end if;

    v_remaining := v_inventory.remaining_quantity;
    if v_remaining < v_item.quantity then
      raise exception 'insufficient inventory for menu item %', v_item.menu_item_id using errcode = '23514';
    end if;

    update public.menu_item_inventory
    set quantity_reserved = quantity_reserved + v_item.quantity,
        version = version + 1
    where id = v_inventory.id;

    v_food_subtotal := v_food_subtotal + (v_catalog.price_kobo * v_item.quantity);
    if v_catalog.counts_toward_spoon_limit then
      v_spoon_units := v_spoon_units + v_item.quantity;
    end if;
  end loop;

  if v_spoon_units > 3 then
    raise exception 'one takeaway package cannot contain more than three spoon-based units' using errcode = '23514';
  end if;

  if p_promotion_code is not null then
    select * into v_promo
    from public.promotions
    where code = p_promotion_code
      and active
    for update;

    if not found then
      raise exception 'promotion code is not valid' using errcode = '23514';
    end if;

    if now() < v_promo.starts_at or (v_promo.ends_at is not null and now() > v_promo.ends_at) then
      raise exception 'promotion code is not currently active' using errcode = '23514';
    end if;

    if v_food_subtotal < v_promo.min_order_kobo then
      raise exception 'order subtotal is below the promotion minimum' using errcode = '23514';
    end if;

    if (select count(*) from public.promotion_redemptions where promotion_id = v_promo.id and user_id = p_customer_id) >= v_promo.per_user_limit then
      raise exception 'promotion code usage limit reached for this user' using errcode = '23514';
    end if;

    if v_promo.total_usage_limit is not null
       and (select count(*) from public.promotion_redemptions where promotion_id = v_promo.id) >= v_promo.total_usage_limit then
      raise exception 'promotion code usage limit reached' using errcode = '23514';
    end if;

    if v_promo.discount_type = 'fixed' then
      v_discount := v_promo.discount_value;
    else
      v_discount := floor((v_food_subtotal * v_promo.discount_value) / 100.0);
      if v_promo.max_discount_kobo is not null then
        v_discount := least(v_discount, v_promo.max_discount_kobo);
      end if;
    end if;

    v_discount := least(v_discount, v_food_subtotal);
  end if;

  v_total := v_food_subtotal + v_delivery_fee + v_service_fee - v_discount;

  if p_max_order_total_kobo is not null and v_total > p_max_order_total_kobo then
    if not coalesce(p_accept_large_order, false) then
      raise exception 'order total exceeds the standard maximum; large-order surcharge not accepted' using errcode = '23514';
    end if;

    v_surcharge := (
      round(v_total::numeric * coalesce(p_large_order_surcharge_bps, 0)::numeric / 10000.0)
      + greatest(coalesce(p_large_order_surcharge_flat_kobo, 0), 0)
    )::integer;
    v_total := v_total + v_surcharge;
  end if;

  -- ---- wallet leg ---------------------------------------------------------------
  v_wallet_id := public.ensure_customer_wallet(p_customer_id);

  select status, balance_kobo
  into v_wallet_status, v_balance
  from public.wallets
  where id = v_wallet_id
  for update;

  if v_wallet_status = 'frozen' then
    raise exception 'wallet is frozen and cannot pay for orders' using errcode = '23514';
  end if;

  if v_balance < v_total then
    raise exception 'wallet balance is insufficient for this order'
      using errcode = 'MDW01',
            detail = jsonb_build_object(
              'balanceKobo', v_balance,
              'requiredKobo', v_total,
              'shortfallKobo', v_total - v_balance
            )::text;
  end if;

  insert into public.orders (
    customer_id, campus_id, vendor_id, service_date, delivery_slot_id, location_id,
    zone_id, delivery_mode, point_delivery, fulfillment_type, food_subtotal_kobo, delivery_fee_kobo, service_fee_kobo,
    discount_kobo, large_order_surcharge_kobo, total_kobo, special_instructions,
    payment_method, order_status, paid_at, inventory_reservation_expires_at
  )
  values (
    p_customer_id, p_campus_id, p_vendor_id, p_service_date, p_delivery_slot_id, p_location_id,
    v_location_zone_id, v_delivery_mode, p_point_delivery, case when v_is_pickup then 'pickup' else 'delivery' end, v_food_subtotal, v_delivery_fee, v_service_fee,
    v_discount, v_surcharge, v_total, nullif(btrim(coalesce(p_special_instructions, '')), ''),
    'wallet', 'paid', now(),
    public.effective_ordering_cutoff_at(p_service_date, p_delivery_slot_id)
  )
  returning id, order_number into v_order_id, v_order_number;

  -- Pickup orders carry no delivery fee, so every delivery share is zero (the legacy column
  -- defaults of 7500 would otherwise leak into settlement).
  if v_is_pickup then
    update public.orders
    set platform_delivery_share_kobo = 0,
        fulfiller_delivery_share_kobo = 0
    where id = v_order_id;
  end if;

  perform public.append_wallet_ledger_entry(
    v_wallet_id,
    'order_payment',
    -v_total,
    v_order_id,
    v_order_number,
    p_customer_id,
    'order paid from wallet balance',
    jsonb_build_object('order_number', v_order_number)
  );

  if p_promotion_code is not null then
    insert into public.promotion_redemptions (promotion_id, user_id, order_id, discount_kobo)
    values (v_promo.id, p_customer_id, v_order_id, v_discount);
  end if;

  for v_item in
    select menu_item_id::uuid, quantity::integer, customization, soup_option_id::uuid
    from jsonb_to_recordset(p_items) as x(menu_item_id uuid, quantity integer, customization jsonb, soup_option_id uuid)
  loop
    select mi.name, mi.price_kobo, mi.requires_soup, ut.code as unit_code
    into v_catalog
    from public.menu_items mi
    join public.unit_types ut on ut.id = mi.unit_type_id
    where mi.id = v_item.menu_item_id;

    insert into public.order_items (
      order_id, menu_item_id, item_name, unit_type, unit_price_kobo,
      quantity, line_total_kobo, customization, soup_option_id
    )
    values (
      v_order_id, v_item.menu_item_id, v_catalog.name, v_catalog.unit_code, v_catalog.price_kobo,
      v_item.quantity, v_catalog.price_kobo * v_item.quantity,
      case
        when v_item.customization is null or jsonb_typeof(v_item.customization) <> 'object'
          then '{}'::jsonb
        else v_item.customization
      end,
      case when v_catalog.requires_soup then v_item.soup_option_id else null end
    );
  end loop;

  -- Reservation → sold, exactly as mark_verified_payment_successful does for card orders.
  update public.menu_item_inventory inv
  set quantity_reserved = inv.quantity_reserved - oi.quantity,
      quantity_sold = inv.quantity_sold + oi.quantity,
      version = inv.version + 1
  from public.order_items oi
  where oi.order_id = v_order_id
    and inv.menu_item_id = oi.menu_item_id
    and inv.service_date = p_service_date
    and inv.delivery_slot_id = p_delivery_slot_id;

  insert into public.order_status_history (order_id, from_status, to_status, actor_user_id, reason)
  values (v_order_id, null, 'paid', p_customer_id, 'order paid from wallet balance');

  -- One uniform money path: wallet orders still get a payments row, so admin payment
  -- lists, settlements and audit keep working without a second, invisible ledger.
  insert into public.payments (
    order_id, provider, provider_reference, provider_transaction_id, status,
    expected_amount_kobo, paid_amount_kobo, verified_at, paid_at
  )
  values (
    v_order_id, 'wallet', v_order_number, v_order_number, 'successful',
    v_total, v_total, now(), now()
  );

  perform public.add_paid_order_to_batch(v_order_id);

  insert into public.outbox_events (event_type, aggregate_type, aggregate_id, payload)
  values (
    'payment.successful',
    'order',
    v_order_id,
    jsonb_build_object('provider_reference', v_order_number, 'payment_method', 'wallet')
  );

  update public.idempotency_keys
  set response_status = 201,
      response_body = jsonb_build_object('order_id', v_order_id),
      resource_id = v_order_id
  where actor_user_id = p_customer_id
    and operation = 'create_order'
    and idempotency_key = p_idempotency_key;

  return v_order_id;
end;
$$;

comment on function public.create_paid_order_from_wallet(uuid, uuid, uuid, date, uuid, uuid, public.delivery_mode, jsonb, text, text, text, text, integer, integer, integer, integer, boolean, boolean, text) is 'Creates an order already paid from the customer wallet in one transaction: reserves inventory under row locks with the same cutoff/spoon/max-quantity/soup/promotion/surcharge rules as the pending path, applies the zone delivery fee (base from campus_zones or the fee_delivery_base_kobo setting) plus the fee_point_surcharge_kobo point-delivery surcharge when p_point_delivery, locks and debits the wallet (SQLSTATE MDW01 when short), inserts the order at paid, sells the reservation through, batches it, writes a wallet payments row and emits payment.successful. On a concurrent duplicate idempotency key it returns the winning request''s order instead of debiting the wallet twice. With p_fulfillment_type = ''pickup'' (vendor must have pickup_enabled) the order has no location, zone, point surcharge or delivery fee and zero delivery shares; it is never batched or assigned to a rider.';

create or replace function public.add_paid_order_to_batch(p_order_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_batch_id uuid;
begin
  select * into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order % not found', p_order_id using errcode = 'P0002';
  end if;

  -- Self-pickup orders never enter a delivery batch (no zone, no rider).
  if v_order.fulfillment_type = 'pickup' then
    return null;
  end if;

  if v_order.order_status not in ('paid', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'confirmed', 'administratively_completed') then
    raise exception 'only paid or operational orders can be batched' using errcode = '23514';
  end if;

  insert into public.delivery_batches (
    campus_id,
    vendor_id,
    service_date,
    delivery_slot_id,
    zone_id,
    batch_number,
    delivery_mode,
    cutoff_at
  )
  values (
    v_order.campus_id,
    v_order.vendor_id,
    v_order.service_date,
    v_order.delivery_slot_id,
    v_order.zone_id,
    'MDB-' || to_char(v_order.service_date, 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8)),
    v_order.delivery_mode,
    public.effective_ordering_cutoff_at(v_order.service_date, v_order.delivery_slot_id)
  )
  on conflict (campus_id, vendor_id, service_date, delivery_slot_id, zone_id, delivery_mode)
  do update set updated_at = now()
  returning id into v_batch_id;

  insert into public.delivery_batch_orders (batch_id, order_id)
  values (v_batch_id, p_order_id)
  on conflict (order_id) do nothing;

  update public.delivery_batches db
  set order_count = batch_counts.order_count,
      delivery_earnings_kobo = (
        select coalesce(sum(o.rider_delivery_share_kobo), 0)
        from public.delivery_batch_orders dbo
        join public.orders o on o.id = dbo.order_id
        where dbo.batch_id = v_batch_id
      )
  from (
    select batch_id, count(*)::integer as order_count
    from public.delivery_batch_orders
    where batch_id = v_batch_id
    group by batch_id
  ) batch_counts
  where db.id = batch_counts.batch_id;

  return v_batch_id;
end;
$$;

comment on function public.add_paid_order_to_batch(uuid) is 'Adds one paid delivery order to its logical delivery batch and recalculates batch delivery earnings as the sum of the batch orders'' resolved rider delivery shares. Self-pickup orders are never batched (returns null).';

create or replace function public.transition_order_status(
  p_order_id uuid,
  p_to_status public.order_status,
  p_actor_user_id uuid default auth.uid(),
  p_reason text default null,
  p_request_id text default null,
  p_metadata jsonb default '{}'::jsonb,
  p_food_was_ready boolean default true
)
returns public.order_status
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from_status public.order_status;
  v_fulfillment text;
begin
  select order_status, fulfillment_type into v_from_status, v_fulfillment
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order % not found', p_order_id using errcode = 'P0002';
  end if;

  if v_from_status = p_to_status then
    return p_to_status;
  end if;

  if not (
    (v_from_status = 'pending_payment' and p_to_status in ('paid', 'expired', 'cancelled')) or
    (v_from_status = 'paid' and p_to_status in ('ready', 'cancelled', 'refunded')) or
    (v_from_status = 'ready' and p_to_status = 'out_for_delivery' and v_fulfillment = 'delivery') or
    (v_from_status = 'ready' and p_to_status = 'delivered' and v_fulfillment = 'pickup') or
    (v_from_status = 'ready' and p_to_status = 'cancelled') or
    (v_from_status = 'out_for_delivery' and p_to_status in ('delivered', 'cancelled')) or
    (v_from_status = 'delivered' and p_to_status in ('administratively_completed', 'refunded')) or
    (v_from_status = 'administratively_completed' and p_to_status = 'refunded')
  ) then
    raise exception 'invalid order status transition from % to %', v_from_status, p_to_status using errcode = '23514';
  end if;

  update public.orders
  set order_status = p_to_status,
      delivered_at = case when p_to_status = 'delivered' then now() else delivered_at end,
      confirmed_at = case when p_to_status = 'administratively_completed' then now() else confirmed_at end,
      cancelled_at = case when p_to_status in ('cancelled', 'expired') then now() else cancelled_at end,
      cancellation_reason = case when p_to_status in ('cancelled', 'expired') then p_reason else cancellation_reason end,
      ready_at = case when p_to_status = 'ready' then now() else ready_at end,
      rider_confirmed_ready = case when p_to_status = 'out_for_delivery' then p_food_was_ready else rider_confirmed_ready end
  where id = p_order_id;

  insert into public.order_status_history (
    order_id,
    from_status,
    to_status,
    actor_user_id,
    reason,
    request_id,
    metadata
  )
  values (
    p_order_id,
    v_from_status,
    p_to_status,
    p_actor_user_id,
    p_reason,
    p_request_id,
    coalesce(p_metadata, '{}'::jsonb)
  );

  insert into public.outbox_events (event_type, aggregate_type, aggregate_id, payload)
  values (
    'order.' || p_to_status::text,
    'order',
    p_order_id,
    jsonb_build_object('from_status', v_from_status::text, 'to_status', p_to_status::text)
  );

  -- Resolve the rider/vendor/platform delivery split at the moment the order is delivered.
  -- delivered_at was set to now() by the UPDATE above, which resolve_order_delivery_shares reads.
  if p_to_status = 'delivered' then
    if v_fulfillment = 'pickup' then
      -- No delivery fee on a pickup order: every share is zero and there is nothing to resolve.
      update public.orders
      set rider_delivery_share_kobo = 0,
          vendor_delivery_share_kobo = 0,
          platform_delivery_share_kobo = 0
      where id = p_order_id;
    else
      perform public.resolve_order_delivery_shares(p_order_id);
    end if;
  end if;

  return p_to_status;
end;
$$;

comment on function public.transition_order_status(uuid, public.order_status, uuid, text, text, jsonb, boolean) is 'Transitions an order through the collapsed status matrix (paid -> ready; delivered terminal), appends status history, and emits an outbox event for every state change. Delivery orders go ready -> out_for_delivery -> delivered and resolve the rider/vendor/platform split on delivered; pickup orders go ready -> delivered directly with all delivery shares zero.';

create or replace function public.confirm_pickup_handover(
  p_order_id uuid,
  p_vendor_id uuid,
  p_code text,
  p_actor_user_id uuid default auth.uid()
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order record;
begin
  select id, fulfillment_type, order_status, delivery_code, pickup_code_attempts
  into v_order
  from public.orders
  where id = p_order_id
    and vendor_id = p_vendor_id
  for update;

  if not found then
    raise exception 'order % not found', p_order_id using errcode = 'P0002';
  end if;

  if v_order.fulfillment_type <> 'pickup' then
    raise exception 'order % is not a pickup order', p_order_id using errcode = '23514';
  end if;

  if v_order.order_status <> 'ready' then
    raise exception 'order % is not ready for pickup', p_order_id using errcode = '23514';
  end if;

  if v_order.pickup_code_attempts >= 5 then
    return 'locked';
  end if;

  -- A mismatch is reported through the return value (not an exception) so the attempt counter
  -- update commits instead of rolling back with the failed call.
  if v_order.delivery_code is null or v_order.delivery_code <> btrim(coalesce(p_code, '')) then
    update public.orders
    set pickup_code_attempts = pickup_code_attempts + 1
    where id = p_order_id;
    return 'invalid_code';
  end if;

  perform public.transition_order_status(
    p_order_id,
    'delivered',
    p_actor_user_id,
    'pickup handover confirmed by vendor'
  );

  return 'ok';
end;
$$;

comment on function public.confirm_pickup_handover(uuid, uuid, text, uuid) is 'Vendor hands a ready pickup order to the customer: verifies the customer''s 4-digit code and moves ready -> delivered. Returns ok, invalid_code (attempt counted) or locked (5 failed attempts; an admin must complete the order). Raises for unknown, non-pickup or not-ready orders.';

commit;
