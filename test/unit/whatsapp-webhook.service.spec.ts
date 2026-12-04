/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { signWhatsAppBody } from '../../src/modules/whatsapp/whatsapp-signature.js';
import { WhatsAppWebhookService } from '../../src/modules/whatsapp/whatsapp-webhook.service.js';
import { WA_ID, fakeEnv, fakeRepository } from '../helpers/whatsapp-fakes.js';

const secret = 'secret';

function payload(
  messages: unknown[] = [],
  statuses: unknown[] = []
): { raw: string; body: unknown } {
  const body = {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: { metadata: { phone_number_id: 'phone-id' }, messages, statuses }
          }
        ]
      }
    ]
  };
  return { raw: JSON.stringify(body), body };
}

const textMessage = (id: string) => ({
  from: WA_ID,
  id,
  timestamp: '1700000000',
  type: 'text',
  text: { body: 'hi' }
});

function build(envOverrides: Record<string, unknown> = {}) {
  const repository = fakeRepository();
  const bot = { handle: vi.fn(async () => 'ok' as const) };
  const service = new WhatsAppWebhookService(fakeEnv(envOverrides), repository, bot as never);
  return { service, repository, bot };
}

describe('WhatsAppWebhookService', () => {
  describe('subscription handshake', () => {
    it('echoes the challenge when the verify token matches', () => {
      const { service } = build();
      expect(service.verifySubscription('subscribe', 'verify-me', '12345')).toBe('12345');
    });

    it.each([
      ['wrong token', 'subscribe', 'nope', '1'],
      ['wrong mode', 'unsubscribe', 'verify-me', '1'],
      ['missing token', 'subscribe', undefined, '1'],
      ['missing challenge', 'subscribe', 'verify-me', undefined]
    ])('rejects: %s', (_label, mode, token, challenge) => {
      const { service } = build();
      expect(() => service.verifySubscription(mode, token, challenge)).toThrow(ForbiddenException);
    });

    it('looks like a missing route when the channel is disabled', () => {
      const { service } = build({ WHATSAPP_ENABLED: false });
      expect(() => service.verifySubscription('subscribe', 'verify-me', '1')).toThrow(
        NotFoundException
      );
    });
  });

  describe('deliveries', () => {
    it('rejects an unsigned or wrongly signed body without touching the bot', async () => {
      const { service, bot, repository } = build();
      const { raw, body } = payload([textMessage('wamid.1')]);

      await expect(service.process(raw, undefined, body)).rejects.toThrow(UnauthorizedException);
      await expect(service.process(raw, signWhatsAppBody(raw, 'wrong'), body)).rejects.toThrow(
        UnauthorizedException
      );
      expect(bot.handle).not.toHaveBeenCalled();
      expect(repository.recordInbound).not.toHaveBeenCalled();
    });

    it('rejects a body altered after signing', async () => {
      const { service, bot } = build();
      const { raw, body } = payload([textMessage('wamid.1')]);
      await expect(service.process(`${raw} `, signWhatsAppBody(raw, secret), body)).rejects.toThrow(
        UnauthorizedException
      );
      expect(bot.handle).not.toHaveBeenCalled();
    });

    it('handles each new message once and marks it processed', async () => {
      const { service, bot, repository } = build();
      const { raw, body } = payload([textMessage('wamid.1'), textMessage('wamid.2')]);

      const result = await service.process(raw, signWhatsAppBody(raw, secret), body);

      expect(result).toEqual({ messages: 2, duplicates: 0, statuses: 0 });
      expect(bot.handle).toHaveBeenCalledTimes(2);
      expect(repository.finishInbound).toHaveBeenCalledWith('wamid.1', 'ok', null);
    });

    it('skips redelivered messages (idempotent on the Meta message id)', async () => {
      const { service, bot, repository } = build();
      vi.mocked(repository.recordInbound).mockResolvedValueOnce(false);
      const { raw, body } = payload([textMessage('wamid.1')]);

      const result = await service.process(raw, signWhatsAppBody(raw, secret), body);

      expect(result).toMatchObject({ messages: 0, duplicates: 1 });
      expect(bot.handle).not.toHaveBeenCalled();
    });

    it('answers 2xx even when the bot throws, recording the failure on that message', async () => {
      const { service, bot, repository } = build();
      bot.handle.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce('ok');
      const { raw, body } = payload([textMessage('wamid.1'), textMessage('wamid.2')]);

      const result = await service.process(raw, signWhatsAppBody(raw, secret), body);

      expect(result.messages).toBe(2);
      expect(repository.finishInbound).toHaveBeenCalledWith('wamid.1', 'failed', 'db down');
      expect(repository.finishInbound).toHaveBeenCalledWith('wamid.2', 'ok', null);
    });

    it('applies delivery statuses and survives a failing status write', async () => {
      const { service, repository } = build();
      vi.mocked(repository.applyDeliveryStatus).mockRejectedValueOnce(new Error('x'));
      const { raw, body } = payload(
        [],
        [
          { id: 'wamid.9', status: 'delivered', recipient_id: WA_ID },
          { id: 'wamid.10', status: 'read', recipient_id: WA_ID }
        ]
      );

      const result = await service.process(raw, signWhatsAppBody(raw, secret), body);

      expect(result.statuses).toBe(2);
      expect(repository.applyDeliveryStatus).toHaveBeenCalledTimes(2);
    });

    it('does nothing for a disabled channel', async () => {
      const { service } = build({ WHATSAPP_ENABLED: false });
      const { raw, body } = payload([textMessage('wamid.1')]);
      await expect(service.process(raw, signWhatsAppBody(raw, secret), body)).rejects.toThrow(
        NotFoundException
      );
    });
  });
});
