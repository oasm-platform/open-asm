import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

export class StartExplorationDto {
  @ApiPropertyOptional({
    description: "What the exploration must establish. Defaults to the conversation's goal.",
    minLength: 5,
    maxLength: 500,
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  goal?: string;

  @ApiPropertyOptional({
    description: 'Freeze the scope to these assets. Without it the whole workspace is in scope.',
    type: [String],
    maxItems: 500,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  assetIds?: string[];
}

export class AddExplorationHintDto {
  @ApiProperty({ description: 'Steering for the planner: something to look at, or to leave alone.', maxLength: 2000 })
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  text: string;
}

export class AnswerOperatorQuestionDto {
  @ApiProperty({ description: 'The answer. A code or credential goes to the waiting run and is never stored.', maxLength: 2000 })
  // Not trimmed here: the service trims it unless it is a secret
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  answer: string;
}

export class GetExplorationGraphQueryDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ExplorationCoverageDto {
  @ApiProperty() anchoredAssets: number;
  @ApiProperty() totalAssets: number;
  @ApiProperty({ description: '0 to 1' }) ratio: number;
}

export class IntentCountsDto {
  @ApiProperty() open: number;
  @ApiProperty() claimed: number;
  @ApiProperty() done: number;
  @ApiProperty() failed: number;
  @ApiProperty() cancelled: number;
}

export class ExplorationCountsDto {
  @ApiProperty({ type: IntentCountsDto }) intents: IntentCountsDto;
  @ApiProperty() facts: number;
  @ApiProperty() findings: number;
  @ApiProperty() hints: number;
}

export class ExplorationBudgetDto {
  @ApiProperty() taskTokens: number;
  @ApiProperty() taskTurns: number;
  @ApiProperty() intentTokens: number;
  @ApiProperty() intentTurns: number;
  @ApiProperty() summaryReserveTokens: number;
  @ApiProperty() summaryReserveTurns: number;
  @ApiProperty() maxPlannerRounds: number;
}

export class ExplorationUsageDto {
  @ApiPropertyOptional() tokens?: number;
  @ApiPropertyOptional() turns?: number;
  @ApiPropertyOptional() plannerRounds?: number;
  @ApiPropertyOptional() plannerFailures?: number;
}

export class ExplorationIntentDto {
  @ApiProperty() id: string;
  @ApiProperty() title: string;
  @ApiProperty() summary: string;
  @ApiProperty({ enum: ['open', 'claimed', 'done', 'failed', 'cancelled'] }) status: string;
  @ApiProperty({ type: String, nullable: true }) claimedBy: string | null;
  @ApiProperty({ type: String, nullable: true }) subagentId: string | null;
  @ApiProperty() attempts: number;
  @ApiProperty({ type: String, format: 'date-time', required: false }) createdAt?: Date;
}

export class ExplorationTaskDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['running', 'proven', 'exhausted', 'budget_exhausted', 'stopped', 'failed'] }) status: string;
  @ApiProperty({ type: String, nullable: true }) endReason: string | null;
  @ApiProperty() goal: string;
  @ApiProperty() graphVersion: number;
  @ApiProperty() lastPlannedVersion: number;
  @ApiProperty() maxWorkers: number;
  @ApiProperty({ type: ExplorationBudgetDto }) budget: ExplorationBudgetDto;
  @ApiProperty({ type: ExplorationUsageDto }) usage: ExplorationUsageDto;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true } })
  plannerTodos: Array<Record<string, unknown>>;
  @ApiProperty({ type: ExplorationCountsDto }) counts: ExplorationCountsDto;
  @ApiProperty({ type: ExplorationCoverageDto }) coverage: ExplorationCoverageDto;
  @ApiProperty({ type: [String], description: 'Directions asked three times without a finding since' })
  stagnation: string[];
  @ApiProperty({ type: [ExplorationIntentDto] }) intents: ExplorationIntentDto[];
}

export class OperatorQuestionDto {
  @ApiProperty() id: string;
  @ApiProperty() conversationId: string;
  @ApiProperty({ enum: ['otp', 'captcha', 'decision', 'credential'] }) kind: string;
  @ApiProperty() question: string;
  @ApiProperty({ type: [String], required: false }) options?: string[];
  @ApiProperty({ description: 'The answer is a secret: ask for it in a password field' }) sensitive: boolean;
  @ApiProperty({ type: String, required: false }) taskId?: string;
  @ApiProperty({ type: String, required: false }) agentName?: string;
  @ApiProperty() createdAt: string;
  @ApiProperty() expiresAt: string;
}

export class ExplorationSnapshotDto {
  @ApiProperty({ description: 'Whether the workspace switched the exploration engine on' }) enabled: boolean;
  @ApiProperty({ type: ExplorationTaskDto, nullable: true, description: 'The latest exploration of the conversation, if any' })
  task: ExplorationTaskDto | null;
  @ApiProperty({ type: [OperatorQuestionDto], description: 'Questions waiting for an answer from you' })
  pendingQuestions: OperatorQuestionDto[];
}

export class ExplorationGraphNodeDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['goal', 'intent', 'fact', 'finding', 'hint'] }) kind: string;
  @ApiProperty() title: string;
  @ApiProperty() summary: string;
  @ApiProperty({ type: String, nullable: true }) status: string | null;
  @ApiProperty({ enum: ['planner', 'worker', 'operator', 'system'] }) actor: string;
  @ApiProperty({ type: String, nullable: true }) vulnerabilityId: string | null;
  @ApiProperty({ type: String, format: 'date-time', required: false }) createdAt?: Date;
}

export class ExplorationGraphEdgeDto {
  @ApiProperty() fromId: string;
  @ApiProperty() toId: string;
  @ApiProperty({ enum: ['spawns', 'yields', 'derived_from', 'proves'] }) kind: string;
}

export class ExplorationGraphPageDto {
  @ApiProperty({ type: [ExplorationGraphNodeDto] }) nodes: ExplorationGraphNodeDto[];
  @ApiProperty({ type: [ExplorationGraphEdgeDto], description: 'Edges touching the nodes of this page' })
  edges: ExplorationGraphEdgeDto[];
  @ApiProperty() total: number;
  @ApiProperty() page: number;
  @ApiProperty() limit: number;
  @ApiProperty() hasNextPage: boolean;
}

export class StartedExplorationDto {
  @ApiProperty() taskId: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Assets frozen into the scope, null for the whole workspace' })
  scopeSize: number | null;
}
