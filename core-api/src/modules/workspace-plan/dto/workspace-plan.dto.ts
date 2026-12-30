import { ApiProperty } from '@nestjs/swagger';
import type {
  WorkspacePlanStatus,
  WorkspacePlanSubscription,
  WorkspacePlanView,
} from '../workspace-plan.port';

export class WorkspacePlanSubscriptionDto implements WorkspacePlanSubscription {
  @ApiProperty({
    description: 'Where the subscription comes from',
    example: 'provider',
  })
  source: string;

  @ApiProperty({ description: 'State of the subscription', example: 'active' })
  status: string;

  @ApiProperty({ description: 'Whether it ends with the current period' })
  cancelAtPeriodEnd: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  currentPeriodEnd: Date | null;
}

export class WorkspacePlanDto implements WorkspacePlanView {
  @ApiProperty({ type: String, nullable: true, example: 'pro' })
  planCode: string | null;

  @ApiProperty({
    enum: ['pending', 'confirmed'],
    description: '`pending` until the plan is confirmed',
  })
  status: WorkspacePlanStatus;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'boolean' },
    example: { pdfReport: true },
  })
  features: Record<string, boolean>;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'integer' },
    example: { monthlyCredits: 50000 },
  })
  limits: Record<string, number>;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: "Start of the plan's monthly periods",
  })
  periodAnchor: Date;

  @ApiProperty({ type: String, nullable: true })
  nextPlanCode: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the scheduled change applies',
  })
  nextEffectiveAt: Date | null;

  @ApiProperty({ type: () => WorkspacePlanSubscriptionDto, nullable: true })
  subscription: WorkspacePlanSubscriptionDto | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Last time the plan was fetched',
  })
  syncedAt: Date | null;
}
