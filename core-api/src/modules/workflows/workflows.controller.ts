import { Doc } from '@/common/doc/doc.decorator';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import {
  UserContext,
  WorkspaceId,
} from '../../common/decorators/app.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '../../common/decorators/workspace-access.decorator';
import { UserContextPayload } from '../../common/interfaces/app.interface';
import { CreateWorkflowDto } from './dto/create-workflow.dto';
import {
  GetManyWorkflowsQueryDto,
  GetManyWorkflowsResponseDto,
} from './dto/get-many-workflows.dto';
import { UpdateWorkflowDto } from './dto/update-workflow.dto';
import { Workflow } from './entities/workflow.entity';
import { WorkflowsService } from './workflows.service';
import { WorkflowTemplateService } from './workflow-template.service';

@ApiTags('Workflows')
@Controller('workflows')
export class WorkflowsController {
  constructor(
    private readonly workflowsService: WorkflowsService,
    private readonly workflowTemplateService: WorkflowTemplateService,
  ) {}

  @Doc({
    summary: 'Get all workflow templates',
    description:
      'Retrieves a list of all available workflow templates in YAML format.',
    response: {
      serialization: GetManyResponseDto(String),
      description: 'List of workflow template filenames',
    },
  })
  @Get('templates')
  listTemplates() {
    return this.workflowTemplateService.listTemplates();
  }

  @Doc({
    summary: 'Get many workflows',
    description:
      'Retrieves a paginated list of workflows within the specified workspace. Supports filtering by name.',
    response: {
      serialization: GetManyResponseDto(GetManyWorkflowsResponseDto),
      description: 'Paginated list of workflows',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workflow.read')
  @Get()
  async getManyWorkflows(
    @Query() query: GetManyWorkflowsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.workflowsService.getManyWorkflows(query, workspaceId);
  }

  @Doc({
    summary: 'Create workflow',
    description: 'Creates a new workflow with the provided data.',
    response: {
      serialization: Workflow,
      description: 'Created workflow object',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.workflow.created, {
    resourceId: (result) => (result as Workflow | undefined)?.id,
    changes: (body) => ({
      name: { after: (body as CreateWorkflowDto | undefined)?.name ?? '' },
    }),
  })
  @WorkspaceAccess('workflow.write')
  @Post()
  async createWorkflow(
    @Body() createWorkflowDto: CreateWorkflowDto,
    @UserContext() userContextPayload: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.workflowsService.createWorkflow(
      createWorkflowDto,
      { id: userContextPayload.userId },
      { id: workspaceId },
    );
  }

  @Doc({
    summary: 'Get workflow by ID',
    description:
      'Retrieves a specific workflow by its ID within the specified workspace.',
    response: {
      serialization: Workflow,
      description: 'Workflow object',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workflow.read')
  @Get(':id')
  async getWorkspaceWorkflow(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.workflowsService.getWorkspaceWorkflow(id, { id: workspaceId });
  }

  @Doc({
    summary: 'Update workflow',
    description: 'Updates an existing workflow with the provided data.',
    response: {
      serialization: Workflow,
      description: 'Updated workflow object',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.workflow.updated, {
    resourceId: (result) => (result as Workflow | undefined)?.id,
    changes: (body) => {
      const dto = body as UpdateWorkflowDto | undefined;
      const changes: Record<string, { after?: unknown }> = {};
      if (dto?.name !== undefined) changes.name = { after: dto.name };
      return changes;
    },
  })
  @WorkspaceAccess('workflow.write')
  @Patch(':id')
  async updateWorkflow(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateWorkflowDto: UpdateWorkflowDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.workflowsService.updateWorkflow(id, updateWorkflowDto, {
      id: workspaceId,
    });
  }

  @Doc({
    summary: 'Delete workflow',
    description: 'Deletes a workflow by its ID.',
    response: {
      description: 'Workflow deleted successfully',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.workflow.deleted)
  @WorkspaceAccess('workflow.write')
  @Delete(':id')
  async deleteWorkflow(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    await this.workflowsService.deleteWorkflow(id, { id: workspaceId });
    return { message: 'Workflow deleted successfully' };
  }
}
