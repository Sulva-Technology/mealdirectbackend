import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDatabaseUuid } from '../../../common/validation.js';
import {
  IsBoolean,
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

const orderStatuses = [
  'administratively_completed',
  'cancelled',
  'delivered',
  'expired',
  'out_for_delivery',
  'paid',
  'pending_payment',
  'ready',
  'refunded'
] as const;
const batchStatuses = [
  'open',
  'closed',
  'assigned',
  'in_progress',
  'completed',
  'cancelled'
] as const;
const vendorStatuses = ['approved', 'deactivated', 'pending', 'suspended'] as const;
const riderStatuses = ['deactivated', 'pending', 'suspended', 'verified'] as const;
const settlementStatuses = ['approved', 'cancelled', 'draft', 'paid'] as const;
const reviewStatuses = ['approved', 'pending', 'rejected'] as const;
const accountStatuses = ['active', 'suspended', 'deactivated'] as const;
const beneficiaryTypes = ['rider', 'vendor'] as const;
const granularities = ['day', 'week', 'month'] as const;

function trimString(value: unknown): unknown {
  return typeof value === 'string' ? value.trim() : value;
}

export class AdminCursorQueryDto {
  @ApiPropertyOptional({ type: String })
  @IsOptional()
  cursor?: string;

  @ApiPropertyOptional({ default: 20, maximum: 100, minimum: 1, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class AdminOrderListQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ enum: orderStatuses, type: String })
  @IsOptional()
  @IsIn(orderStatuses)
  status?: (typeof orderStatuses)[number];

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  vendorId?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  slotId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class AdminBatchListQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ enum: batchStatuses, type: String })
  @IsOptional()
  @IsIn(batchStatuses)
  status?: (typeof batchStatuses)[number];

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  vendorId?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  zoneId?: string;
}

export class AdminDirectoryQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(120)
  search?: string;
}

export class AdminDashboardQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;
}

export class AdminVendorListQueryDto extends AdminDirectoryQueryDto {
  @ApiPropertyOptional({ enum: vendorStatuses, type: String })
  @IsOptional()
  @IsIn(vendorStatuses)
  status?: (typeof vendorStatuses)[number];
}

export class AdminRiderListQueryDto extends AdminDirectoryQueryDto {
  @ApiPropertyOptional({ enum: riderStatuses, type: String })
  @IsOptional()
  @IsIn(riderStatuses)
  status?: (typeof riderStatuses)[number];
}

export class AdminUserListQueryDto extends AdminDirectoryQueryDto {
  @ApiPropertyOptional({ enum: accountStatuses, type: String })
  @IsOptional()
  @IsIn(accountStatuses)
  status?: (typeof accountStatuses)[number];
}

export class AdminInventoryQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  slotId?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  vendorId?: string;

  @ApiPropertyOptional({ enum: ['available', 'low', 'sold_out'], type: String })
  @IsOptional()
  @IsIn(['available', 'low', 'sold_out'])
  state?: 'available' | 'low' | 'sold_out';
}

export class AdminEscalationQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ enum: ['open', 'investigating', 'resolved', 'rejected'], type: String })
  @IsOptional()
  @IsIn(['open', 'investigating', 'resolved', 'rejected'])
  status?: 'open' | 'investigating' | 'resolved' | 'rejected';

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  category?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  assignee?: string;
}

export class AdminSettlementQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @ApiPropertyOptional({ enum: settlementStatuses, type: String })
  @IsOptional()
  @IsIn(settlementStatuses)
  status?: (typeof settlementStatuses)[number];

  @ApiPropertyOptional({ enum: beneficiaryTypes, type: String })
  @IsOptional()
  @IsIn(beneficiaryTypes)
  beneficiaryType?: (typeof beneficiaryTypes)[number];
}

export class AdminReviewQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ enum: reviewStatuses, type: String })
  @IsOptional()
  @IsIn(reviewStatuses)
  status?: (typeof reviewStatuses)[number];

  @ApiPropertyOptional({ maximum: 5, minimum: 1, type: Number })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  vendorId?: string;
}

