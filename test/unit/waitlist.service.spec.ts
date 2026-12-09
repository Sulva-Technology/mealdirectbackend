import { BadRequestException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeCursor, encodeCursor } from '../../src/common/api/pagination.js';
import {
  generateReferralCode,
  normalizeNigerianPhone,
  progressPercent,
  WaitlistService
} from '../../src/modules/waitlist/waitlist.service.js';
import type { WaitlistRepositoryContract } from '../../src/modules/waitlist/waitlist.types.js';

function makeRepository(): { [K in keyof WaitlistRepositoryContract]: ReturnType<typeof vi.fn> } {
  return {
    upsertSignup: vi.fn().mockResolvedValue({
      referralCode: 'K7M2QX',
      campusName: 'University of Lagos',
      campusKey: 'university of lagos',
      created: true
    }),
    countForCampus: vi.fn().mockResolvedValue(42),
    getLeaderboard: vi.fn().mockResolvedValue({
      total: 900,
      rows: [
        { campusKey: 'unilag', campusName: 'UNILAG', signups: 750 },
        { campusKey: 'covenant university', campusName: 'Covenant University', signups: 120 }
      ]
    }),
    getSummary: vi.fn(),
    listSignups: vi.fn().mockResolvedValue([])
  };
}

const baseInput = {
  fullName: 'Ada Okafor',
  phone: '0803 123 4567',
  campusName: '  University   of Lagos ',
  role: 'student' as const
};

describe('normalizeNigerianPhone', () => {
  it.each([
    ['08031234567', '+2348031234567'],
    ['0803 123 4567', '+2348031234567'],
    ['+234 803-123-4567', '+2348031234567'],
    ['2349051234567', '+2349051234567'],
    ['7031234567', '+2347031234567'],
    ['(0812) 345 6789', '+2348123456789']
  ])('normalises %s', (raw, expected) => {
    expect(normalizeNigerianPhone(raw)).toBe(expected);
  });

  it.each(['12345', '+447700900123', '0603 123 4567', '080312345678', 'not a phone'])(
    'rejects %s',
    (raw) => {
      expect(normalizeNigerianPhone(raw)).toBeUndefined();
    }
  );
});

describe('waitlist helpers', () => {
  it('generates 6-character codes without confusable characters', () => {
    for (let i = 0; i < 50; i += 1) {
      expect(generateReferralCode()).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    }
  });

  it('caps launch progress at 100%', () => {
    expect(progressPercent(250)).toBe(50);
    expect(progressPercent(5000)).toBe(100);
    expect(progressPercent(0)).toBe(0);
  });
});

describe('WaitlistService', () => {
  let repository: ReturnType<typeof makeRepository>;
  let service: WaitlistService;

  beforeEach(() => {
    repository = makeRepository();
    service = new WaitlistService(repository as unknown as WaitlistRepositoryContract);
  });

  it('stores a normalised phone and campus name and returns the campus count', async () => {
    const result = await service.join({ ...baseInput, referredByCode: 'abc123' });

    expect(repository.upsertSignup).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '+2348031234567',
        campusName: 'University of Lagos',
        referredByCode: 'ABC123',
        referralCode: expect.stringMatching(/^[A-Z2-9]{6}$/) as unknown as string
      })
    );
    expect(repository.countForCampus).toHaveBeenCalledWith('university of lagos');
    expect(result).toEqual({
      referralCode: 'K7M2QX',
      campusName: 'University of Lagos',
      campusCount: 42,
      launchThreshold: 500,
      isNew: true
    });
  });

  it('rejects numbers that are not Nigerian mobiles', async () => {
    await expect(service.join({ ...baseInput, phone: '+447700900123' })).rejects.toBeInstanceOf(
      BadRequestException
    );
    expect(repository.upsertSignup).not.toHaveBeenCalled();
  });

  it('rejects a campus name with no letters or digits', async () => {
    await expect(service.join({ ...baseInput, campusName: '-- !!' })).rejects.toBeInstanceOf(
      BadRequestException
    );
  });

  it('retries with a new code when the referral code collides', async () => {
    repository.upsertSignup
      .mockRejectedValueOnce({
        code: '23505',
        constraint: 'campus_waitlist_signups_referral_code_key'
      })
      .mockResolvedValueOnce({
        referralCode: 'ZZZ222',
        campusName: 'UNILAG',
        campusKey: 'unilag',
        created: true
      });

    const result = await service.join(baseInput);

    expect(repository.upsertSignup).toHaveBeenCalledTimes(2);
    expect(result.referralCode).toBe('ZZZ222');
  });

  it('does not retry other database errors', async () => {
    repository.upsertSignup.mockRejectedValue(new Error('db down'));
    await expect(service.join(baseInput)).rejects.toThrow('db down');
    expect(repository.upsertSignup).toHaveBeenCalledTimes(1);
  });

  it('builds the public leaderboard with progress toward launch', async () => {
    const board = await service.leaderboard(10);

    expect(repository.getLeaderboard).toHaveBeenCalledWith(10, 10);
    expect(board).toEqual({
      launchThreshold: 500,
      publicMinimum: 10,
      totalSignups: 900,
      campuses: [
        { campusKey: 'unilag', campusName: 'UNILAG', signups: 750, progressPercent: 100 },
        {
          campusKey: 'covenant university',
          campusName: 'Covenant University',
          signups: 120,
          progressPercent: 24
        }
      ]
    });
  });

  it('pages signups with an opaque cursor', async () => {
    const rows = ['1', '2', '3'].map((i) => ({
      id: `id-${i}`,
      createdAt: `2026-12-0${i}T00:00:00.000000Z`
    }));
    repository.listSignups.mockResolvedValue(rows);

    const page = await service.listSignups({ limit: 2, campusKey: 'unilag' });

    expect(repository.listSignups).toHaveBeenCalledWith({ limit: 2, campusKey: 'unilag' });
    expect(page.items).toHaveLength(2);
    expect(page.pagination.hasMore).toBe(true);
    expect(decodeCursor(page.pagination.nextCursor ?? '')).toEqual({
      createdAt: '2026-12-02T00:00:00.000000Z',
      id: 'id-2'
    });

    await service.listSignups({ limit: 2, cursor: encodeCursor({ createdAt: 'x', id: 'y' }) });
    expect(repository.listSignups).toHaveBeenLastCalledWith({
      limit: 2,
      cursor: { createdAt: 'x', id: 'y' }
    });
  });

  it('rejects a malformed cursor', async () => {
    await expect(service.listSignups({ limit: 2, cursor: '%%%' })).rejects.toBeInstanceOf(
      BadRequestException
    );
  });
});
