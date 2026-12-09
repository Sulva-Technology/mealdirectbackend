import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../../src/app.factory.js';
import { WaitlistRepository } from '../../src/modules/waitlist/waitlist.repository.js';

const secret = new TextEncoder().encode('test-jwt-secret-at-least-32-characters-long');

async function signToken(role: string, extra: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({
    email: `${role}@example.com`,
    app_metadata: { meal_direct_role: role, ...extra }
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject('22222222-2222-4222-8222-222222222222')
    .setIssuer('http://127.0.0.1:54321/auth/v1')
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(secret);
}

const validBody = {
  fullName: 'Ada Okafor',
  phone: '0803 123 4567',
  campusName: 'University of Lagos',
  role: 'student',
  currentFoodSource: 'buka_outside',
  budgetBand: '1500_2500',
  ordersPerWeekBand: '3_5',
  biggestPain: 'time',
  utmSource: 'instagram',
  contactConsent: true
};

describe('waitlist API', () => {
  let app: NestFastifyApplication;
  let repository: WaitlistRepository;

  beforeEach(async () => {
    app = await createApp();
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    repository = app.get(WaitlistRepository);
  });

  afterEach(async () => {
    await app.close();
  });

  it('joins the waitlist without a token', async () => {
    const upsert = vi.spyOn(repository, 'upsertSignup').mockResolvedValue({
      referralCode: 'K7M2QX',
      campusName: 'University of Lagos',
      campusKey: 'university of lagos',
      created: true
    });
    vi.spyOn(repository, 'countForCampus').mockResolvedValue(7);

    const response = await app.inject({ method: 'POST', url: '/v1/waitlist', payload: validBody });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      data: {
        referralCode: 'K7M2QX',
        campusName: 'University of Lagos',
        campusCount: 7,
        launchThreshold: 500,
        isNew: true
      }
    });
    const stored = upsert.mock.calls[0]?.[0];
    expect(stored).toMatchObject({ phone: '+2348031234567', utmSource: 'instagram' });
    expect(stored).not.toHaveProperty('contactConsent');
  });

  it('requires contact consent', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/waitlist',
      payload: { ...validBody, contactConsent: false }
    });
    expect(response.statusCode).toBe(400);
  });

  it('rejects unknown survey answers', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/waitlist',
      payload: { ...validBody, budgetBand: 'free' }
    });
    expect(response.statusCode).toBe(400);
  });

  it('accepts but drops honeypot submissions', async () => {
    const upsert = vi.spyOn(repository, 'upsertSignup');

    const response = await app.inject({
      method: 'POST',
      url: '/v1/waitlist',
      payload: { ...validBody, website: 'http://spam.example' }
    });

    expect(response.statusCode).toBe(200);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('serves the public leaderboard without contact details', async () => {
    vi.spyOn(repository, 'getLeaderboard').mockResolvedValue({
      total: 30,
      rows: [{ campusKey: 'unilag', campusName: 'UNILAG', signups: 25 }]
    });

    const response = await app.inject({ method: 'GET', url: '/v1/waitlist/campuses' });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ data: { campuses: unknown[] } }>().data.campuses).toEqual([
      { campusKey: 'unilag', campusName: 'UNILAG', signups: 25, progressPercent: 5 }
    ]);
  });

  it('keeps the admin summary to super admins', async () => {
    const unauthenticated = await app.inject({ method: 'GET', url: '/v1/admin/waitlist/summary' });
    expect(unauthenticated.statusCode).toBe(401);

    const campusAdmin = await app.inject({
      method: 'GET',
      url: '/v1/admin/waitlist/signups',
      headers: {
        authorization: `Bearer ${await signToken('campus_admin', {
          campus_id: '11111111-1111-4111-8111-111111111111'
        })}`
      }
    });
    expect(campusAdmin.statusCode).toBe(403);
  });

  it('returns the summary to a super admin', async () => {
    vi.spyOn(repository, 'getSummary').mockResolvedValue({
      totalSignups: 1,
      last7Days: 1,
      campuses: [
        {
          campusKey: 'unilag',
          campusName: 'UNILAG',
          total: 250,
          students: 240,
          staff: 0,
          vendors: 6,
          riders: 4,
          last7Days: 80,
          referred: 90,
          highIntentPercent: 55,
          topPain: 'time',
          topBudget: '1500_2500'
        }
      ],
      survey: {
        role: [],
        currentFoodSource: [],
        budgetBand: [],
        ordersPerWeekBand: [],
        biggestPain: []
      },
      sources: [{ value: 'instagram', count: 1 }],
      topReferrers: []
    });

    const response = await app.inject({
      method: 'GET',
      url: '/v1/admin/waitlist/summary',
      headers: { authorization: `Bearer ${await signToken('super_admin')}` }
    });

    expect(response.statusCode).toBe(200);
    expect(
      response.json<{ data: { campuses: { progressPercent: number }[] } }>().data.campuses[0]
        ?.progressPercent
    ).toBe(50);
  });
});
