import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { DatabaseService } from '../../database/database.service.js';
import type {
  BreakdownEntry,
  UpsertSignupRecord,
  UpsertSignupResult,
  WaitlistRepositoryContract,
  WaitlistSignup,
  WaitlistSignupQuery,
  WaitlistSummary
} from './waitlist.types.js';

type SummaryResult = Awaited<ReturnType<WaitlistRepositoryContract['getSummary']>>;

@Injectable()
export class WaitlistRepository implements WaitlistRepositoryContract {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async upsertSignup(record: UpsertSignupRecord): Promise<UpsertSignupResult> {
    const n = <T>(value: T | undefined): T | null => value ?? null;

    // The referrer is looked up by code rather than trusted from the body, and never set to
    // the same phone (no self-referral). A repeat signup (same phone + campus) refreshes the
    // survey answers but keeps the original referral code, referrer and campus spelling.
    const result = await sql<UpsertSignupResult>`
      insert into public.campus_waitlist_signups (
        full_name, phone, email, campus_name, state, role,
        current_food_source, budget_band, orders_per_week_band, biggest_pain, feedback,
        referral_code, referred_by_id, utm_source, utm_medium, utm_campaign
      )
      values (
        ${record.fullName}, ${record.phone}, ${n(record.email)}, ${record.campusName},
        ${n(record.state)}, ${record.role},
        ${n(record.currentFoodSource)}, ${n(record.budgetBand)}, ${n(record.ordersPerWeekBand)},
        ${n(record.biggestPain)}, ${n(record.feedback)},
        ${record.referralCode},
        (
          select r.id from public.campus_waitlist_signups r
          where r.referral_code = ${n(record.referredByCode)} and r.phone <> ${record.phone}
          limit 1
        ),
        ${n(record.utmSource)}, ${n(record.utmMedium)}, ${n(record.utmCampaign)}
      )
      on conflict (phone, campus_key) do update set
        full_name = excluded.full_name,
        email = coalesce(excluded.email, campus_waitlist_signups.email),
        state = coalesce(excluded.state, campus_waitlist_signups.state),
        role = excluded.role,
        current_food_source = coalesce(excluded.current_food_source, campus_waitlist_signups.current_food_source),
        budget_band = coalesce(excluded.budget_band, campus_waitlist_signups.budget_band),
        orders_per_week_band = coalesce(excluded.orders_per_week_band, campus_waitlist_signups.orders_per_week_band),
        biggest_pain = coalesce(excluded.biggest_pain, campus_waitlist_signups.biggest_pain),
        feedback = coalesce(excluded.feedback, campus_waitlist_signups.feedback),
        contact_consent_at = now(),
        updated_at = now()
      returning
        referral_code as "referralCode",
        campus_name as "campusName",
        campus_key as "campusKey",
        (xmax = 0) as "created"
    `.execute(this.database.db);

    const row = result.rows[0];
    if (row === undefined) {
      throw new Error('Waitlist upsert returned no row.');
    }
    return row;
  }

  async countForCampus(campusKey: string): Promise<number> {
    const result = await sql<{ count: number }>`
      select count(*)::integer as count
      from public.campus_waitlist_signups
      where campus_key = ${campusKey}
    `.execute(this.database.db);
    return result.rows[0]?.count ?? 0;
  }

  async getLeaderboard(
    minimum: number,
    limit: number
  ): Promise<{
    total: number;
    rows: { campusKey: string; campusName: string; signups: number }[];
  }> {
    // Display name is the most common spelling people typed for that campus.
    const [rows, total] = await Promise.all([
      sql<{ campusKey: string; campusName: string; signups: number }>`
        select
          campus_key as "campusKey",
          mode() within group (order by campus_name) as "campusName",
          count(*)::integer as signups
        from public.campus_waitlist_signups
        group by campus_key
        having count(*) >= ${minimum}
        order by signups desc, "campusKey"
        limit ${limit}
      `.execute(this.database.db),
      sql<{ count: number }>`
        select count(*)::integer as count from public.campus_waitlist_signups
      `.execute(this.database.db)
    ]);
    return { total: total.rows[0]?.count ?? 0, rows: rows.rows };
  }

