begin;

-- Vendor pickup hours. Optional daily collection window (Africa/Lagos wall-clock) for self-pickup
-- orders. Both null = no stated hours (pickup is always offered while pickup_enabled).

alter table public.vendors
  add column if not exists pickup_opens_at time,
  add column if not exists pickup_closes_at time;

alter table public.vendors
  drop constraint if exists vendors_pickup_hours_valid;
alter table public.vendors
  add constraint vendors_pickup_hours_valid check (
    (pickup_opens_at is null and pickup_closes_at is null)
    or (pickup_opens_at is not null and pickup_closes_at is not null and pickup_opens_at < pickup_closes_at)
  );

comment on column public.vendors.pickup_opens_at is 'Start of the daily self-pickup collection window (Africa/Lagos). Null with pickup_closes_at = no stated hours.';
comment on column public.vendors.pickup_closes_at is 'End of the daily self-pickup collection window (Africa/Lagos). Pickup orders for today are refused once this time has passed.';

commit;
