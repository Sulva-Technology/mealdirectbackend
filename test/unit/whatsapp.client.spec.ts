/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WhatsAppClient, WhatsAppSendError } from '../../src/modules/whatsapp/whatsapp.client.js';
import { text } from '../../src/modules/whatsapp/whatsapp-messages.js';
import { WA_ID, fakeEnv } from '../helpers/whatsapp-fakes.js';

function respond(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' }
        })
    )
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WhatsAppClient', () => {
  it('posts to the configured phone number id with a bearer token and returns the message id', async () => {
    respond(200, { messages: [{ id: 'wamid.abc' }] });
    const client = new WhatsAppClient(fakeEnv());

    const result = await client.send(WA_ID, text('hello'));

    expect(result).toEqual({ messageId: 'wamid.abc' });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://graph.example.test/v21.0/phone-id/messages');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer token');
    expect(JSON.parse(init.body as string)).toMatchObject({ to: WA_ID, type: 'text' });
  });

  it('refuses to send when not configured', async () => {
    const client = new WhatsAppClient(fakeEnv({ WHATSAPP_ENABLED: false }));
    await expect(client.send(WA_ID, text('x'))).rejects.toMatchObject({
      errorCode: 'NOT_CONFIGURED',
      retryable: false
    });
  });

  it.each([
    [500, undefined, true],
    [429, undefined, true],
    [400, 130429, true],
    [400, 131047, false],
    [401, 190, false]
  ])('classifies HTTP %i / code %s as retryable=%s', async (status, code, retryable) => {
    respond(status, { error: { message: 'nope', code } });
    const error = await new WhatsAppClient(fakeEnv())
      .send(WA_ID, text('x'))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WhatsAppSendError);
    expect((error as WhatsAppSendError).retryable).toBe(retryable);
  });

  it('treats a network failure as retryable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new Error('socket hang up')))
    );
    const error = await new WhatsAppClient(fakeEnv())
      .send(WA_ID, text('x'))
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ errorCode: 'NETWORK', retryable: true });
  });

  it('fails clearly when Meta accepts but returns no message id', async () => {
    respond(200, { messages: [] });
    await expect(new WhatsAppClient(fakeEnv()).send(WA_ID, text('x'))).rejects.toThrow(
      /no message id/
    );
  });
});
