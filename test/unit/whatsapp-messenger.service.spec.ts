/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { describe, expect, it, vi } from 'vitest';

import {
  WhatsAppMessenger,
  isWithinFreeWindow
} from '../../src/modules/whatsapp/whatsapp-messenger.service.js';
import { WhatsAppSendError } from '../../src/modules/whatsapp/whatsapp.client.js';
import { WA_ID, fakeEnv, fakeRepository } from '../helpers/whatsapp-fakes.js';

const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();

function build(envOverrides: Record<string, unknown> = {}) {
  const repository = fakeRepository();
  const sender = { send: vi.fn(async () => ({ messageId: 'wamid.out.1' })) };
  const messenger = new WhatsAppMessenger(repository, sender, fakeEnv(envOverrides));
  return { messenger, repository, sender };
}

const notification = (lastInboundAt: string | null) => ({
  waId: WA_ID,
  lastInboundAt,
  notificationId: 'n-1',
  orderId: 'o-1',
  body: '*Delivered*\nYour order was delivered.'
});

describe('isWithinFreeWindow', () => {
  it('is open for a recent message and closed just short of 24h, with margin', () => {
    expect(isWithinFreeWindow(hoursAgo(1))).toBe(true);
    expect(isWithinFreeWindow(hoursAgo(23))).toBe(true);
    expect(isWithinFreeWindow(hoursAgo(23.95))).toBe(false);
    expect(isWithinFreeWindow(hoursAgo(30))).toBe(false);
  });

  it('is closed when the user never wrote or the timestamp is garbage', () => {
    expect(isWithinFreeWindow(null)).toBe(false);
    expect(isWithinFreeWindow('not-a-date')).toBe(false);
  });
});

describe('WhatsAppMessenger.reply', () => {
  it('logs, sends and records the provider message id', async () => {
    const { messenger, repository, sender } = build();
    expect(await messenger.reply(WA_ID, { type: 'text', body: 'hi' })).toBe(true);
    expect(repository.logOutbound).toHaveBeenCalledWith({ waId: WA_ID, kind: 'text' });
    expect(sender.send).toHaveBeenCalledOnce();
    expect(repository.markOutboundSent).toHaveBeenCalledWith('log-1', 'wamid.out.1');
  });

  it('never throws: a failed reply is recorded and reported as false', async () => {
    const { messenger, repository, sender } = build();
    sender.send.mockRejectedValueOnce(new WhatsAppSendError('Re-engagement', 400, '131047', false));
    expect(await messenger.reply(WA_ID, { type: 'text', body: 'hi' })).toBe(false);
    expect(repository.markOutboundFailed).toHaveBeenCalledWith('log-1', '131047', 'Re-engagement');
  });
});

describe('WhatsAppMessenger.notify', () => {
  it('sends free-form text inside the free window', async () => {
    const { messenger, sender } = build();
    expect(await messenger.notify(notification(hoursAgo(2)))).toBe('sent');
    expect(sender.send).toHaveBeenCalledWith(WA_ID, expect.objectContaining({ type: 'text' }));
  });

  it('skips (and sends nothing paid) outside the window when no template is configured', async () => {
    const { messenger, sender, repository } = build();
    expect(await messenger.notify(notification(hoursAgo(30)))).toBe('skipped_window');
    expect(sender.send).not.toHaveBeenCalled();
    expect(repository.logOutbound).not.toHaveBeenCalled();
  });

  it('uses the approved template outside the window only when one is configured', async () => {
    const { messenger, sender } = build({ WHATSAPP_ORDER_UPDATE_TEMPLATE: 'order_update' });
    expect(await messenger.notify(notification(hoursAgo(30)))).toBe('sent_template');
    expect(sender.send).toHaveBeenCalledWith(
      WA_ID,
      expect.objectContaining({ type: 'template', name: 'order_update', language: 'en' })
    );
  });

  it('is idempotent per notification: an already-sent one is not sent again', async () => {
    const { messenger, sender, repository } = build();
    vi.mocked(repository.logOutbound).mockResolvedValueOnce(undefined);
    expect(await messenger.notify(notification(hoursAgo(1)))).toBe('skipped_duplicate');
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('rethrows retryable provider errors so the outbox retries', async () => {
    const { messenger, sender, repository } = build();
    sender.send.mockRejectedValueOnce(new WhatsAppSendError('rate limited', 429, '130429', true));
    await expect(messenger.notify(notification(hoursAgo(1)))).rejects.toThrow('rate limited');
    expect(repository.markOutboundFailed).toHaveBeenCalled();
  });

  it('swallows non-retryable provider errors so one bad number never blocks the queue', async () => {
    const { messenger, sender } = build();
    sender.send.mockRejectedValueOnce(
      new WhatsAppSendError('Not a WhatsApp user', 400, '131026', false)
    );
    expect(await messenger.notify(notification(hoursAgo(1)))).toBe('skipped_window');
  });
});
