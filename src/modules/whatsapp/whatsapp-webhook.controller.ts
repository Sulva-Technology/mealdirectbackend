import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { WhatsAppWebhookService } from './whatsapp-webhook.service.js';
import type { WebhookResult } from './whatsapp-webhook.service.js';

function firstQueryValue(value: unknown): string | undefined {
  const candidate: unknown = Array.isArray(value) ? (value as unknown[])[0] : value;
  return typeof candidate === 'string' ? candidate : undefined;
}

@ApiTags('whatsapp')
@Controller('whatsapp/webhook')
export class WhatsAppWebhookController {
  constructor(@Inject(WhatsAppWebhookService) private readonly webhook: WhatsAppWebhookService) {}

  @Get()
  @ApiOperation({ summary: 'Meta webhook subscription handshake (echoes hub.challenge).' })
  @ApiOkResponse({ description: 'Challenge echoed as plain text.' })
  verify(@Req() request: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): string {
    const query = request.query as Record<string, unknown>;
    const challenge = this.webhook.verifySubscription(
      firstQueryValue(query['hub.mode']),
      firstQueryValue(query['hub.verify_token']),
      firstQueryValue(query['hub.challenge'])
    );
    void reply.header('content-type', 'text/plain; charset=utf-8');
    return challenge;
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'Receives signed WhatsApp inbound messages and delivery statuses.' })
  @ApiOkResponse({ description: 'Delivery accepted.' })
  @ApiUnauthorizedResponse({ description: 'Missing or invalid X-Hub-Signature-256.' })
  async receive(@Req() request: FastifyRequest, @Body() payload: unknown): Promise<WebhookResult> {
    const header = request.headers['x-hub-signature-256'];
    const signature = Array.isArray(header) ? header[0] : header;
    // Signature verification MUST use the exact bytes Meta signed; the JSON parser in
    // app.factory preserves them on request.rawBody. Re-stringifying could drift, so refuse.
    const rawBody = request.rawBody;
    if (rawBody === undefined || rawBody.length === 0) {
      throw new UnauthorizedException({
        code: ErrorCodes.UNAUTHORIZED,
        message: 'WhatsApp webhook raw body was not preserved.'
      });
    }
    return this.webhook.process(rawBody, signature, payload);
  }
}
