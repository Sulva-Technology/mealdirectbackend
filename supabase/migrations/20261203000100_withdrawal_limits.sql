begin;

-- Withdrawal abuse limits.
--
--   1) First-withdrawal hold. A vendor or rider with no paid settlement yet waits
--      withdrawal_first_hold_minutes (default 24h) after delivery instead of the usual short
--      hold. This gives refunds, chargebacks and fraud review time before a brand-new account
--      can cash out (e.g. fake orders paid with a stolen card).
--   2) Daily cap. At most withdrawal_daily_max_kobo (default ₦1,000,000) per beneficiary per
--      Lagos day across non-cancelled on-demand withdrawals. 0 turns the cap off. A request
--      over the remaining cap is refused (outcome 'over_limit') rather than part-paid, so
--      settlement totals always equal their lines; operations can raise the setting.

insert into public.platform_settings (key, value, description)
values
  (
    'withdrawal_first_hold_minutes',
    to_jsonb(1440),
    'Minutes after delivery before a beneficiary with no paid settlement yet can withdraw that order''s earnings (the usual withdrawal_hold_minutes applies afterwards).'
  ),
  (
    'withdrawal_daily_max_kobo',
    to_jsonb(100000000),
    'Most a vendor or rider may withdraw per Lagos day, in kobo. 0 = no cap.'
  )
on conflict (key) do nothing;

create or replace function public.withdrawal_hold_minutes(p_vendor_id uuid, p_rider_id uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case
    when exists (
      select 1
      from public.settlements s
      where s.status = 'paid'
        and (
          (p_vendor_id is not null and s.vendor_id = p_vendor_id)
          or (p_rider_id is not null and s.rider_id = p_rider_id)
        )
    ) then public.platform_setting_int('withdrawal_hold_minutes', 120)
    else greatest(
      public.platform_setting_int('withdrawal_hold_minutes', 120),
      public.platform_setting_int('withdrawal_first_hold_minutes', 1440)
    )
  end;
$$;

comment on function public.withdrawal_hold_minutes(uuid, uuid) is 'Hold (minutes after delivery) that applies to this beneficiary: the longer first-withdrawal hold until they have a paid settlement, then the normal hold.';

create or replace function public.withdrawal_today_total_kobo(p_vendor_id uuid, p_rider_id uuid)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(s.payable_kobo), 0)::integer
  from public.settlements s
  where s.kind = 'on_demand'
    and s.status <> 'cancelled'
    and s.settlement_date = (now() at time zone 'Africa/Lagos')::date
    and (
      (p_vendor_id is not null and s.vendor_id = p_vendor_id)
      or (p_rider_id is not null and s.rider_id = p_rider_id)
    );
$$;

comment on function public.withdrawal_today_total_kobo(uuid, uuid) is 'Sum of today''s (Lagos) non-cancelled on-demand withdrawals for the beneficiary, in kobo.';

