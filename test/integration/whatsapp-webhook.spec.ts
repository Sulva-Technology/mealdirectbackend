import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

import { createApp } from '../../src/app.factory.js';
import { createOpenApiDocument } from '../../src/openapi.js';
import { signWhatsAppBody } from '../../src/modules/whatsapp/whatsapp-signature.js';

const webhookPath = '/v1/whatsapp/webhook';
const secret = 'integration-app-secret';
const envKeys = [
  'WHATSAPP_ENABLED',
  'WHATSAPP_PHONE_NUMBER_ID',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'WHATSAPP_VERIFY_TOKEN'
] as const;

describe('WhatsApp webhook endpoint', () => {
  let app: NestFastifyApplication;

  beforeAll(() => {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.WHATSAPP_PHONE_NUMBER_ID = 'phone-id';
    process.env.WHATSAPP_ACCESS_TOKEN = 'integration-token';
    process.env.WHATSAPP_APP_SECRET = secret;
    process.env.WHATSAPP_VERIFY_TOKEN = 'integration-verify';
  });

  afterAll(() => {
    for (const key of envKeys) Reflect.deleteProperty(process.env, key);
  });

  beforeEach(async () => {
    app = await createApp({ enableOpenApi: true });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('completes Meta’s subscription handshake as plain text', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${webhookPath}?hub.mode=subscribe&hub.verify_token=integration-verify&hub.challenge=1158201444`
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('1158201444');
    expect(response.headers['content-type']).toContain('text/plain');
  });

  it('refuses the handshake with the wrong verify token', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${webhookPath}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects an unsigned delivery', async () => {
    const response = await app.inject({
      method: 'POST',
      url: webhookPath,
      payload: { object: 'whatsapp_business_account', entry: [] }
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('rejects a delivery whose body was altered after signing', async () => {
    const signed = JSON.stringify({ object: 'whatsapp_business_account', entry: [] });
    const response = await app.inject({
      method: 'POST',
      url: webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWhatsAppBody(signed, secret)
      },
      payload: JSON.stringify({ object: 'whatsapp_business_account', entry: [{}] })
    });
    expect(response.statusCode).toBe(401);
  });

  it('accepts a correctly signed delivery verified against the exact raw bytes', async () => {
    // Deliberately odd spacing: only the raw bytes (not a re-serialisation) match the signature.
    const rawBody = '{ "object" : "whatsapp_business_account",   "entry" : [] }';
    const response = await app.inject({
      method: 'POST',
      url: webhookPath,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signWhatsAppBody(rawBody, secret)
      },
      payload: rawBody
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ messages: 0, duplicates: 0, statuses: 0 });
  });

  it('requires a customer session to link a number', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/whatsapp/link',
      payload: { code: 'ABCD-2345' }
    });
    expect(response.statusCode).toBe(401);
  });

  it('requires a super admin for the admin overview', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/admin/whatsapp/overview' });
    expect(response.statusCode).toBe(401);
  });

  it('documents the WhatsApp endpoints in OpenAPI', () => {
    const document = createOpenApiDocument(app);
    expect(document.paths['/v1/whatsapp/webhook']).toBeDefined();
    expect(document.paths['/v1/whatsapp/link']).toBeDefined();
    expect(document.paths['/v1/admin/whatsapp/overview']).toBeDefined();
  });
});
