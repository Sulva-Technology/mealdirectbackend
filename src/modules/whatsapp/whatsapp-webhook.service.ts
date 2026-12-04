import { timingSafeEqual } from 'node:crypto';

import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException
} from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import { WhatsAppBotService } from './whatsapp-bot.service.js';
import { parseWhatsAppWebhook } from './whatsapp-payload.js';
import { verifyWhatsAppSignature } from './whatsapp-signature.js';
import { WhatsAppRepository } from './whatsapp.repository.js';
import type { WhatsAppRepositoryContract } from './whatsapp.repository.js';

export type WebhookResult = {
  messages: number;
  duplicates: number;
  statuses: number;
};

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

@Injectable()
export class WhatsAppWebhookService {
  private readonly logger = new Logger(WhatsAppWebhookService.name);

  constructor(
    @Inject(EnvService) private readonly env: EnvService,
    @Inject(WhatsAppRepository) private readonly repository: WhatsAppRepositoryContract,
    @Inject(WhatsAppBotService) private readonly bot: WhatsAppBotService
  ) {}

  private assertEnabled(): void {
    // A disabled channel looks like a route that doesn't exist.
    if (!this.env.get('WHATSAPP_ENABLED')) {
      throw new NotFoundException({ code: ErrorCodes.NOT_FOUND, message: 'Not found.' });
    }
  }

  /** Meta's one-time subscription handshake (GET): echo hub.challenge if the token matches. */
  verifySubscription(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined
  ): string {
    this.assertEnabled();
    const expected = this.env.get('WHATSAPP_VERIFY_TOKEN');
    if (
      mode !== 'subscribe' ||
      token === undefined ||
      expected === undefined ||
      challenge === undefined ||
      !constantTimeEquals(token, expected)
    ) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        message: 'Webhook verification failed.'
      });
    }
    return challenge;
  }

  /**
   * Handles one signed delivery. Authenticity is decided on the exact raw bytes before the
   * body is trusted at all. After that the endpoint always answers 2xx: a failure inside one
   * message is recorded against that message, never turned into a non-2xx that would make
   * Meta redeliver the whole batch (and double-run the messages that already succeeded).
   */
  async process(
    rawBody: string,
    signature: string | undefined,
    payload: unknown
  ): Promise<WebhookResult> {
    this.assertEnabled();
    const appSecret = this.env.get('WHATSAPP_APP_SECRET');
    if (appSecret === undefined || !verifyWhatsAppSignature(rawBody, signature, appSecret)) {
      throw new UnauthorizedException({
        code: ErrorCodes.UNAUTHORIZED,
        message: 'Invalid WhatsApp webhook signature.'
      });
    }

    const phoneNumberId = this.env.get('WHATSAPP_PHONE_NUMBER_ID') ?? '';
    const parsed = parseWhatsAppWebhook(payload, phoneNumberId);
    const result: WebhookResult = { messages: 0, duplicates: 0, statuses: parsed.statuses.length };

    for (const status of parsed.statuses) {
      try {
        await this.repository.applyDeliveryStatus(
          status.messageId,
          status.status,
          status.errorCode,
          status.errorDetail
        );
      } catch (error) {
        this.logger.warn(`Could not record WhatsApp delivery status: ${describe(error)}`);
      }
    }

    // Sequential on purpose: a user's messages must be applied in the order they were sent.
    for (const message of parsed.messages) {
      let firstSeen: boolean;
      try {
        firstSeen = await this.repository.recordInbound(
          message.messageId,
          message.waId,
          message.rawType
        );
      } catch (error) {
        this.logger.error(`Could not record inbound WhatsApp message: ${describe(error)}`);
        continue;
      }
      if (!firstSeen) {
        result.duplicates += 1;
        continue;
      }
      result.messages += 1;

      try {
        const outcome = await this.bot.handle(message);
        await this.repository.finishInbound(message.messageId, outcome, null);
      } catch (error) {
        this.logger.error(`WhatsApp message handling failed: ${describe(error)}`);
        await this.repository
          .finishInbound(message.messageId, 'failed', describe(error))
          .catch(() => undefined);
      }
    }

    return result;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
