import { Body, Controller, Get, HttpCode, Inject, Post, Query } from '@nestjs/common';
import { ApiBadRequestResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { createSuccessEnvelope } from '../../common/api/response.js';
import type { SuccessEnvelope } from '../../common/api/response.js';
import { JoinWaitlistDto, WaitlistLeaderboardQueryDto } from './dto/waitlist.dto.js';
import { WaitlistService } from './waitlist.service.js';
import { WAITLIST_LAUNCH_THRESHOLD } from './waitlist.types.js';
import type { CampusLeaderboard, JoinWaitlistResult } from './waitlist.types.js';

/** Public campus waitlist used by the landing page. No contact details are ever returned. */
@ApiTags('waitlist')
@Controller('waitlist')
export class WaitlistController {
  constructor(@Inject(WaitlistService) private readonly waitlist: WaitlistService) {}

  @Post()
  @HttpCode(200)
  @ApiOkResponse({
    description:
      'Joins the waitlist for a campus (one signup per phone per campus; repeating it updates the survey answers). Returns the referral code to share and the campus count.'
  })
  @ApiBadRequestResponse({ description: 'Invalid phone, missing consent or malformed answers.' })
  async join(@Body() input: JoinWaitlistDto): Promise<SuccessEnvelope<JoinWaitlistResult>> {
    // Honeypot: real people never see the "website" field. Answer like a success so bots
    // learn nothing, but store nothing.
    if (input.website !== undefined && input.website.trim().length > 0) {
      return createSuccessEnvelope({
        referralCode: 'MEALDR',
        campusName: input.campusName,
        campusCount: 1,
        launchThreshold: WAITLIST_LAUNCH_THRESHOLD,
        isNew: true
      });
    }
    const { contactConsent: _consent, website: _website, ...rest } = input;
    return createSuccessEnvelope(await this.waitlist.join(rest));
  }

  @Get('campuses')
  @ApiOkResponse({
    description:
      'Public campus leaderboard: campus name and signup count for campuses above the public minimum, with progress toward the launch threshold.'
  })
  async leaderboard(
    @Query() query: WaitlistLeaderboardQueryDto
  ): Promise<SuccessEnvelope<CampusLeaderboard>> {
    return createSuccessEnvelope(await this.waitlist.leaderboard(query.limit ?? 20));
  }
}