  async getSummary(): Promise<SummaryResult> {
    const db = this.database.db;

    const [totals, campuses, breakdown, sources, referrers] = await Promise.all([
      sql<{ total: number; last7Days: number }>`
        select
          count(*)::integer as total,
          (count(*) filter (where created_at >= now() - interval '7 days'))::integer as "last7Days"
        from public.campus_waitlist_signups
      `.execute(db),
      sql<SummaryResult['campuses'][number]>`
        select
          campus_key as "campusKey",
          mode() within group (order by campus_name) as "campusName",
          count(*)::integer as total,
          (count(*) filter (where role = 'student'))::integer as students,
          (count(*) filter (where role = 'staff'))::integer as staff,
          (count(*) filter (where role = 'vendor'))::integer as vendors,
          (count(*) filter (where role = 'rider'))::integer as riders,
          (count(*) filter (where created_at >= now() - interval '7 days'))::integer as "last7Days",
          (count(*) filter (where referred_by_id is not null))::integer as referred,
          coalesce(round(
            100.0 * count(*) filter (where role = 'student' and orders_per_week_band in ('3_5', '6_plus'))
            / nullif(count(*) filter (where role = 'student' and orders_per_week_band is not null), 0)
          ), 0)::integer as "highIntentPercent",
          mode() within group (order by biggest_pain) filter (where biggest_pain is not null)
            as "topPain",
          mode() within group (order by budget_band) filter (where budget_band is not null)
            as "topBudget"
        from public.campus_waitlist_signups
        group by campus_key
        order by total desc, "campusKey"
        limit 200
      `.execute(db),
      sql<{ field: string; value: string; count: number }>`
        select field, value, count(*)::integer as count
        from public.campus_waitlist_signups s
        cross join lateral (values
          ('role', s.role),
          ('currentFoodSource', s.current_food_source),
          ('budgetBand', s.budget_band),
          ('ordersPerWeekBand', s.orders_per_week_band),
          ('biggestPain', s.biggest_pain)
        ) as answers(field, value)
        where value is not null
        group by field, value
        order by field, count desc, value
      `.execute(db),
      sql<BreakdownEntry>`
        select
          coalesce(
            nullif(lower(utm_source), ''),
            case when referred_by_id is not null then 'referral' else 'direct' end
          ) as value,
          count(*)::integer as count
        from public.campus_waitlist_signups
        group by 1
        order by count desc, value
        limit 30
      `.execute(db),
      sql<SummaryResult['topReferrers'][number]>`
        select
          r.id::text as id,
          r.full_name as "fullName",
          r.phone,
          r.campus_name as "campusName",
          count(s.id)::integer as referrals
        from public.campus_waitlist_signups r
        join public.campus_waitlist_signups s on s.referred_by_id = r.id
        group by r.id
        order by referrals desc, r.created_at
        limit 20
      `.execute(db)
    ]);

    const survey: WaitlistSummary['survey'] = {
      role: [],
      currentFoodSource: [],
      budgetBand: [],
      ordersPerWeekBand: [],
      biggestPain: []
    };
    for (const row of breakdown.rows) {
      const bucket = survey[row.field as keyof WaitlistSummary['survey']] as
        | BreakdownEntry[]
        | undefined;
      bucket?.push({ value: row.value, count: row.count });
    }

    return {
      totalSignups: totals.rows[0]?.total ?? 0,
      last7Days: totals.rows[0]?.last7Days ?? 0,
      campuses: campuses.rows,
      survey,
      sources: sources.rows,
      topReferrers: referrers.rows
    };
  }

  async listSignups(query: WaitlistSignupQuery): Promise<WaitlistSignup[]> {
    const campusKey = query.campusKey ?? null;
    const role = query.role ?? null;
    const cursorAt = query.cursor?.createdAt ?? null;
    const cursorId = query.cursor?.id ?? null;

    const result = await sql<WaitlistSignup>`
      select
        s.id::text as id,
        s.full_name as "fullName",
        s.phone,
        s.email,
        s.campus_name as "campusName",
        s.campus_key as "campusKey",
        s.state,
        s.role,
        s.current_food_source as "currentFoodSource",
        s.budget_band as "budgetBand",
        s.orders_per_week_band as "ordersPerWeekBand",
        s.biggest_pain as "biggestPain",
        s.feedback,
        s.referral_code as "referralCode",
        (
          select count(*)::integer from public.campus_waitlist_signups c
          where c.referred_by_id = s.id
        ) as referrals,
        s.utm_source as "utmSource",
        s.utm_medium as "utmMedium",
        s.utm_campaign as "utmCampaign",
        to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAt"
      from public.campus_waitlist_signups s
      where (${campusKey}::text is null or s.campus_key = ${campusKey})
        and (${role}::text is null or s.role = ${role})
        and (
          ${cursorAt}::timestamptz is null
          or (s.created_at, s.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid)
        )
      order by s.created_at desc, s.id desc
      limit ${query.limit + 1}
    `.execute(this.database.db);
    return result.rows;
  }
}
