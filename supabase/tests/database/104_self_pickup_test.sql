begin;

create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(16);

-- Self-pickup orders: creation through the real RPC, the shape constraint, the ready -> delivered
-- handover (code check + lockout) and batching exclusion. Reuses the seed rows the other order
-- tests use: customer aaaaaaaa-...-aaa1, campus 1111..., vendor 3111...111, slot 5111...113,
-- location 2211...111, zone 2111...111, Jollof 6111...111 (price 80000).

update public.campus_zones set delivery_fee_kobo = 30000
where id = '21111111-1111-1111-1111-111111111111';

-- 1. A vendor that has not opted in cannot take pickup orders.
select throws_ok(
  $$select public.create_pending_order_and_reserve_inventory(
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', '11111111-1111-1111-1111-111111111111',
      '31111111-1111-1111-1111-111111111111', current_date + 2,
      '51111111-1111-1111-1111-111111111113', null, null,
      '[{"menu_item_id":"61111111-1111-1111-1111-111111111111","quantity":1}]'::jsonb,
      'pgtap-pickup-off', 'hash-pickup-off', p_fulfillment_type => 'pickup')$$,
  '23514',
  'vendor does not offer pickup',
  'pickup is rejected for a vendor without pickup_enabled'
);

-- 2. An unknown fulfillment type is rejected.
select throws_ok(
  $$select public.create_pending_order_and_reserve_inventory(
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', '11111111-1111-1111-1111-111111111111',
      '31111111-1111-1111-1111-111111111111', current_date + 2,
      '51111111-1111-1111-1111-111111111113', '22111111-1111-1111-1111-111111111111', null,
      '[{"menu_item_id":"61111111-1111-1111-1111-111111111111","quantity":1}]'::jsonb,
      'pgtap-pickup-bad', 'hash-pickup-bad', p_fulfillment_type => 'teleport')$$,
  '23514',
  'fulfillment type must be delivery or pickup',
  'an unknown fulfillment type is rejected'
);

update public.vendors set pickup_enabled = true where id = '31111111-1111-1111-1111-111111111111';

-- 3-8. Pickup order through the pending-payment RPC (the point flag must be ignored).
create temp table _pickup on commit drop as
select public.create_pending_order_and_reserve_inventory(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', '11111111-1111-1111-1111-111111111111',
  '31111111-1111-1111-1111-111111111111', current_date + 2,
  '51111111-1111-1111-1111-111111111113', null, null,
  '[{"menu_item_id":"61111111-1111-1111-1111-111111111111","quantity":1}]'::jsonb,
  'pgtap-pickup-ok', 'hash-pickup-ok', p_point_delivery => true, p_fulfillment_type => 'pickup'
) as order_id;

select is((select fulfillment_type from public.orders where id = (select order_id from _pickup)), 'pickup', 'order is stored as pickup');
select is((select location_id from public.orders where id = (select order_id from _pickup)), null, 'pickup order has no location');
select is((select zone_id from public.orders where id = (select order_id from _pickup)), null, 'pickup order has no zone');
select is((select delivery_fee_kobo from public.orders where id = (select order_id from _pickup)), 0, 'pickup order has no delivery fee');
select is((select point_delivery from public.orders where id = (select order_id from _pickup)), false, 'point surcharge is ignored for pickup');
select is(
  (select total_kobo from public.orders where id = (select order_id from _pickup)),
  (select food_subtotal_kobo + service_fee_kobo from public.orders where id = (select order_id from _pickup)),
  'pickup total is food + service fee only'
);

-- 9. Delivery orders are unchanged: an 18-argument call still binds and charges the zone fee.
create temp table _delivery on commit drop as
select public.create_pending_order_and_reserve_inventory(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', '11111111-1111-1111-1111-111111111111',
  '31111111-1111-1111-1111-111111111111', current_date + 3,
  '51111111-1111-1111-1111-111111111113', '22111111-1111-1111-1111-111111111111', 'meal_direct_rider',
  '[{"menu_item_id":"61111111-1111-1111-1111-111111111111","quantity":1}]'::jsonb,
  'pgtap-delivery-ok', 'hash-delivery-ok'
) as order_id;

select is(
  (select delivery_fee_kobo || ':' || fulfillment_type from public.orders where id = (select order_id from _delivery)),
  '30000:delivery',
  'a delivery order still pays the zone delivery fee'
);

