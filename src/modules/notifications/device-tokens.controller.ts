import {
  Body,
  ConflictException,
  Controller,
  Delete,
  HttpCode,
  Inject,
  Param,
  Post,
  ServiceUnavailableException,
  UseGuards
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiNoContentResponse,
  ApiTags,
  ApiUnauthorizedResponse
} from '@nestjs/swagger';

import type { AuthenticatedActor } from '../auth/actor-context.js';
import { CurrentActor } from '../auth/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import {
  NoActiveDeviceTokensError,
  PushChannel
} from '../../notifications/channels/push.channel.js';
import { isPushConfigured } from '../../worker/transports.js';
import { DeviceTokensRepository } from './device-tokens.repository.js';
import { RegisterDeviceTokenDto } from './dto/device-token.dto.js';

@ApiTags('notifications')
@ApiBearerAuth('supabaseAuth')
@ApiUnauthorizedResponse({ description: 'Missing, invalid, or expired Supabase JWT.' })
@Controller('me/device-tokens')
@UseGuards(JwtAuthGuard)
export class DeviceTokensController {
  constructor(
    @Inject(DeviceTokensRepository) private readonly repository: DeviceTokensRepository,
    @Inject(PushChannel) private readonly push: PushChannel,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  @Post()
  @HttpCode(204)
  @ApiBody({ type: RegisterDeviceTokenDto })
  @ApiNoContentResponse({
    description: 'Registers (or refreshes) a push device token for the current user.'
  })
  async register(
    @CurrentActor() actor: AuthenticatedActor,
    @Body() dto: RegisterDeviceTokenDto
  ): Promise<void> {
    await this.repository.register(actor.userId, dto.token, dto.platform);
  }

  @Post('test')
  @HttpCode(204)
  @ApiNoContentResponse({
    description: 'Sends a test push notification to all active tokens for the current user.'
  })
  async test(@CurrentActor() actor: AuthenticatedActor): Promise<void> {
    // Without FCM credentials the push sender is a silent no-op, so a "successful" test
    // would be a lie. Say so instead of returning 204 with nothing delivered.
    if (!isPushConfigured(this.env.all)) {
      throw new ServiceUnavailableException({
        code: ErrorCodes.PUSH_UNAVAILABLE,
        message: 'Push notifications are not configured on the server (FCM credentials missing).'
      });
    }
    try {
      await this.push.deliverToUser(actor.userId, {
        to: actor.userId,
        title: 'Meal Direct test notification',
        body: 'Push notifications are connected.',
        linkPath: '/notifications'
      });
    } catch (error) {
      if (error instanceof NoActiveDeviceTokensError) {
        throw new ConflictException({
          code: ErrorCodes.NO_DEVICE_TOKENS,
          message: 'No device is registered for push. Turn Push off and on again, then retry.'
        });
      }
      throw error;
    }
  }

  @Delete(':token')
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'Unregisters a push device token for the current user.' })
  async remove(
    @CurrentActor() actor: AuthenticatedActor,
    @Param('token') token: string
  ): Promise<void> {
    await this.repository.remove(actor.userId, token);
  }
}
