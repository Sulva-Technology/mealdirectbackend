import { Body, Controller, Delete, Get, HttpCode, Inject, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';

import { createSuccessEnvelope } from '../../common/api/response.js';
import type { SuccessEnvelope } from '../../common/api/response.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { CurrentActor } from '../auth/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RequireRoles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { LinkWhatsAppDto, WhatsAppLinkStatusEnvelopeDto } from './dto/whatsapp.dto.js';
import { WhatsAppLinkService } from './whatsapp-link.service.js';
import type { WhatsAppLinkStatus } from './whatsapp-link.service.js';

@ApiTags('whatsapp')
@ApiBearerAuth('supabaseAuth')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, or expired Supabase JWT.' })
@Controller('whatsapp/link')
@UseGuards(JwtAuthGuard, RolesGuard)
@RequireRoles('customer')
export class WhatsAppLinkController {
  constructor(@Inject(WhatsAppLinkService) private readonly links: WhatsAppLinkService) {}

  @Get()
  @ApiOkResponse({
    description: 'Whether this account has a WhatsApp number linked.',
    type: WhatsAppLinkStatusEnvelopeDto
  })
  async status(
    @CurrentActor() actor: AuthenticatedActor
  ): Promise<SuccessEnvelope<WhatsAppLinkStatus>> {
    return createSuccessEnvelope(await this.links.status(actor));
  }

  @Post()
  @HttpCode(200)
  @ApiOkResponse({
    description: 'Links the WhatsApp number that received the code to this account.',
    type: WhatsAppLinkStatusEnvelopeDto
  })
  @ApiBadRequestResponse({ description: 'The code is invalid, expired, or already used.' })
  async link(
    @CurrentActor() actor: AuthenticatedActor,
    @Body() input: LinkWhatsAppDto
  ): Promise<SuccessEnvelope<WhatsAppLinkStatus>> {
    return createSuccessEnvelope(await this.links.link(actor, input.code));
  }

  @Delete()
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'WhatsApp number unlinked (no-op when none was linked).' })
  async unlink(@CurrentActor() actor: AuthenticatedActor): Promise<void> {
    await this.links.unlink(actor);
  }
}