export class AdminAnalyticsQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dateFrom?: string;

  @ApiPropertyOptional({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', type: String })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  dateTo?: string;

  @ApiPropertyOptional({ enum: granularities, type: String })
  @IsOptional()
  @IsIn(granularities)
  granularity?: (typeof granularities)[number];
}

export class AdminAuditLogQueryDto extends AdminCursorQueryDto {
  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  actorId?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  action?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  entityType?: string;

  @ApiPropertyOptional({ format: 'uuid', type: String })
  @IsOptional()
  @IsDatabaseUuid()
  entityId?: string;

  @ApiPropertyOptional({ type: String })
  @IsOptional()
  @IsString()
  requestId?: string;
}

export class UuidIdParamDto {
  @IsDatabaseUuid()
  id!: string;
}

export class AdminOrderIdParamDto {
  @IsDatabaseUuid()
  orderId!: string;
}

export class AdminBatchIdParamDto {
  @IsDatabaseUuid()
  batchId!: string;
}

export class AdminBatchChatQueryDto extends AdminCursorQueryDto {}

export class AdminVendorIdParamDto {
  @IsDatabaseUuid()
  vendorId!: string;
}

export class AdminRiderIdParamDto {
  @IsDatabaseUuid()
  riderId!: string;
}

export class AdminUserIdParamDto {
  @IsDatabaseUuid()
  userId!: string;
}

export class AdminInventoryIdParamDto {
  @IsDatabaseUuid()
  inventoryId!: string;
}

export class AdminReviewIdParamDto {
  @IsDatabaseUuid()
  reviewId!: string;
}

export class AdminStatusTransitionDto {
  @IsIn(orderStatuses)
  status!: (typeof orderStatuses)[number];

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class AdminPickupHandoverDto {
  @ApiPropertyOptional({
    description:
      'Why the vendor could not complete the handover with the customer code (recorded in the order history). Required, 3-500 characters.',
    maxLength: 500,
    minLength: 3,
    type: String
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

export class AdminReasonDto {
  @ApiPropertyOptional({ maxLength: 500, type: String })
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class AdminAssignRiderDto {
  @IsDatabaseUuid()
  riderId!: string;
}

export class AdminVendorDeliveryDto {
  @IsDatabaseUuid()
  vendorId!: string;
}

export class AdminInventoryAdjustmentDto {
  @Type(() => Number)
  @IsInt()
  delta!: number;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  reason!: string;
}

export class AdminInventorySetTotalDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  quantityTotal!: number;
}

export class AdminSupportNoteDto {
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  note!: string;
}

export class AdminSupportEscalationDto {
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  reason!: string;
}

export class AdminResolveUserIssuesDto {
  @ApiPropertyOptional({ maxLength: 2000, type: String })
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(2000)
  note?: string;
}

export class AdminSettlementGenerationDto {
  @IsIn(beneficiaryTypes)
  beneficiaryType!: (typeof beneficiaryTypes)[number];

  @IsDatabaseUuid()
  beneficiaryId!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  settlementDate!: string;
}

export class AdminMarkPaidDto {
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  externalReference!: string;
}

export class AdminSettlementAdjustmentDto {
  @Type(() => Number)
  @IsInt()
  amountKobo!: number;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  description!: string;
}

export class AdminCreateVendorDto {
  @IsDatabaseUuid()
  campusId!: string;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  legalName!: string;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  displayName!: string;

  @Transform(({ value }) => trimString(value))
  @IsString()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  slug!: string;
}

export class AdminPatchVendorDto {
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  phone?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class AdminVendorUserDto {
  @IsDatabaseUuid()
  userId!: string;

  @IsIn(['owner', 'staff'])
  role!: 'owner' | 'staff';
}

export class AdminCreateVendorInvitationDto {
  @Transform(({ value }) => trimString(value))
  @IsEmail()
  email!: string;

  @IsIn(['owner', 'staff'])
  role: 'owner' | 'staff' = 'staff';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(168)
  expiresInHours?: number = 72;
}

export class AdminModerateReviewDto {
  @IsIn(reviewStatuses)
  status!: (typeof reviewStatuses)[number];
}

export class AdminEscalationAssignDto {
  @IsDatabaseUuid()
  adminUserId!: string;
}

export class AdminEscalationResolveDto {
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  resolution!: string;
}

export class AdminCreateMembershipDto {
  // Exactly one of userId / email. An email with no Meal Direct account is sent a
  // Supabase invite and granted the role once the account exists.
  @IsOptional()
  @IsDatabaseUuid()
  userId?: string;

  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsEmail()
  email?: string;

  @IsIn([
    'super_admin',
    'campus_admin',
    'finance_admin',
    'operations_admin',
    'support_admin',
    'readonly_admin'
  ])
  role!:
    | 'super_admin'
    | 'campus_admin'
    | 'finance_admin'
    | 'operations_admin'
    | 'support_admin'
    | 'readonly_admin';

  @IsOptional()
  @IsDatabaseUuid()
  campusId?: string;
}
