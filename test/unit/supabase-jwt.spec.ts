import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { EnvService } from '../../src/config/env.service.js';
import { SupabaseJwtService } from '../../src/modules/auth/supabase-jwt.service.js';

const issuer = 'https://project.supabase.co/auth/v1';
const audience = 'authenticated';
const jwksUrl = 'https://project.supabase.co/auth/v1/.well-known/jwks.json';
const hsSecret = 'test-jwt-secret-at-least-32-characters-long';

function makeEnv(overrides: Record<string, unknown>): EnvService {
  return {
    get(key: string): unknown {
      const base: Record<string, unknown> = {
        SUPABASE_JWT_ISSUER: issuer,
        SUPABASE_JWT_AUDIENCE: audience
      };
      return { ...base, ...overrides }[key];
    }
  } as unknown as EnvService;
}

const claims = {
  email: 'rider@example.com',
  app_metadata: { meal_direct_role: 'rider' }
};

describe('SupabaseJwtService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('verifies an RS256 token via the JWKS endpoint', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = await exportJWK(publicKey);
    jwk.kid = 'key-1';
    jwk.alg = 'RS256';

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: () => Promise.resolve({ keys: [jwk] })
      })
    );

    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setSubject('11111111-1111-4111-8111-111111111111')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(privateKey);

    const service = new SupabaseJwtService(makeEnv({ SUPABASE_JWKS_URL: jwksUrl }));
    const actor = await service.verifyToken(token);

    expect(actor).toMatchObject({
      userId: '11111111-1111-4111-8111-111111111111',
      role: 'rider'
    });
  });

  it('exposes safe rider profile fields from user metadata without changing role resolution', async () => {
    const token = await new SignJWT({
      email: 'rider@example.com',
      app_metadata: { meal_direct_role: 'rider' },
      user_metadata: {
        first_name: 'Esther',
        last_name: 'Ilori',
        phone: '+2348012345678',
        gender: 'Female',
        meal_direct_role: 'super_admin'
      }
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('55555555-5555-4555-8555-555555555555')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const service = new SupabaseJwtService(makeEnv({ SUPABASE_JWT_SECRET: hsSecret }));
    const actor = await service.verifyToken(token);

    expect(actor).toMatchObject({
      role: 'rider',
      firstName: 'Esther',
      lastName: 'Ilori',
      phone: '+2348012345678',
      gender: 'Female'
    });
  });

  it('falls back to HS256 verification when only the secret is configured', async () => {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('22222222-2222-4222-8222-222222222222')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const service = new SupabaseJwtService(makeEnv({ SUPABASE_JWT_SECRET: hsSecret }));
    const actor = await service.verifyToken(token);

    expect(actor).toMatchObject({
      userId: '22222222-2222-4222-8222-222222222222',
      role: 'rider'
    });
  });

  it('rejects a token when no verification material is configured', async () => {
    const service = new SupabaseJwtService(makeEnv({}));
    await expect(service.verifyToken('any.token.value')).rejects.toThrow();
  });

  it('ignores a user_metadata role when the fallback is off (default)', async () => {
    const token = await new SignJWT({
      email: 'attacker@example.com',
      app_metadata: {},
      user_metadata: { meal_direct_role: 'vendor' }
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('33333333-3333-4333-8333-333333333333')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const service = new SupabaseJwtService(makeEnv({ SUPABASE_JWT_SECRET: hsSecret }));
    const actor = await service.verifyToken(token);

    expect(actor.role).toBe('customer');
  });

  it('honors a self-service user_metadata role only when the fallback is enabled', async () => {
    const token = await new SignJWT({
      email: 'vendor@example.com',
      app_metadata: {},
      user_metadata: { meal_direct_role: 'vendor' }
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('44444444-4444-4444-8444-444444444444')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const service = new SupabaseJwtService(
      makeEnv({ SUPABASE_JWT_SECRET: hsSecret, AUTH_ALLOW_USER_METADATA_ROLE_FALLBACK: true })
    );
    const actor = await service.verifyToken(token);

    expect(actor.role).toBe('vendor');
  });

  it('reads the meal_direct_roles set and keeps the primary role', async () => {
    const token = await new SignJWT({
      email: 'both@example.com',
      app_metadata: {
        meal_direct_roles: ['rider', 'customer'],
        meal_direct_role: 'rider',
        rider_id: '33333333-3333-4333-8333-333333333333'
      }
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('11111111-1111-4111-8111-111111111111')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const actor = await new SupabaseJwtService(
      makeEnv({ SUPABASE_JWT_SECRET: hsSecret })
    ).verifyToken(token);

    expect(actor.role).toBe('rider');
    expect(actor.roles).toEqual(['rider', 'customer']);
    expect(actor.riderId).toBe('33333333-3333-4333-8333-333333333333');
  });

  it('treats a legacy single-role token as a one-role set', async () => {
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('11111111-1111-4111-8111-111111111111')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const actor = await new SupabaseJwtService(
      makeEnv({ SUPABASE_JWT_SECRET: hsSecret })
    ).verifyToken(token);

    expect(actor.role).toBe('rider');
    expect(actor.roles).toEqual(['rider']);
  });

  it('never takes a role from user_metadata unless the fallback flag is on', async () => {
    const token = await new SignJWT({
      user_metadata: { meal_direct_roles: ['super_admin'], meal_direct_role: 'super_admin' }
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('11111111-1111-4111-8111-111111111111')
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(hsSecret));

    const actor = await new SupabaseJwtService(
      makeEnv({ SUPABASE_JWT_SECRET: hsSecret })
    ).verifyToken(token);

    expect(actor.role).toBe('customer');
    expect(actor.roles).toEqual(['customer']);
  });
});
