import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';

import { createSuccessEnvelope } from '../../common/api/response.js';
import type { SuccessEnvelope } from '../../common/api/response.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { OAuthConsentDecisionDto } from './dto/oauth-consent.dto.js';
import {
  OAuthConsentService,
  type ConsentDecision,
  type ConsentDetails
} from './oauth-consent.service.js';

function accessToken(request: FastifyRequest): string {
  // JwtAuthGuard has already verified this header.
  return (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
}

/**
 * Consent screen backend for "Connect MealDirect" in AI apps (ChatGPT, Claude, ...). Supabase
 * Auth sends the customer to the customer app's /oauth/consent page, which uses these.
 */
@ApiTags('oauth')
@ApiBearerAuth('supabaseAuth')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, or expired Supabase JWT.' })
@ApiParam({
  name: 'authorizationId',
  description: 'authorization_id from the Supabase consent redirect.',
  type: String
})
@Controller('oauth/authorizations')
@UseGuards(JwtAuthGuard)
export class OAuthConsentController {
  constructor(@Inject(OAuthConsentService) private readonly consent: OAuthConsentService) {}

  @Get(':authorizationId')
  @ApiOperation({ summary: 'Which app is asking to connect, and for what.' })
  @ApiOkResponse({
    description: 'needs_consent with client details, or redirect when already approved.'
  })
  @ApiNotFoundResponse({ description: 'The request expired or does not belong to this account.' })
  async details(
    @Req() request: FastifyRequest,
    @Param('authorizationId') authorizationId: string
  ): Promise<SuccessEnvelope<ConsentDetails>> {
    return createSuccessEnvelope(await this.consent.details(accessToken(request), authorizationId));
  }

  @Post(':authorizationId/consent')
  @HttpCode(200)
  @ApiOperation({ summary: 'Approve or deny the connection; returns where to send the browser.' })
  @ApiOkResponse({ description: 'redirectUrl back to the AI app.' })
  async decide(
    @Req() request: FastifyRequest,
    @Param('authorizationId') authorizationId: string,
    @Body() input: OAuthConsentDecisionDto
  ): Promise<SuccessEnvelope<ConsentDecision>> {
    return createSuccessEnvelope(
      await this.consent.decide(accessToken(request), authorizationId, input.action)
    );
  }
}