-- Lifecycle fixtures inserted at paid (pickup: no location/zone; delivery: for negative cases).
insert into public.orders (
  id, order_number, customer_id, campus_id, vendor_id, service_date, delivery_slot_id,
  location_id, zone_id, order_status, delivery_mode, fulfillment_type, delivery_code,
  food_subtotal_kobo, delivery_fee_kobo, discount_kobo, total_kobo
) values
  ('cccccccc-cccc-cccc-cccc-cccccccc0401', 'MD-TEST-PICKUP-A', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
   '11111111-1111-1111-1111-111111111111', '31111111-1111-1111-1111-111111111111', current_date + 1,
   '51111111-1111-1111-1111-111111111113', null, null, 'paid', 'vendor_delivery', 'pickup', '4821',
   100000, 0, 0, 100000),
  ('cccccccc-cccc-cccc-cccc-cccccccc0402', 'MD-TEST-PICKUP-B', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
   '11111111-1111-1111-1111-111111111111', '31111111-1111-1111-1111-111111111111', current_date + 1,
   '51111111-1111-1111-1111-111111111113', null, null, 'paid', 'vendor_delivery', 'pickup', '7305',
   100000, 0, 0, 100000),
  ('cccccccc-cccc-cccc-cccc-cccccccc0403', 'MD-TEST-DELIV-C', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1',
   '11111111-1111-1111-1111-111111111111', '31111111-1111-1111-1111-111111111111', current_date + 1,
   '51111111-1111-1111-1111-111111111113', '22111111-1111-1111-1111-111111111111',
   '21111111-1111-1111-1111-111111111111', 'paid', 'meal_direct_rider', 'delivery', '1111',
   100000, 30000, 0, 130000);

-- 10. Pickup orders are never batched.
select is(public.add_paid_order_to_batch('cccccccc-cccc-cccc-cccc-cccccccc0401'), null, 'a pickup order is not batched');

select transition_order_status('cccccccc-cccc-cccc-cccc-cccccccc0401'::uuid, 'ready');

-- 11. A pickup order cannot go out for delivery.
select throws_ok(
  $$select transition_order_status('cccccccc-cccc-cccc-cccc-cccccccc0401'::uuid, 'out_for_delivery')$$,
  '23514',
  'invalid order status transition from ready to out_for_delivery',
  'a pickup order cannot be sent out for delivery'
);

-- 12. A wrong code is rejected and counted.
select is(
  public.confirm_pickup_handover('cccccccc-cccc-cccc-cccc-cccccccc0401', '31111111-1111-1111-1111-111111111111', '0000'),
  'invalid_code',
  'a wrong handover code is rejected'
);

-- 13. The right code completes the handover: delivered with every delivery share zero.
select is(
  public.confirm_pickup_handover('cccccccc-cccc-cccc-cccc-cccccccc0401', '31111111-1111-1111-1111-111111111111', '4821'),
  'ok',
  'the right handover code completes the order'
);
select is(
  (select order_status::text || ':' || rider_delivery_share_kobo || ':' || vendor_delivery_share_kobo || ':' || platform_delivery_share_kobo
     from public.orders where id = 'cccccccc-cccc-cccc-cccc-cccccccc0401'),
  'delivered:0:0:0',
  'a handed-over pickup order is delivered with zero delivery shares'
);

-- 14. Five wrong codes lock the order, even for the right code afterwards.
select transition_order_status('cccccccc-cccc-cccc-cccc-cccccccc0402'::uuid, 'ready');
select public.confirm_pickup_handover('cccccccc-cccc-cccc-cccc-cccccccc0402', '31111111-1111-1111-1111-111111111111', g::text)
from generate_series(1000, 1004) as g;
select is(
  public.confirm_pickup_handover('cccccccc-cccc-cccc-cccc-cccccccc0402', '31111111-1111-1111-1111-111111111111', '7305'),
  'locked',
  'the order locks after five wrong codes'
);

-- 15. The handover RPC refuses delivery orders.
select throws_ok(
  $$select public.confirm_pickup_handover('cccccccc-cccc-cccc-cccc-cccccccc0403', '31111111-1111-1111-1111-111111111111', '1111')$$,
  '23514',
  'order cccccccc-cccc-cccc-cccc-cccccccc0403 is not a pickup order',
  'handover is only for pickup orders'
);

select * from finish();
rollback;
