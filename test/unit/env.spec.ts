import { describe, expect, it } from 'vitest';

import { EnvironmentValidationError, parseEnvironment } from '../../src/config/env.js';

const validEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
  DATABASE_SSL: 'false',
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_JWT_ISSUER: 'http://127.0.0.1:54321/auth/v1',
  SUPABASE_JWT_AUDIENCE: 'authenticated',
  SUPABASE_ANON_KEY: 'test-anon-key'
};

describe('environment validation', () => {
  it('parses a valid test environment', () => {
    const env = parseEnvironment(validEnv);

    expect(env.NODE_ENV).toBe('test');
    expect(env.DATABASE_SSL).toBe(false);
    expect(env.DATABASE_SSL_REJECT_UNAUTHORIZED).toBe(true);
    expect(env.CORS_ALLOWED_ORIGINS).toContain('https://user.mealdirectly.com');
    expect(env.PAYSTACK_BASE_URL).toBe('https://api.paystack.co');
  });

  it('allows managed database poolers to opt out of SSL certificate verification', () => {
    const env = parseEnvironment({
      ...validEnv,
      DATABASE_SSL: 'true',
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false'
    });

    expect(env.DATABASE_SSL).toBe(true);
    expect(env.DATABASE_SSL_REJECT_UNAUTHORIZED).toBe(false);
  });

  it('fails clearly when required database configuration is missing', () => {
    const invalidEnv = { ...validEnv, DATABASE_URL: undefined };

    expect(() => parseEnvironment(invalidEnv)).toThrow(EnvironmentValidationError);
    expect(() => parseEnvironment(invalidEnv)).toThrow(/DATABASE_URL/);
  });

  it('requires SSL for staging and production database connections', () => {
    const invalidEnv = {
      ...validEnv,
      NODE_ENV: 'production',
      DATABASE_SSL: 'false'
    };

    expect(() => parseEnvironment(invalidEnv)).toThrow(/DATABASE_SSL must be true/);
  });

  it('allows Paystack base URL override outside production for fake provider tests', () => {
    const env = parseEnvironment({
      ...validEnv,
      PAYSTACK_BASE_URL: 'http://127.0.0.1:59999'
    });

    expect(env.PAYSTACK_BASE_URL).toBe('http://127.0.0.1:59999');
  });

  it('requires the official Paystack base URL in production', () => {
    const invalidEnv = {
      ...validEnv,
      NODE_ENV: 'production',
      DATABASE_SSL: 'true',
      INTERNAL_OPERATIONS_TOKEN: 'prod-operations-token',
      PAYSTACK_BASE_URL: 'http://127.0.0.1:59999',
      PAYSTACK_SECRET_KEY: 'prod-paystack-secret',
      SUPABASE_JWT_SECRET: 'prod-jwt-secret'
    };

    expect(() => parseEnvironment(invalidEnv)).toThrow(/PAYSTACK_BASE_URL/);
  });

  it('allows missing Firebase Cloud Messaging credentials in staging and production (push disabled)', () => {
    const stagingEnv = {
      ...validEnv,
      NODE_ENV: 'staging',
      DATABASE_SSL: 'true',
      INTERNAL_OPERATIONS_TOKEN: 'staging-operations-token',
      SUPABASE_JWT_SECRET: 'staging-jwt-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'staging-service-role-key',
      RESEND_API_KEY: 'staging-resend-key'
    };

    // FCM is optional: absence must not fail env validation (createPushSender
    // falls back to a no-op sender), so the app still boots with push disabled.
    expect(() => parseEnvironment(stagingEnv)).not.toThrow(/FCM_/);
    expect(parseEnvironment(stagingEnv).FCM_PROJECT_ID).toBeUndefined();
  });

  it('defaults MAIL_TRANSPORT to resend', () => {
    expect(parseEnvironment(validEnv).MAIL_TRANSPORT).toBe('resend');
  });

  it('accepts MAIL_TRANSPORT=smtp', () => {
    const env = parseEnvironment({
      ...validEnv,
      MAIL_TRANSPORT: 'smtp',
      SMTP_HOST: 'smtp.gmail.com'
    });
    expect(env.MAIL_TRANSPORT).toBe('smtp');
    expect(env.SMTP_HOST).toBe('smtp.gmail.com');
  });

  it('rejects invalid MAIL_TRANSPORT value', () => {
    expect(() =>
      parseEnvironment({ ...validEnv, MAIL_TRANSPORT: 'sendgrid' as unknown as string })
    ).toThrow(EnvironmentValidationError);
  });

  it('requires SMTP_HOST in staging when MAIL_TRANSPORT=smtp', () => {
    const invalidEnv = {
      ...validEnv,
      NODE_ENV: 'staging',
      DATABASE_SSL: 'true',
      INTERNAL_OPERATIONS_TOKEN: 'staging-operations-token',
      SUPABASE_JWT_SECRET: 'staging-jwt-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'staging-service-role-key',
      MAIL_TRANSPORT: 'smtp'
    };

    expect(() => parseEnvironment(invalidEnv)).toThrow(/SMTP_HOST/);
  });

  it('does not require RESEND_API_KEY when MAIL_TRANSPORT=smtp in staging', () => {
    const stagingEnv = {
      ...validEnv,
      NODE_ENV: 'staging',
      DATABASE_SSL: 'true',
      INTERNAL_OPERATIONS_TOKEN: 'staging-operations-token',
      SUPABASE_JWT_SECRET: 'staging-jwt-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'staging-service-role-key',
      MAIL_TRANSPORT: 'smtp',
      SMTP_HOST: 'smtp.gmail.com'
    };

    expect(() => parseEnvironment(stagingEnv)).not.toThrow(/RESEND_API_KEY/);
    expect(parseEnvironment(stagingEnv).SMTP_HOST).toBe('smtp.gmail.com');
  });

  it('requires RESEND_API_KEY in staging when MAIL_TRANSPORT=resend', () => {
    const invalidEnv = {
      ...validEnv,
      NODE_ENV: 'staging',
      DATABASE_SSL: 'true',
      INTERNAL_OPERATIONS_TOKEN: 'staging-operations-token',
      SUPABASE_JWT_SECRET: 'staging-jwt-secret',
      SUPABASE_SERVICE_ROLE_KEY: 'staging-service-role-key',
      MAIL_TRANSPORT: 'resend'
    };

    expect(() => parseEnvironment(invalidEnv)).toThrow(/RESEND_API_KEY/);
  });
});

