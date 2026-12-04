import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, Length } from 'class-validator';

export class LinkWhatsAppDto {
  @ApiProperty({
    description:
      'The one-time code the MealDirect WhatsApp bot sent to your number (e.g. ABCD-2345). Case and dashes are ignored.',
    example: 'ABCD-2345',
    maxLength: 16,
    minLength: 8,
    type: String
  })
  @IsString()
  @Length(8, 16)
  code!: string;
}

export class WhatsAppLinkStatusDto {
  @ApiProperty({ type: Boolean })
  linked!: boolean;

  @ApiPropertyOptional({ description: 'Last four digits of the linked number.', type: String })
  maskedNumber?: string;

  @ApiPropertyOptional({ format: 'date-time', type: String })
  linkedAt?: string;
}

export class WhatsAppLinkStatusEnvelopeDto {
  @ApiProperty({ type: () => WhatsAppLinkStatusDto })
  data!: WhatsAppLinkStatusDto;
}

export class WhatsAppOverviewDto {
  @ApiProperty({ type: Number }) contactsTotal!: number;
  @ApiProperty({ type: Number }) contactsLinked!: number;
  @ApiProperty({ type: Number }) inboundLast24h!: number;
  @ApiProperty({ type: Number }) inboundFailedLast24h!: number;
  @ApiProperty({ type: Number }) outboundLast24h!: number;
  @ApiProperty({ type: Number }) outboundFailedLast24h!: number;
}

export class WhatsAppFailureDto {
  @ApiProperty({ enum: ['inbound', 'outbound'], type: String }) direction!: 'inbound' | 'outbound';
  @ApiProperty({ description: 'Partially masked number.', type: String }) waId!: string;
  @ApiProperty({ nullable: true, type: String }) detail!: string | null;
  @ApiProperty({ type: String }) occurredAt!: string;
}

export class WhatsAppAdminOverviewDto {
  @ApiProperty({ type: Boolean }) enabled!: boolean;
  @ApiProperty({ type: () => WhatsAppOverviewDto }) totals!: WhatsAppOverviewDto;
  @ApiProperty({ isArray: true, type: () => WhatsAppFailureDto })
  recentFailures!: WhatsAppFailureDto[];
}

export class WhatsAppAdminOverviewEnvelopeDto {
  @ApiProperty({ type: () => WhatsAppAdminOverviewDto })
  data!: WhatsAppAdminOverviewDto;
}
