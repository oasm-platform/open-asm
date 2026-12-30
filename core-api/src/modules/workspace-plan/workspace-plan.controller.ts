import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import {
  Controller,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { WorkspacePlanDto } from './dto/workspace-plan.dto';
import { WORKSPACE_PLAN_PORT } from './workspace-plan.port';
import type { WorkspacePlanPort } from './workspace-plan.port';

@ApiTags('Workspace Plan')
@Controller('workspace-plan')
export class WorkspacePlanController {
  constructor(
    @Inject(WORKSPACE_PLAN_PORT)
    private readonly workspacePlan: WorkspacePlanPort,
  ) {}

  @Doc({
    summary: 'Refresh the workspace plan',
    description:
      'Fetches the plan of the workspace again, for example right after a payment. 404 on an instance without plans.',
    response: {
      serialization: WorkspacePlanDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @WorkspaceAccess('workspace.read')
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  refresh(@WorkspaceId() workspaceId: string): Promise<WorkspacePlanDto> {
    if (!this.workspacePlan.isEnabled()) throw new NotFoundException();
    return this.workspacePlan.refresh(workspaceId);
  }
}
