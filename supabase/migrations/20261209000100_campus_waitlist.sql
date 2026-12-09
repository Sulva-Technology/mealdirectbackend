begin;

-- Campus waitlist. Students (and kitchens and riders) at campuses Meal Direct does not serve
-- yet sign up from the landing page; a campus opens once enough people have asked for it.
-- Each signup also answers a four-question demand survey and gets a referral code to share,
-- so the waitlist doubles as market research and as a campus-by-campus viral loop.
--
-- Written by POST /v1/waitlist (public). Public reads are aggregate only
-- (GET /v1/waitlist/campuses: campus name + count, above a minimum). Contact details are
-- read only by super admins (GET /v1/admin/waitlist/...).
create table public.campus_waitlist_signups (
  id uuid primary key default gen_random_uuid(),
  full_name text not null,
  phone text not null,
  email text,
  campus_name text not null,
  -- Grouping key: lower-case, single-spaced, punctuation stripped, so "UNILAG", "Unilag "
  -- and "unilag." count as one campus.
  campus_key text generated always as (
    btrim(regexp_replace(lower(regexp_replace(campus_name, '[^A-Za-z0-9 ]', ' ', 'g')), '\s+', ' ', 'g'))
  ) stored,
  state text,
  role text not null default 'student',
  current_food_source text,
  budget_band text,
  orders_per_week_band text,
  biggest_pain text,
  feedback text,
  referral_code text not null unique,
  referred_by_id uuid references public.campus_waitlist_signups(id) on delete set null,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  contact_consent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint campus_waitlist_phone_e164_ng check (phone ~ '^\+234[0-9]{10}$'),
  constraint campus_waitlist_full_name_len check (char_length(full_name) between 2 and 120),
  constraint campus_waitlist_campus_name_len check (char_length(campus_name) between 2 and 120),
  constraint campus_waitlist_email_len check (email is null or char_length(email) <= 254),
  constraint campus_waitlist_feedback_len check (feedback is null or char_length(feedback) <= 500),
  constraint campus_waitlist_role_valid check (role in ('student', 'staff', 'vendor', 'rider')),
  constraint campus_waitlist_food_source_valid check (
    current_food_source is null or current_food_source in (
      'cafeteria', 'cook_myself', 'buka_outside', 'delivery_app', 'whatsapp_vendors', 'other'
    )
  ),
  constraint campus_waitlist_budget_valid check (
    budget_band is null or budget_band in ('under_1500', '1500_2500', '2500_4000', 'over_4000')
  ),
  constraint campus_waitlist_frequency_valid check (
    orders_per_week_band is null or orders_per_week_band in ('0', '1_2', '3_5', '6_plus')
  ),
  constraint campus_waitlist_pain_valid check (
    biggest_pain is null or biggest_pain in (
      'price', 'time', 'quality', 'distance', 'hygiene', 'variety', 'other'
    )
  ),
  constraint campus_waitlist_utm_len check (
    coalesce(char_length(utm_source), 0) <= 80
    and coalesce(char_length(utm_medium), 0) <= 80
    and coalesce(char_length(utm_campaign), 0) <= 80
  ),
  constraint campus_waitlist_not_self_referred check (referred_by_id is distinct from id)
);

-- One signup per phone per campus: signing up again updates the answers and returns the
-- same referral code instead of inflating the count.
create unique index campus_waitlist_phone_campus_key_idx
  on public.campus_waitlist_signups (phone, campus_key);
create index campus_waitlist_campus_key_idx on public.campus_waitlist_signups (campus_key);
create index campus_waitlist_created_idx on public.campus_waitlist_signups (created_at desc, id desc);
create index campus_waitlist_referred_by_idx on public.campus_waitlist_signups (referred_by_id)
  where referred_by_id is not null;

comment on table public.campus_waitlist_signups is 'Landing-page waitlist for campuses Meal Direct does not serve yet, with a short demand survey and referral codes. Written by POST /waitlist, aggregated by GET /waitlist/campuses, read in full only by super admins. RLS deny-all: only the privileged application role touches it.';
comment on column public.campus_waitlist_signups.phone is 'Nigerian mobile number normalised to +234XXXXXXXXXX; used for WhatsApp/SMS launch notices only with contact consent.';
comment on column public.campus_waitlist_signups.campus_key is 'Normalised campus name used to group signups; generated from campus_name.';
comment on column public.campus_waitlist_signups.referral_code is 'Code this person shares (?ref=CODE) to bring friends from their campus.';
comment on column public.campus_waitlist_signups.contact_consent_at is 'When the person agreed to be contacted about Meal Direct launching at their campus (NDPA 2023 consent).';

alter table public.campus_waitlist_signups enable row level security;

revoke all on public.campus_waitlist_signups from anon, authenticated;

commit;