describe('WhatsApp environment validation', () => {
  it('is off by default and needs no credentials', () => {
    const env = parseEnvironment(validEnv);
    expect(env.WHATSAPP_ENABLED).toBe(false);
    expect(env.WHATSAPP_ORDER_UPDATE_TEMPLATE).toBeUndefined();
    expect(env.WHATSAPP_LINK_CODE_TTL_SECONDS).toBe(1800);
    expect(env.WHATSAPP_SUPPORT_EMAIL).toBe('support@mealdirect.com');
  });

  it('requires all four credentials when enabled, naming each missing one', () => {
    expect(() => parseEnvironment({ ...validEnv, WHATSAPP_ENABLED: 'true' })).toThrow(
      /WHATSAPP_PHONE_NUMBER_ID.*WHATSAPP_ACCESS_TOKEN.*WHATSAPP_APP_SECRET.*WHATSAPP_VERIFY_TOKEN/s
    );
  });

  it('accepts a fully configured channel', () => {
    const env = parseEnvironment({
      ...validEnv,
      WHATSAPP_ENABLED: 'true',
      WHATSAPP_PHONE_NUMBER_ID: '123',
      WHATSAPP_ACCESS_TOKEN: 'token',
      WHATSAPP_APP_SECRET: 'secret',
      WHATSAPP_VERIFY_TOKEN: 'verify'
    });
    expect(env.WHATSAPP_ENABLED).toBe(true);
    expect(env.WHATSAPP_API_VERSION).toBe('v21.0');
  });

  it('rejects a malformed API version', () => {
    expect(() => parseEnvironment({ ...validEnv, WHATSAPP_API_VERSION: '21' })).toThrow(
      EnvironmentValidationError
    );
  });
});
