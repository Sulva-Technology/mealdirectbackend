/* eslint-disable @typescript-eslint/require-await -- async fakes mirror the real async contracts */
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import {
  WhatsAppLinkService,
  formatLinkCode,
  generateLinkCode,
  hashLinkCode,
  maskWaId,
  normalizeLinkCode
} from '../../src/modules/whatsapp/whatsapp-link.service.js';
import { WA_ID, fakeEnv, fakeRepository } from '../helpers/whatsapp-fakes.js';

const actor = { userId: 'user-1', role: 'customer' as const };

function build() {
  const repository = fakeRepository();
  const messenger = { reply: vi.fn(async () => true) };
  const service = new WhatsAppLinkService(repository, messenger as never, fakeEnv());
  return { service, repository, messenger };
}

describe('link code helpers', () => {
  it('generates 8 unambiguous characters', () => {
    for (let i = 0; i < 200; i += 1) {
      expect(generateLinkCode()).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    }
  });

  it('formats for display and normalizes any user typing', () => {
    expect(formatLinkCode('ABCD2345')).toBe('ABCD-2345');
    expect(normalizeLinkCode(' abcd-2345 ')).toBe('ABCD2345');
  });

  it('hashes deterministically without exposing the code', () => {
    expect(hashLinkCode('ABCD2345')).toBe(hashLinkCode('ABCD2345'));
    expect(hashLinkCode('ABCD2345')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashLinkCode('ABCD2345')).not.toContain('ABCD');
  });

  it('masks all but the last four digits', () => {
    expect(maskWaId('2348012345678')).toBe('••••5678');
  });
});

describe('WhatsAppLinkService', () => {
  it('stores only the hash of an issued code and returns the display form', async () => {
    const { service, repository } = build();
    const { code, ttlMinutes } = await service.issueCode(WA_ID);

    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(ttlMinutes).toBe(30);
    const [waId, storedHash, ttl] = vi.mocked(repository.issueLinkCode).mock.calls[0] as [
      string,
      string,
      number
    ];
    expect(waId).toBe(WA_ID);
    expect(storedHash).toBe(hashLinkCode(normalizeLinkCode(code)));
    expect(ttl).toBe(1800);
  });

  it('links on a valid code, confirms on WhatsApp, and returns the masked status', async () => {
    const { service, repository, messenger } = build();
    vi.mocked(repository.consumeLinkCode).mockResolvedValueOnce(WA_ID);

    const status = await service.link(actor, 'abcd-2345');

    expect(repository.consumeLinkCode).toHaveBeenCalledWith(hashLinkCode('ABCD2345'), 'user-1');
    expect(messenger.reply).toHaveBeenCalledWith(WA_ID, expect.objectContaining({ type: 'text' }));
    expect(status).toMatchObject({ linked: true, maskedNumber: '••••5678' });
  });

  it('gives one identical error for unknown, expired and reused codes', async () => {
    const { service } = build();
    const failures = await Promise.all(
      ['ABCD-2345', 'ZZZZ-9999'].map((code) =>
        service.link(actor, code).catch((error: unknown) => error)
      )
    );
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(BadRequestException);
    }
    expect((failures[0] as BadRequestException).message).toBe(
      (failures[1] as BadRequestException).message
    );
  });

  it('rejects a code of the wrong length before touching the database', async () => {
    const { service, repository } = build();
    await expect(service.link(actor, 'ABC')).rejects.toThrow(BadRequestException);
    expect(repository.consumeLinkCode).not.toHaveBeenCalled();
  });

  it('reports not linked when there is no contact or the contact is unlinked', async () => {
    const { service, repository } = build();
    vi.mocked(repository.findContactByUser).mockResolvedValueOnce(undefined);
    expect(await service.status(actor)).toEqual({ linked: false });
    repository.contact.linkedAt = null;
    expect(await service.status(actor)).toEqual({ linked: false });
  });

  it('unlinks and tells the user on WhatsApp; is a quiet no-op when nothing was linked', async () => {
    const { service, repository, messenger } = build();
    vi.mocked(repository.unlinkByUser).mockResolvedValueOnce(WA_ID);
    await service.unlink(actor);
    expect(messenger.reply).toHaveBeenCalledOnce();

    await service.unlink(actor);
    expect(messenger.reply).toHaveBeenCalledOnce();
  });
});
