import { Inject, Injectable, Logger } from '@nestjs/common';

import { EnvService } from '../../config/env.service.js';
import { messageKind, text } from './whatsapp-messages.js';
import { WhatsAppClient, WhatsAppSendError } from './whatsapp.client.js';
import { WhatsAppRepository } from './whatsapp.repository.js';
import type { WhatsAppRepositoryContract } from './whatsapp.repository.js';
import type { OutboundMessage, WaId, WhatsAppSender } from './whatsapp.types.js';

// Meta's customer-service window is 24h from the user's last message. Stop a few minutes
// short so clock skew can't turn a "free" reply into a billed out-of-window message.
const windowMs = (24 * 60 - 5) * 60 * 1000;

export type NotifyOutcome = 'sent' | 'sent_template' | 'skipped_window' | 'skipped_duplicate';

export function isWithinFreeWindow(lastInboundAt: string | null, now: Date = new Date()): boolean {
  if (lastInboundAt === null) return false;
  const last = Date.parse(lastInboundAt);
  return Number.isFinite(last) && now.getTime() - last < windowMs;
}

/**
 * The single place that sends WhatsApp messages. It owns two cost/safety rules:
 *  - free-form messages go out only inside the free 24h window (bot replies always are);
 *  - every send is logged, and order-status pushes are idempotent per notification.
 */
@Injectable()
export class WhatsAppMessenger {
  private readonly logger = new Logger(WhatsAppMessenger.name);

  constructor(
    @Inject(WhatsAppRepository) private readonly repository: WhatsAppRepositoryContract,
    @Inject(WhatsAppClient) private readonly sender: WhatsAppSender,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  /** Bot reply to a message the user just sent. Never throws: a failed reply is logged. */
  async reply(waId: WaId, message: OutboundMessage): Promise<boolean> {
    try {
      await this.deliver(waId, message, {});
      return true;
    } catch (error) {
      this.logger.warn(`Reply to a WhatsApp contact failed: ${describe(error)}`);
      return false;
    }
  }

  /**
   * Order-status push from the outbox. Inside the free window: plain text. Outside it: a
   * template only if one is configured (that is the only paid path); otherwise skipped, so
   * the default configuration never incurs a per-message charge. Throws on retryable provider
   * errors so the outbox retries; non-retryable ones are recorded and swallowed.
   */
  async notify(input: {
    waId: WaId;
    lastInboundAt: string | null;
    notificationId: string;
    orderId: string;
    body: string;
  }): Promise<NotifyOutcome> {
    const inWindow = isWithinFreeWindow(input.lastInboundAt);
    const template = this.env.get('WHATSAPP_ORDER_UPDATE_TEMPLATE');

    let message: OutboundMessage;
    if (inWindow) {
      message = text(input.body);
    } else if (template !== undefined) {
      message = {
        type: 'template',
        name: template,
        language: this.env.get('WHATSAPP_TEMPLATE_LANGUAGE'),
        bodyParams: [input.body]
      };
    } else {
      return 'skipped_window';
    }

    try {
      const sent = await this.deliver(input.waId, message, {
        notificationId: input.notificationId,
        orderId: input.orderId
      });
      if (!sent) return 'skipped_duplicate';
    } catch (error) {
      if (error instanceof WhatsAppSendError && !error.retryable) {
        this.logger.warn(`Order update not delivered (not retryable): ${describe(error)}`);
        return 'skipped_window';
      }
      throw error;
    }
    return inWindow ? 'sent' : 'sent_template';
  }

  /** Returns false when the notification was already sent (idempotent no-op). */
  private async deliver(
    waId: WaId,
    message: OutboundMessage,
    link: { notificationId?: string; orderId?: string }
  ): Promise<boolean> {
    const logId = await this.repository.logOutbound({
      waId,
      kind: messageKind(message),
      ...(link.notificationId === undefined ? {} : { notificationId: link.notificationId }),
      ...(link.orderId === undefined ? {} : { orderId: link.orderId })
    });
    if (logId === undefined) return false;

    try {
      const result = await this.sender.send(waId, message);
      await this.repository.markOutboundSent(logId, result.messageId);
      return true;
    } catch (error) {
      const code = error instanceof WhatsAppSendError ? (error.errorCode ?? null) : null;
      await this.repository.markOutboundFailed(logId, code, describe(error));
      throw error;
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
