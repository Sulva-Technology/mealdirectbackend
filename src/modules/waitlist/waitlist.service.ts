import { randomInt } from 'node:crypto';

import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import { createCursorPage, decodeCursor, encodeCursor } from '../../common/api/pagination.js';
import type { CursorPage } from '../../common/api/pagination.js';
import { ErrorCodes } from '../../common/errors/error-codes.js';
import { WaitlistRepository } from './waitlist.repository.js';
import { WAITLIST_LAUNCH_THRESHOLD, WAITLIST_PUBLIC_MINIMUM } from './waitlist.types.js';
import type {
  CampusLeaderboard,
  JoinWaitlistInput,
  JoinWaitlistResult,
  WaitlistRepositoryContract,
  WaitlistRole,
  WaitlistSignup,
  WaitlistSummary
} from './waitlist.types.js';

const referralAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const referralLength = 6;
const maxCodeAttempts = 4;

function badRequest(message: string): BadRequestException {
  return new BadRequestException({ code: ErrorCodes.VALIDATION_FAILED, message });
}

/**
 * Normalises a Nigerian mobile number to +234XXXXXXXXXX. Accepts 0803..., 803...,
 * 234803... and +234 803 ... with spaces, dashes or brackets. Returns undefined when it is
 * not a Nigerian mobile number (mobile ranges start 7, 8 or 9 after the country code).
 */
export function normalizeNigerianPhone(raw: string): string | undefined {
  const digits = raw.replace(/[\s\-().]/g, '');
  const match = /^(?:\+?234|0)?([789][01]\d{8})$/.exec(digits);
  return match?.[1] === undefined ? undefined : `+234${match[1]}`;
}

export function generateReferralCode(): string {
  let code = '';
  for (let i = 0; i < referralLength; i += 1) {
    code += referralAlphabet.charAt(randomInt(referralAlphabet.length));
  }
  return code;
}

export function progressPercent(signups: number, threshold = WAITLIST_LAUNCH_THRESHOLD): number {
  return Math.min(100, Math.round((signups / threshold) * 100));
}

function isReferralCodeCollision(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return code === '23505' && typeof constraint === 'string' && constraint.includes('referral_code');
}

@Injectable()
export class WaitlistService {
  constructor(
    @Inject(WaitlistRepository) private readonly repository: WaitlistRepositoryContract
  ) {}

  async join(input: JoinWaitlistInput): Promise<JoinWaitlistResult> {
    const phone = normalizeNigerianPhone(input.phone);
    if (phone === undefined) {
      throw badRequest('Enter a Nigerian mobile number, e.g. 0803 123 4567.');
    }
    const campusName = input.campusName.replace(/\s+/g, ' ').trim();
    if (campusName.replace(/[^A-Za-z0-9]/g, '').length < 2) {
      throw badRequest('Enter your campus name.');
    }
    const referredByCode = input.referredByCode?.toUpperCase();

    for (let attempt = 1; ; attempt += 1) {
      try {
        const saved = await this.repository.upsertSignup({
          ...input,
          phone,
          campusName,
          referralCode: generateReferralCode(),
          ...(referredByCode === undefined ? {} : { referredByCode })
        });
        const campusCount = await this.repository.countForCampus(saved.campusKey);
        return {
          referralCode: saved.referralCode,
          campusName: saved.campusName,
          campusCount,
          launchThreshold: WAITLIST_LAUNCH_THRESHOLD,
          isNew: saved.created
        };
      } catch (error) {
        if (attempt < maxCodeAttempts && isReferralCodeCollision(error)) {
          continue;
        }
        throw error;
      }
    }
  }

  async leaderboard(limit = 20): Promise<CampusLeaderboard> {
    const { total, rows } = await this.repository.getLeaderboard(WAITLIST_PUBLIC_MINIMUM, limit);
    return {
      launchThreshold: WAITLIST_LAUNCH_THRESHOLD,
      publicMinimum: WAITLIST_PUBLIC_MINIMUM,
      totalSignups: total,
      campuses: rows.map((row) => ({ ...row, progressPercent: progressPercent(row.signups) }))
    };
  }

  async summary(): Promise<WaitlistSummary> {
    const raw = await this.repository.getSummary();
    return {
      ...raw,
      launchThreshold: WAITLIST_LAUNCH_THRESHOLD,
      campuses: raw.campuses.map((campus) => ({
        ...campus,
        progressPercent: progressPercent(campus.total)
      }))
    };
  }

  async listSignups(query: {
    campusKey?: string;
    role?: WaitlistRole;
    cursor?: string;
    limit: number;
  }): Promise<CursorPage<WaitlistSignup>> {
    let cursor: { createdAt: string; id: string } | undefined;
    if (query.cursor !== undefined) {
      try {
        const payload = decodeCursor(query.cursor);
        if (typeof payload.createdAt !== 'string' || typeof payload.id !== 'string') {
          throw new Error('bad cursor');
        }
        cursor = { createdAt: payload.createdAt, id: payload.id };
      } catch {
        throw badRequest('Invalid cursor.');
      }
    }
    const rows = await this.repository.listSignups({
      limit: query.limit,
      ...(query.campusKey === undefined ? {} : { campusKey: query.campusKey }),
      ...(query.role === undefined ? {} : { role: query.role }),
      ...(cursor === undefined ? {} : { cursor })
    });
    return createCursorPage(rows, query.limit, (row) =>
      encodeCursor({ createdAt: row.createdAt, id: row.id })
    );
  }
}
