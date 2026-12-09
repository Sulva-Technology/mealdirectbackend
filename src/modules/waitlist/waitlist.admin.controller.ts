import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';

import { createListEnvelope, createSuccessEnvelope } from '../../common/api/response.js';
import type { ListEnvelope, SuccessEnvelope } from '../../common/api/response.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RequireRoles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { WaitlistSignupsQueryDto } from './dto/waitlist.dto.js';
import { WaitlistService } from './waitlist.service.js';
import type { WaitlistSignup, WaitlistSummary } from './waitlist.types.js';

/**
 * Waitlist read models for the growth team. Super admin only: the waitlist is about campuses
 * that are not live yet (no campus admin scope applies) and the list holds contact details.
 */
@ApiTags('admin')
@ApiBearerAuth('supabaseAuth')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, or expired Supabase JWT.' })
@ApiForbiddenResponse({ description: 'Super admin role is required.' })
@Controller('admin/waitlist')
@UseGuards(JwtAuthGuard, RolesGuard)
@RequireRoles('super_admin')
export class WaitlistAdminController {
  constructor(@Inject(WaitlistService) private readonly waitlist: WaitlistService) {}

  @Get('summary')
  @ApiOkResponse({
    description:
      'Per-campus demand (signups by role, last 7 days, referred, high-intent %, top pain and budget), survey breakdowns, traffic sources and top referrers.'
  })
  async summary(): Promise<SuccessEnvelope<WaitlistSummary>> {
    return createSuccessEnvelope(await this.waitlist.summary());
  }

  @Get('signups')
  @ApiOkResponse({
    description: 'Waitlist signups with contact details and answers, newest first.'
  })
  async signups(@Query() query: WaitlistSignupsQueryDto): Promise<ListEnvelope<WaitlistSignup>> {
    const page = await this.waitlist.listSignups({
      limit: query.limit ?? 50,
      ...(query.campusKey === undefined ? {} : { campusKey: query.campusKey }),
      ...(query.role === undefined ? {} : { role: query.role }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor })
    });
    return createListEnvelope(page.items, page.pagination);
  }
}
