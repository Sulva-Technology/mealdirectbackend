import { Inject, Injectable, Logger } from '@nestjs/common';

import { EnvService } from '../../config/env.service.js';
import { toCloudApiPayload } from './whatsapp-messages.js';
import type { OutboundMessage, SendResult, WaId, WhatsAppSender } from './whatsapp.types.js';

const requestTimeoutMs = 10_000;

export class WhatsAppSendError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | undefined,
    readonly errorCode: string | undefined,
    // Network faults, 5xx and rate limits are worth retrying; bad numbers, policy and auth
    // failures are not.
    readonly retryable: boolean
  ) {
    super(message);
    this.name = 'WhatsAppSendError';
  }
}

type GraphErrorBody = {
  error?: { message?: string; code?: number; error_data?: { details?: string } };
};
type GraphSendBody = GraphErrorBody & { messages?: { id?: string }[] };

@Injectable()
export class WhatsAppClient implements WhatsAppSender {
  private readonly logger = new Logger(WhatsAppClient.name);

  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  get configured(): boolean {
    return (
      this.env.get('WHATSAPP_ENABLED') &&
      this.env.get('WHATSAPP_PHONE_NUMBER_ID') !== undefined &&
      this.env.get('WHATSAPP_ACCESS_TOKEN') !== undefined
    );
  }

  async send(waId: WaId, message: OutboundMessage): Promise<SendResult> {
    const phoneNumberId = this.env.get('WHATSAPP_PHONE_NUMBER_ID');
    const accessToken = this.env.get('WHATSAPP_ACCESS_TOKEN');
    if (!this.configured || phoneNumberId === undefined || accessToken === undefined) {
      throw new WhatsAppSendError(
        'WhatsApp is not configured.',
        undefined,
        'NOT_CONFIGURED',
        false
      );
    }

    const url = `${this.env.get('WHATSAPP_GRAPH_BASE_URL')}/${this.env.get('WHATSAPP_API_VERSION')}/${phoneNumberId}/messages`;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(toCloudApiPayload(waId, message)),
        signal: AbortSignal.timeout(requestTimeoutMs)
      });
    } catch (error) {
      throw new WhatsAppSendError(
        `WhatsApp request failed: ${error instanceof Error ? error.message : 'network error'}`,
        undefined,
        'NETWORK',
        true
      );
    }

    const body = (await response.json().catch(() => ({}))) as GraphSendBody;

    if (!response.ok) {
      const code = body.error?.code === undefined ? undefined : String(body.error.code);
      const detail = body.error?.error_data?.details ?? body.error?.message ?? 'Unknown error';
      this.logger.warn(
        `WhatsApp send rejected (${String(response.status)}${code === undefined ? '' : `/${code}`}): ${detail}`
      );
      // 429 + Meta throughput codes (80007, 130429, 131056) are transient; so is any 5xx.
      const retryable =
        response.status >= 500 ||
        response.status === 429 ||
        code === '80007' ||
        code === '130429' ||
        code === '131056';
      throw new WhatsAppSendError(detail, response.status, code, retryable);
    }

    const messageId = body.messages?.[0]?.id;
    if (messageId === undefined) {
      throw new WhatsAppSendError(
        'WhatsApp accepted the request but returned no message id.',
        response.status,
        undefined,
        false
      );
    }
    return { messageId };
  }
}
