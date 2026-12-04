import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';

import { createSuccessEnvelope } from '../../common/api/response.js';
import type { SuccessEnvelope } from '../../common/api/response.js';
import { EnvService } from '../../config/env.service.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RequireRoles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { WhatsAppAdminOverviewEnvelopeDto } from './dto/whatsapp.dto.js';
import { WhatsAppRepository } from './whatsapp.repository.js';
import type { FailedWhatsAppMessage, WhatsAppOverview } from './whatsapp.types.js';

type AdminOverview = {
  enabled: boolean;
  totals: WhatsAppOverview;
  recentFailures: FailedWhatsAppMessage[];
};

@ApiTags('admin-whatsapp')
@ApiBearerAuth('supabaseAuth')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, or expired Supabase JWT.' })
@ApiForbiddenResponse({ description: 'Super admin role is required.' })
@Controller('admin/whatsapp')
@UseGuards(JwtAuthGuard, RolesGuard)
@RequireRoles('super_admin')
export class WhatsAppAdminController {
  constructor(
    @Inject(WhatsAppRepository) private readonly repository: WhatsAppRepository,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  @Get('overview')
  @ApiOkResponse({
    description: 'WhatsApp channel health: contact counts, 24h traffic, and recent failures.',
    type: WhatsAppAdminOverviewEnvelopeDto
  })
  async overview(): Promise<SuccessEnvelope<AdminOverview>> {
    const [totals, recentFailures] = await Promise.all([
      this.repository.overview(),
      this.repository.recentFailures(20)
    ]);
    return createSuccessEnvelope({
      enabled: this.env.get('WHATSAPP_ENABLED'),
      totals,
      recentFailures
    });
  }
}
