import { createHash, randomInt } from 'node:crypto';

import { BadRequestException, Inject, Injectable } from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { WhatsAppMessenger } from './whatsapp-messenger.service.js';
import { text } from './whatsapp-messages.js';
import { WhatsAppRepository } from './whatsapp.repository.js';
import type { WhatsAppRepositoryContract } from './whatsapp.repository.js';
import type { WaId } from './whatsapp.types.js';

// No 0/O or 1/I: the code is read off a chat bubble and typed into the app.
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codeLength = 8;

export function generateLinkCode(): string {
  let code = '';
  for (let i = 0; i < codeLength; i += 1) {
    code += alphabet.charAt(randomInt(alphabet.length));
  }
  return code;
}

/** Display form, e.g. ABCD-2345. Purely cosmetic: matching ignores the dash and case. */
export function formatLinkCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function normalizeLinkCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashLinkCode(normalizedCode: string): string {
  return createHash('sha256').update(normalizedCode).digest('hex');
}

export function maskWaId(waId: string): string {
  return `••••${waId.slice(-4)}`;
}

export type WhatsAppLinkStatus = {
  linked: boolean;
  maskedNumber?: string;
  linkedAt?: string;
};

function invalidCode(): BadRequestException {
  // One message for unknown, expired and already-used codes: nothing to probe.
  return new BadRequestException({
    code: ErrorCodes.VALIDATION_FAILED,
    message:
      'That code is invalid or has expired. Send "hi" to MealDirect on WhatsApp for a new one.'
  });
}

@Injectable()
export class WhatsAppLinkService {
  constructor(
    @Inject(WhatsAppRepository) private readonly repository: WhatsAppRepositoryContract,
    @Inject(WhatsAppMessenger) private readonly messenger: WhatsAppMessenger,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  /** Called by the bot for an unlinked number. The plaintext code exists only in the reply. */
  async issueCode(waId: WaId): Promise<{ code: string; ttlMinutes: number }> {
    const ttlSeconds = this.env.get('WHATSAPP_LINK_CODE_TTL_SECONDS');
    const code = generateLinkCode();
    await this.repository.issueLinkCode(waId, hashLinkCode(code), ttlSeconds);
    return { code: formatLinkCode(code), ttlMinutes: Math.max(1, Math.round(ttlSeconds / 60)) };
  }

  async link(actor: AuthenticatedActor, rawCode: string): Promise<WhatsAppLinkStatus> {
    const normalized = normalizeLinkCode(rawCode);
    if (normalized.length !== codeLength) {
      throw invalidCode();
    }

    const waId = await this.repository.consumeLinkCode(hashLinkCode(normalized), actor.userId);
    if (waId === undefined) {
      throw invalidCode();
    }

    // The user messaged us moments ago, so this is inside the free window.
    await this.messenger.reply(
      waId,
      text(
        '✅ Your WhatsApp is now linked to your MealDirect account.\n\nSay "hi" any time to order food, or "orders" to track your orders.'
      )
    );

    return this.status(actor);
  }

  async status(actor: AuthenticatedActor): Promise<WhatsAppLinkStatus> {
    const contact = await this.repository.findContactByUser(actor.userId);
    if (contact?.linkedAt == null) {
      return { linked: false };
    }
    return { linked: true, maskedNumber: maskWaId(contact.waId), linkedAt: contact.linkedAt };
  }

  async unlink(actor: AuthenticatedActor): Promise<void> {
    const waId = await this.repository.unlinkByUser(actor.userId);
    if (waId !== undefined) {
      await this.messenger.reply(
        waId,
        text(
          'Your WhatsApp was unlinked from MealDirect. Message us again any time to link it back.'
        )
      );
    }
  }
}
