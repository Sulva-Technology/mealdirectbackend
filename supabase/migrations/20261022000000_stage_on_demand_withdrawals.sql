begin;

-- Run before the withdrawal schema migration on databases adopting it now.
-- Its default insert preserves this value, so daily settlements keep running
-- until operations explicitly configures a cutover date.
insert into public.platform_settings (key, value, description)
values (
  'on_demand_payouts_start_date',
  'null'::jsonb,
  'Service date (YYYY-MM-DD) from which vendor/rider earnings are paid by on-demand withdrawal instead of daily settlements.'
)
on conflict (key) do nothing;

comment on column public.platform_settings.value is
  'Raw jsonb. Integer settings store a bare JSON number; the on-demand payout cutover uses a YYYY-MM-DD string or JSON null.';

commit;
