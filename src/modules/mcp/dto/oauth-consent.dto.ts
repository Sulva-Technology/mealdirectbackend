import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';

export class OAuthConsentDecisionDto {
  @ApiProperty({
    description: 'Whether the customer allows the AI app to use their MealDirect account.',
    enum: ['approve', 'deny'],
    type: String
  })
  @IsIn(['approve', 'deny'])
  action!: 'approve' | 'deny';
}
