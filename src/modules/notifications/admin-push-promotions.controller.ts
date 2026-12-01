import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  Inject,
  Post,
  ServiceUnavailableException,
  UseGuards
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiBody,
  ApiHeader,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags
} from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, IsOptional, Length, NotContains } from 'class-validator';

import { createSuccessEnvelope, type SuccessEnvelope } from '../../common/api/response.js';
import { ErrorCodes } from '../../common/errors/error-codes.js';
import { normalizeIdempotencyKey } from '../../common/http/idempotency-key.js';
import { IsDatabaseUuid } from '../../common/validation.js';
import { EnvService } from '../../config/env.service.js';
import { isPushConfigured } from '../../worker/transports.js';
import type { AuthenticatedActor } from '../auth/actor-context.js';
import { CurrentActor } from '../auth/current-actor.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RequireRoles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import {
  PushPromotionsRepository,
  type QueuedPushPromotion
} from './push-promotions.repository.js';

class CreatePushPromotionDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 80 })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 80)
  @NotContains(String.fromCharCode(0), { message: 'Title contains an invalid character.' })
  title!: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 240 })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 240)
  @NotContains(String.fromCharCode(0), { message: 'Message contains an invalid character.' })
  body!: string;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Use null or omit for all active campuses as a super admin.'
  })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string | null;
}

class QueuedPushPromotionDto implements QueuedPushPromotion {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: 'integer', minimum: 0 })
  queuedCount!: number;
}

class QueuedPushPromotionEnvelopeDto {
  @ApiProperty({ type: QueuedPushPromotionDto })
  data!: QueuedPushPromotionDto;
}

@ApiTags('admin-push-promotions')
@ApiBearerAuth('supabaseAuth')
@Controller('admin/push-promotions')
@UseGuards(JwtAuthGuard, RolesGuard)
@RequireRoles('super_admin', 'campus_admin')
export class AdminPushPromotionsController {
  constructor(
    @Inject(PushPromotionsRepository) private readonly promotions: PushPromotionsRepository,
    @Inject(EnvService) private readonly env: EnvService
  ) {}

  @Post()
  @HttpCode(202)
  @ApiBody({ type: CreatePushPromotionDto })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiAcceptedResponse({
    description: 'Queued a push promotion for eligible customers.',
    type: QueuedPushPromotionEnvelopeDto
  })
  async queue(
    @CurrentActor() actor: AuthenticatedActor,
    @Headers('idempotency-key') rawKey: string | undefined,
    @Body() input: CreatePushPromotionDto
  ): Promise<SuccessEnvelope<QueuedPushPromotion>> {
    let key: string;
    try {
      key = normalizeIdempotencyKey(rawKey);
    } catch (error) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: error instanceof Error ? error.message : 'Invalid Idempotency-Key.'
      });
    }

    const requestedCampusId = input.campusId?.toLowerCase() ?? null;
    const assignedCampusId = actor.campusId?.toLowerCase();
    if (
      actor.role === 'campus_admin' &&
      (assignedCampusId === undefined ||
        (requestedCampusId !== null && requestedCampusId !== assignedCampusId))
    ) {
      throw new ForbiddenException({
        code: ErrorCodes.FORBIDDEN,
        message: 'You can only send promotions to your assigned campus.'
      });
    }
    if (!isPushConfigured(this.env.all)) {
      throw new ServiceUnavailableException('Push delivery is unavailable.');
    }
    return createSuccessEnvelope(
      await this.promotions.queue(actor.userId, key, {
        title: input.title,
        body: input.body,
        campusId: actor.role === 'campus_admin' ? (assignedCampusId ?? null) : requestedCampusId
      })
    );
  }
}
