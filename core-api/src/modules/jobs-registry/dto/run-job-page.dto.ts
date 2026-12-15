import { JobStatus, ToolCategory } from '@/common/enums/enum';
import { ApiProperty } from '@nestjs/swagger';

/** Tool of a run-job row: only what the list renders. */
export class RunJobToolDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ required: false })
  logoUrl?: string;
}

/**
 * One row of GET jobs-registry/histories/:id/jobs. Slim on purpose: no
 * command, config, worker, retry count, priority or error-log bodies (see
 * JobListItemDto for the full job).
 */
export class RunJobRowDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ enum: JobStatus, enumName: 'JobStatus' })
  status: JobStatus;

  @ApiProperty({ enum: ToolCategory, enumName: 'ToolCategory' })
  category: ToolCategory;

  @ApiProperty()
  createdAt: Date;

  @ApiProperty()
  updatedAt: Date;

  @ApiProperty({ required: false })
  pickJobAt?: Date;

  @ApiProperty({ required: false })
  completedAt?: Date;

  @ApiProperty({ required: false })
  assetServiceId?: string;

  @ApiProperty({ required: false, type: () => RunJobToolDto })
  tool?: RunJobToolDto;

  @ApiProperty({ required: false, description: 'Value of the job asset' })
  assetValue?: string;

  @ApiProperty({ required: false, description: 'Value of the job asset service' })
  serviceValue?: string;

  @ApiProperty({ description: 'How many error logs the job has' })
  errorCount: number;
}

export class RunJobPageDto {
  @ApiProperty({ type: () => [RunJobRowDto] })
  data: RunJobRowDto[];

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Cursor of the next page, null on the last page',
  })
  nextCursor: string | null;
}
