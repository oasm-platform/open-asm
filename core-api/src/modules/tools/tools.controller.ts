import { WorkspaceId } from '@/common/decorators/app.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { ConnectorRegistryService } from '../connectors/connector-registry.service';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import { ConnectorDto } from './dto/connector.dto';
import { connectorCategories } from './tool-categories';
import { GetConnectorBySlugDto } from './dto/get-connector-by-slug.dto';
import { GetInstalledToolsDto } from './dto/get-installed-tools.dto';
import { GetToolByIdDto } from './dto/get-tool-by-id.dto';
import {
  InstallToolDto,
  UninstallToolResponseDto,
} from './dto/install-tool.dto';
import { ToolsQueryDto } from './dto/tools-query.dto';
import { AddToolToWorkspaceDto } from './dto/tools.dto';
import { Tool } from './entities/tools.entity';
import { WorkspaceTool } from './entities/workspace-tools.entity';
import { ToolsService } from './tools.service';

@ApiTags('Tools')
@Controller('tools')
export class ToolsController {
  constructor(
    private readonly toolsService: ToolsService,
    private readonly connectorRegistryService: ConnectorRegistryService,
  ) {}

  // @Doc({
  //   summary: 'Run a tool',
  //   description: 'Executes a security assessment tool with specified parameters in the designated workspace.',
  //   response: {
  //     serialization: DefaultMessageResponseDto,
  //   },
  //   request: {
  //     getWorkspaceId: true,
  //   },
  // })
  // @Post(':id/run')
  // runTool(
  //   @Param() { id }: IdQueryParamDto,
  //   @Body() dto: RunToolDto,
  //   @WorkspaceId() workspaceId: string,
  // ) {
  //   return this.toolsService.runTool(id, dto, workspaceId);
  // }

  @Doc({
    summary: 'Add tool to workspace',
    description:
      'Associates an existing security tool with a specific workspace for targeted assessments.',
    response: {
      serialization: WorkspaceTool,
    },
  })
  @WorkspaceAccess('workspace.write')
  @Post('add-to-workspace')
  async addToolToWorkspace(
    @Body() dto: AddToolToWorkspaceDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.toolsService.addToolToWorkspace(dto, workspaceId);
  }

  @Doc({
    summary: 'Install tool',
    description:
      'Installs a security tool to a specific workspace with duplicate checking to prevent conflicts.',
    response: {
      serialization: WorkspaceTool,
    },
  })
  @PublishEvent(EVENT_CATALOG.tool.installed, {
    resourceId: (result) => (result as WorkspaceTool | undefined)?.tool?.id,
    changes: (_body, result) => ({
      tool: { after: (result as WorkspaceTool | undefined)?.tool?.name ?? '' },
    }),
  })
  @WorkspaceAccess('workspace.write')
  @Post('install')
  async installTool(@Body() dto: InstallToolDto, @WorkspaceId() workspaceId: string) {
    return this.toolsService.installTool(dto, workspaceId);
  }

  @Doc({
    summary: 'Uninstall tool',
    description:
      'Removes a security tool from a specific workspace by deleting its association record.',
    response: {
      serialization: UninstallToolResponseDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.tool.uninstalled, {
    resourceId: (result) => (result as UninstallToolResponseDto | undefined)?.toolId,
    changes: (_body, result) => ({
      tool: {
        before: (result as UninstallToolResponseDto | undefined)?.toolName ?? '',
      },
    }),
  })
  @WorkspaceAccess('workspace.write')
  @Post('uninstall')
  async uninstallTool(@Body() dto: InstallToolDto, @WorkspaceId() workspaceId: string) {
    return this.toolsService.uninstallTool(dto, workspaceId);
  }

  @Doc({
    summary: 'Get built-in tools',
    response: {
      serialization: GetManyResponseDto(Tool),
    },
  })
  @ApiOperation({
    deprecated: true,
  })
  @Get('built-in-tools')
  async getBuiltInTools() {
    return this.toolsService.getBuiltInTools();
  }

  @Doc({
    summary: 'Get tools',
    description:
      'Fetches a paginated list of available security assessment tools in the system.',
    response: {
      serialization: GetManyResponseDto(Tool),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get()
  async getManyTools(
    @Query() query: ToolsQueryDto,
    @WorkspaceId() workspaceId?: string,
  ) {
    if (!workspaceId) {
      throw new BadRequestException('Workspace ID is required');
    }
    return this.toolsService.getManyTools(query, workspaceId);
  }

  @Doc({
    summary: 'Get installed tools for a workspace',
    description:
      'Fetches all security tools installed in a specific workspace, including built-in tools.',
    response: {
      serialization: GetManyResponseDto(Tool),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('installed')
  async getInstalledTools(
    @Query() dto: GetInstalledToolsDto,
    @WorkspaceId() workspaceId?: string,
  ) {
    return this.toolsService.getInstalledTools(dto, workspaceId);
  }

  @Doc({
    summary: 'Get connector metadata by slug',
    description:
      'Fetches connector metadata (name, version, image, author, pricingTier, descriptions, capabilities, categories with their target types and inputs schema, links) from the connector manifest.',
    response: {
      serialization: ConnectorDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('connectors/:slug')
  getConnectorBySlug(@Param() { slug }: GetConnectorBySlugDto) {
    const connector = this.connectorRegistryService.getConnector(slug);
    if (!connector) {
      throw new NotFoundException(`Connector with slug "${slug}" not found.`);
    }
    return {
      name: connector.name,
      slug: connector.slug,
      version: connector.version,
      image: connector.image,
      author: connector.author,
      pricingTier: connector.pricingTier,
      shortDescription: connector.shortDescription,
      description: connector.description,
      homepage: connector.homepage,
      repositoryUrl: connector.repositoryUrl,
      supportUrl: connector.supportUrl,
      capabilities: (connector.capabilities ?? []).map((c) => c.name),
      categories: connectorCategories(connector.capabilities),
    };
  }

  @Doc({
    summary: 'Get tool by ID',
    description:
      'Fetches detailed information about a specific security tool using its unique identifier.',
    response: {
      serialization: Tool,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get(':id')
  getToolById(
    @Param() { id }: GetToolByIdDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.toolsService.getToolById(id, workspaceId);
  }

  @Doc({
    summary: 'Get tool config schema',
    description:
      "Returns the JSON Schema of a tool's configuration (the connector configSchema).",
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get(':id/schema')
  getToolSchema(
    @Param() { id }: GetToolByIdDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.toolsService.getToolSchema(id, workspaceId);
  }
}
