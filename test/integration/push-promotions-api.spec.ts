import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.factory.js';
import { EnvService } from '../../src/config/env.service.js';
import { PushPromotionsRepository } from '../../src/modules/notifications/push-promotions.repository.js';

const campusId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const secret = new TextEncoder().encode('test-jwt-secret-at-least-32-characters-long');

async function signToken(role: string, campus?: string): Promise<string> {
  return new SignJWT({ app_metadata: { meal_direct_role: role, campus_id: campus } })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(userId)
    .setIssuer('http://127.0.0.1:54321/auth/v1')
    .setAudience('authenticated')
    .setExpirationTime('15m')
    .sign(secret);
}

describe('admin push promotions API', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    app = await createApp();
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const env = app.get(EnvService);
    vi.spyOn(env, 'all', 'get').mockReturnValue({
      ...env.all,
      FCM_PROJECT_ID: 'test-project',
      FCM_CLIENT_EMAIL: 'test@example.com',
      FCM_PRIVATE_KEY: 'unused-test-key'
    });
  });

  afterEach(async () => {
    await app.close();
  });

  async function send(token: string, payload: Record<string, unknown>, key = 'promotion-1') {
    return app.inject({
      method: 'POST',
      url: '/v1/admin/push-promotions',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
      payload
    });
  }

  it('rejects customers and prevents campus admins from sending outside their campus', async () => {
    const queue = vi.spyOn(PushPromotionsRepository.prototype, 'queue');
    const message = { title: 'Campus offers', body: 'Discover our lunch deals.' };
    expect((await send(await signToken('customer'), message)).statusCode).toBe(403);
    expect((await send(await signToken('campus_admin'), message)).statusCode).toBe(403);
    expect(
      (
        await send(await signToken('campus_admin', campusId), {
          ...message,
          campusId: '33333333-3333-4333-8333-333333333333'
        })
      ).statusCode
    ).toBe(403);
    expect(queue).not.toHaveBeenCalled();
  });

  it('restricts an omitted campus to the campus admin assignment and lets super admins broadcast', async () => {
    const queued = { id: '55555555-5555-4555-8555-555555555555', queuedCount: 3 };
    const queue = vi.spyOn(PushPromotionsRepository.prototype, 'queue').mockResolvedValue(queued);
    const message = { title: 'Campus offers', body: 'Discover our lunch deals.' };

    const campusResponse = await send(await signToken('campus_admin', campusId), message);
    expect(campusResponse.statusCode).toBe(202);
    expect(campusResponse.json()).toMatchObject({ data: queued });
    expect(queue).toHaveBeenCalledWith(userId, 'promotion-1', { ...message, campusId });

    const globalResponse = await send(await signToken('super_admin'), message, 'promotion-2');
    expect(globalResponse.statusCode).toBe(202);
    expect(queue).toHaveBeenCalledWith(userId, 'promotion-2', { ...message, campusId: null });
  });

  it('requires an idempotency key and nonblank copy', async () => {
    const queue = vi.spyOn(PushPromotionsRepository.prototype, 'queue');
    const token = await signToken('super_admin');
    expect(
      (await send(token, { title: 'Lunch offers', body: 'Visit Meal Direct.' }, '')).statusCode
    ).toBe(400);
    expect((await send(token, { title: '  ', body: 'Visit Meal Direct.' })).statusCode).toBe(400);
    expect(queue).not.toHaveBeenCalled();
  });
});