-- request_withdrawal: identical to 20261022000100 except the hold comes from
-- withdrawal_hold_minutes() and the daily cap is enforced before the settlement is created.
--   outcome 'over_limit' -> amount_kobo is what is still allowed today.
create or replace function public.request_withdrawal(
  p_vendor_id uuid,
  p_rider_id uuid,
  p_requested_by uuid
)
returns table (outcome text, settlement_id uuid, amount_kobo integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_campus_id uuid;
  v_cutoff timestamptz;
  v_min integer;
  v_limit integer;
  v_remaining integer;
  v_available integer;
  v_settlement_id uuid;
  v_food integer;
  v_delivery integer;
  v_service integer;
  v_refunds integer;
  v_lines jsonb;
begin
  if (p_vendor_id is null) = (p_rider_id is null) then
    raise exception 'exactly one of vendor or rider is required' using errcode = '22023';
  end if;

  if public.on_demand_payouts_start_date() is null then
    return query select 'disabled'::text, null::uuid, 0;
    return;
  end if;

  if p_vendor_id is not null then
    select v.campus_id into v_campus_id from public.vendors v where v.id = p_vendor_id for update;
    if v_campus_id is null then
      raise exception 'vendor % not found', p_vendor_id using errcode = 'P0002';
    end if;
    if not exists (
      select 1 from public.vendor_payout_accounts vpa
      where vpa.vendor_id = p_vendor_id
        and vpa.active
        and vpa.paystack_recipient_code is not null
        and vpa.admin_review_status = 'approved'
    ) then
      return query select 'no_payout_account'::text, null::uuid, 0;
      return;
    end if;
  else
    select r.campus_id into v_campus_id from public.riders r where r.id = p_rider_id for update;
    if v_campus_id is null then
      raise exception 'rider % not found', p_rider_id using errcode = 'P0002';
    end if;
    if not exists (
      select 1 from public.rider_payout_accounts rpa
      where rpa.rider_id = p_rider_id
        and rpa.active
        and rpa.paystack_recipient_code is not null
        and rpa.admin_review_status = 'approved'
    ) then
      return query select 'no_payout_account'::text, null::uuid, 0;
      return;
    end if;
  end if;

  v_cutoff := now() - make_interval(mins => public.withdrawal_hold_minutes(p_vendor_id, p_rider_id));
  v_min := public.platform_setting_int('withdrawal_min_kobo', 100000);

  -- Snapshot the lines once so the settlement totals and its lines can never disagree, even if
  -- a refund lands while this runs.
  if p_vendor_id is not null then
    select coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) into v_lines
    from public.vendor_withdrawable_lines(p_vendor_id, v_cutoff) l;
  else
    select coalesce(jsonb_agg(to_jsonb(l)), '[]'::jsonb) into v_lines
    from public.rider_withdrawable_lines(p_rider_id, v_cutoff) l;
  end if;

  select
    coalesce(sum(wl.amount_kobo) filter (where wl.line_type = 'food'), 0),
    coalesce(sum(wl.amount_kobo) filter (where wl.line_type in ('vendor_delivery', 'rider_delivery')), 0),
    coalesce(sum(wl.amount_kobo) filter (where wl.line_type = 'service_fee'), 0),
    coalesce(-sum(wl.amount_kobo) filter (where wl.line_type = 'refund'), 0)
  into v_food, v_delivery, v_service, v_refunds
  from jsonb_to_recordset(v_lines)
    as wl(order_id uuid, line_type text, amount_kobo integer, description text);

  v_available := v_food + v_delivery + v_service - v_refunds;

  if v_available < greatest(v_min, 1) then
    return query select 'below_minimum'::text, null::uuid, v_available;
    return;
  end if;

  v_limit := public.platform_setting_int('withdrawal_daily_max_kobo', 100000000);
  if v_limit > 0 then
    v_remaining := greatest(v_limit - public.withdrawal_today_total_kobo(p_vendor_id, p_rider_id), 0);
    if v_available > v_remaining then
      return query select 'over_limit'::text, null::uuid, v_remaining;
      return;
    end if;
  end if;

  insert into public.settlements (
    campus_id,
    vendor_id,
    rider_id,
    settlement_date,
    kind,
    status,
    gross_food_amount_kobo,
    delivery_earnings_kobo,
    service_fee_kobo,
    refunds_kobo,
    payable_kobo,
    created_by
  )
  values (
    v_campus_id,
    p_vendor_id,
    p_rider_id,
    (now() at time zone 'Africa/Lagos')::date,
    'on_demand',
    'approved',
    v_food,
    v_delivery,
    v_service,
    v_refunds,
    v_available,
    p_requested_by
  )
  returning id into v_settlement_id;

  insert into public.settlement_lines (settlement_id, order_id, line_type, amount_kobo, description)
  select v_settlement_id, wl.order_id, wl.line_type, wl.amount_kobo, wl.description
  from jsonb_to_recordset(v_lines)
    as wl(order_id uuid, line_type text, amount_kobo integer, description text);

  return query select 'created'::text, v_settlement_id, v_available;
end;
$$;

comment on function public.request_withdrawal(uuid, uuid, uuid) is 'Creates an approved on-demand settlement from the beneficiary''s withdrawable lines (past their hold, not yet settled) when it meets the minimum, fits the daily cap, and an approved payout account exists.';

commit;
