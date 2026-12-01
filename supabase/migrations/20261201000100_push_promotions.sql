begin;

alter table public.notification_preferences
  add column promotional_push_enabled boolean not null default false;

create table public.push_promotions (
  id uuid primary key default gen_random_uuid(),
  created_by uuid references public.profiles(id) on delete set null,
  idempotency_key text not null,
  campus_id uuid references public.campuses(id) on delete restrict,
  title text not null,
  body text not null,
  queued_count integer not null default 0 check (queued_count >= 0),
  created_at timestamptz not null default now(),
  unique (created_by, idempotency_key)
);

alter table public.push_promotions enable row level security;
revoke all on public.push_promotions from anon, authenticated;
grant select, insert, update on public.push_promotions to service_role;

commit;
