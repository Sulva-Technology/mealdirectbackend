import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  Equals,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength
} from 'class-validator';

import {
  budgetBands,
  foodSources,
  frequencyBands,
  painPoints,
  waitlistRoles
} from '../waitlist.types.js';
import type {
  BudgetBand,
  FoodSource,
  FrequencyBand,
  PainPoint,
  WaitlistRole
} from '../waitlist.types.js';

function trimOrUndefined(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

export class JoinWaitlistDto {
  @ApiProperty({ example: 'Ada Okafor', minLength: 2, maxLength: 120, type: String })
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  fullName!: string;

  @ApiProperty({
    description: 'Nigerian mobile (WhatsApp) number. Normalised to +234XXXXXXXXXX.',
    example: '0803 123 4567',
    type: String
  })
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(32)
  phone!: string;

  @ApiPropertyOptional({ example: 'ada@example.com', type: String })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiProperty({ example: 'University of Lagos', minLength: 2, maxLength: 120, type: String })
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  campusName!: string;

  @ApiPropertyOptional({ example: 'Lagos', maxLength: 40, type: String })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(40)
  state?: string;

  @ApiProperty({ enum: waitlistRoles, default: 'student', type: String })
  @IsIn(waitlistRoles)
  role: WaitlistRole = 'student';

  @ApiPropertyOptional({
    enum: foodSources,
    type: String,
    description: 'Where you get most meals today.'
  })
  @IsOptional()
  @IsIn(foodSources)
  currentFoodSource?: FoodSource;

  @ApiPropertyOptional({
    enum: budgetBands,
    type: String,
    description: 'Usual spend per meal, in naira.'
  })
  @IsOptional()
  @IsIn(budgetBands)
  budgetBand?: BudgetBand;

  @ApiPropertyOptional({
    enum: frequencyBands,
    type: String,
    description: 'Delivered meals you would order per week.'
  })
  @IsOptional()
  @IsIn(frequencyBands)
  ordersPerWeekBand?: FrequencyBand;

  @ApiPropertyOptional({
    enum: painPoints,
    type: String,
    description: 'Biggest problem with campus food today.'
  })
  @IsOptional()
  @IsIn(painPoints)
  biggestPain?: PainPoint;

  @ApiPropertyOptional({
    maxLength: 500,
    type: String,
    description: 'What would make you order every day?'
  })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(500)
  feedback?: string;

  @ApiPropertyOptional({
    description: 'Referral code from a ?ref=CODE share link.',
    example: 'K7M2QX',
    type: String
  })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @Matches(/^[A-Za-z0-9]{4,12}$/)
  referredByCode?: string;

  @ApiPropertyOptional({ maxLength: 80, type: String })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(80)
  utmSource?: string;

  @ApiPropertyOptional({ maxLength: 80, type: String })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(80)
  utmMedium?: string;

  @ApiPropertyOptional({ maxLength: 80, type: String })
  @IsOptional()
  @Transform(({ value }) => trimOrUndefined(value))
  @IsString()
  @MaxLength(80)
  utmCampaign?: string;

  @ApiProperty({
    description: 'Must be true: agrees to be contacted on WhatsApp/SMS about the campus launch.',
    type: Boolean
  })
  @Equals(true, { message: 'Please agree to be contacted about your campus launch.' })
  contactConsent!: boolean;

  @ApiPropertyOptional({ description: 'Leave empty. Spam trap for bots.', type: String })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;
}

export class WaitlistLeaderboardQueryDto {
  @ApiPropertyOptional({ default: 20, maximum: 50, minimum: 1, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number = 20;
}

export class WaitlistSignupsQueryDto {
  @ApiPropertyOptional({ type: String, description: 'campusKey from the summary.' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  campusKey?: string;

  @ApiPropertyOptional({ enum: waitlistRoles, type: String })
  @IsOptional()
  @IsIn(waitlistRoles)
  role?: WaitlistRole;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  cursor?: string;

  @ApiPropertyOptional({ default: 50, maximum: 100, minimum: 1, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 50;
}
