begin;

-- Withdrawal fee, charged to the vendor or rider.
--
-- Paystack bills Meal Direct for each transfer (NGN: ₦10 up to ₦5,000, ₦25 up to ₦50,000,
-- ₦50 above). On-demand withdrawals pass that cost on: the fee is taken from the amount sent,
-- recorded as a negative settlement adjustment plus a 'withdrawal_fee' line, so the payable
-- amount is exactly what reaches the bank. Set a tier to 0 to absorb that tier's fee instead.
-- A cancelled/failed withdrawal cancels the settlement, so the fee is never kept on a failure.

insert into public.platform_settings (key, value, description)
values
  ('withdrawal_fee_small_kobo', to_jsonb(1000), 'Withdrawal fee in kobo for amounts up to ₦5,000 (Paystack transfer fee).'),
  ('withdrawal_fee_medium_kobo', to_jsonb(2500), 'Withdrawal fee in kobo for amounts from ₦5,001 to ₦50,000.'),
  ('withdrawal_fee_large_kobo', to_jsonb(5000), 'Withdrawal fee in kobo for amounts above ₦50,000.')
on conflict (key) do nothing;

create or replace function public.withdrawal_fee_kobo(p_amount_kobo integer)
returns integer
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p_amount_kobo is null or p_amount_kobo <= 0 then 0
    when p_amount_kobo <= 500000 then greatest(public.platform_setting_int('withdrawal_fee_small_kobo', 1000), 0)
    when p_amount_kobo <= 5000000 then greatest(public.platform_setting_int('withdrawal_fee_medium_kobo', 2500), 0)
    else greatest(public.platform_setting_int('withdrawal_fee_large_kobo', 5000), 0)
  end;
$$;

comment on function public.withdrawal_fee_kobo(integer) is 'Fee charged to the vendor/rider for withdrawing this gross amount (mirrors Paystack''s NGN transfer fee tiers; configurable per tier).';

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
  v_fee integer;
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

  -- Paystack charges Meal Direct for every transfer; the vendor/rider bears that cost. It is
  -- recorded as a negative adjustment (and a fee line) so payable = what actually reaches the
  -- bank, and the settlement still satisfies settlements_payable_formula.
  v_fee := public.withdrawal_fee_kobo(v_available);
  if v_available - v_fee < 1 then
    return query select 'below_minimum'::text, null::uuid, v_available;
    return;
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
    adjustments_kobo,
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
    -v_fee,
    v_available - v_fee,
    p_requested_by
  )
  returning id into v_settlement_id;

  insert into public.settlement_lines (settlement_id, order_id, line_type, amount_kobo, description)
  select v_settlement_id, wl.order_id, wl.line_type, wl.amount_kobo, wl.description
  from jsonb_to_recordset(v_lines)
    as wl(order_id uuid, line_type text, amount_kobo integer, description text);

  if v_fee > 0 then
    insert into public.settlement_lines (settlement_id, order_id, line_type, amount_kobo, description)
    values (v_settlement_id, null, 'withdrawal_fee', -v_fee, 'Withdrawal transfer fee');
  end if;

  return query select 'created'::text, v_settlement_id, v_available - v_fee;
end;
$$;

comment on function public.request_withdrawal(uuid, uuid, uuid) is 'Creates an approved on-demand settlement from the beneficiary''s withdrawable lines (past their hold, not yet settled) when it meets the minimum, fits the daily cap, and an approved payout account exists. The withdrawal fee is deducted: payable = earnings - fee, and the returned amount is what is sent to the bank.';

commit;
