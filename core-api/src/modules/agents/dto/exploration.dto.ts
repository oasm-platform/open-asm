import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown => (typeof value === 'string' ? value.trim() : value);

export class GetExplorationCoverageQueryDto {
  @ApiPropertyOptional({ minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 100, description: 'Assets (rows) per page' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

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
  @ArrayUnique()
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
  @Matches(/\S/, { message: 'answer must not be blank' })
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

export class ExplorationCandidateCountsDto {
  @ApiProperty({ description: 'Waiting for a verdict' }) open: number;
  @ApiProperty() confirmed: number;
  @ApiProperty() ruledOut: number;
}

export class ExplorationCountsDto {
  @ApiProperty({ description: 'Facts the runs reported, without the per-run results' }) facts: number;
  @ApiProperty({ type: ExplorationCandidateCountsDto }) candidates: ExplorationCandidateCountsDto;
  @ApiProperty() findings: number;
  @ApiProperty() hints: number;
}

export class ExplorationTaskDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['running', 'proven', 'exhausted', 'stopped', 'failed'] }) status: string;
  @ApiProperty({ type: String, nullable: true }) endReason: string | null;
  @ApiProperty() goal: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Assets frozen into the scope, null for the whole workspace' })
  scopeSize: number | null;
  @ApiProperty() graphVersion: number;
  @ApiProperty({ type: ExplorationCountsDto }) counts: ExplorationCountsDto;
  @ApiProperty({ type: ExplorationCoverageDto }) coverage: ExplorationCoverageDto;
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
  @ApiProperty({ type: ExplorationTaskDto, nullable: true, description: 'The latest exploration of the conversation, if any' })
  task: ExplorationTaskDto | null;
  @ApiProperty({ type: [OperatorQuestionDto], description: 'Questions waiting for an answer from you' })
  pendingQuestions: OperatorQuestionDto[];
}

export class ExplorationGraphNodeDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: ['goal', 'fact', 'candidate', 'finding', 'hint'] }) kind: string;
  @ApiProperty() title: string;
  @ApiProperty() summary: string;
  @ApiProperty({ enum: ['open', 'confirmed', 'ruled_out'], nullable: true, description: 'Only a candidate has a status' })
  status: string | null;
  @ApiProperty({ enum: ['worker', 'operator', 'system'] }) actor: string;
  @ApiProperty({ type: String, nullable: true, description: 'The subagent run that wrote the node, none for the goal and operator hints' })
  subagentId: string | null;
  @ApiProperty({ type: String, nullable: true }) vulnerabilityId: string | null;
  @ApiProperty({ type: String, format: 'date-time', required: false }) createdAt?: Date;
}

export class ExplorationGraphEdgeDto {
  @ApiProperty() fromId: string;
  @ApiProperty() toId: string;
  @ApiProperty({ enum: ['yields', 'derived_from', 'proves', 'verifies'] }) kind: string;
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

export class ExplorationCoverageCellDto {
  @ApiProperty({ description: 'Specialist (subagent) name' }) specialist: string;
  @ApiProperty({ enum: ['not_run', 'running', 'done', 'partial', 'blocked'] }) status: string;
  @ApiProperty() facts: number;
  @ApiProperty() candidates: number;
  @ApiProperty() findings: number;
}

export class ExplorationCoverageRowDto {
  @ApiProperty() assetId: string;
  @ApiProperty() assetName: string;
  @ApiProperty({ type: [ExplorationCoverageCellDto], description: 'One cell per specialist, in the order of `specialists`' })
  cells: ExplorationCoverageCellDto[];
}

export class ExplorationCoverageMatrixDto {
  @ApiProperty({ type: [String], description: 'The specialists that ran in this exploration: the columns' })
  specialists: string[];
  @ApiProperty({ type: [ExplorationCoverageRowDto], description: 'One row per asset of this page' })
  rows: ExplorationCoverageRowDto[];
  @ApiProperty() page: number;
  @ApiProperty({ description: 'Assets in the matrix over all pages' }) total: number;
}

export class StartedExplorationDto {
  @ApiProperty() taskId: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Assets frozen into the scope, null for the whole workspace' })
  scopeSize: number | null;
}
