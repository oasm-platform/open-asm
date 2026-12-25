import { UserContext } from '@/common/decorators/app.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { UserContextPayload } from '@/common/interfaces/app.interface';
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
import { CreateInternalNetworkDto } from './dto/create-internal-network.dto';
import { CreateTargetsFromInterfacesDto } from './dto/create-targets-from-interfaces.dto';
import {
  GetInternalNetworkResponseDto,
  GetManyInternalNetworksQueryDto,
  GetManyInternalNetworksResponseDto,
} from './dto/get-many-internal-networks.dto';
import {
  GetManyNetworkInterfacesQueryDto,
  GetManyNetworkInterfacesResponseDto,
} from './dto/get-many-network-interfaces.dto';
import { UpdateInternalNetworkDto } from './dto/update-internal-network.dto';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import { InternalNetworksService } from './internal-networks.service';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';

@Controller('internal-networks')
export class InternalNetworksController {
  constructor(
    private readonly internalNetworksService: InternalNetworksService,
  ) {}

  @Doc({
    summary: 'Get many internal networks',
    description:
      'Retrieves a paginated list of internal networks for the specified workspace.',
    response: {
      serialization: GetManyInternalNetworksResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('network.read')
  @Get()
  getManyInternalNetworks(
    @Query() query: GetManyInternalNetworksQueryDto,
    @WorkspaceId() workspaceId: string,
  ): Promise<GetManyInternalNetworksResponseDto> {
    return this.internalNetworksService.getManyInternalNetworks(
      query,
      workspaceId,
    );
  }

  @Doc({
    summary: 'Create an internal network',
    description:
      'Creates a new internal network for the specified workspace. Only the workspace owner can perform this action.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.network.created, {
    // Best-effort changes from the body; the DTO carries only `name`.
    changes: (body) => ({
      name: { after: (body as { name?: string })?.name ?? '' },
    }),
  })
  @Post()
  @WorkspaceAccess('network.write')
  createInternalNetwork(
    @Body() dto: CreateInternalNetworkDto,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    return this.internalNetworksService.createInternalNetwork(
      dto,
      workspaceId,
      user,
    );
  }

  @Doc({
    summary: 'Create targets from network interfaces',
    description:
      'Creates new targets from the CIDRs of the specified network interfaces.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @Post('targets')
  @WorkspaceAccess('target.write')
  createTargetsFromInterfaces(
    @Body() dto: CreateTargetsFromInterfacesDto,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    return this.internalNetworksService.createTargetsFromInterfaces(dto, user);
  }

  @Doc({
    summary: 'Get many network interfaces for an internal network',
    description:
      'Retrieves a paginated list of network interfaces for the specified internal network.',
    response: {
      serialization: GetManyNetworkInterfacesResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('network.read')
  @Get(':id/network-interfaces')
  getManyNetworkInterfaces(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: GetManyNetworkInterfacesQueryDto,
    @WorkspaceId() workspaceId: string,
  ): Promise<GetManyNetworkInterfacesResponseDto> {
    return this.internalNetworksService.getManyNetworkInterfaces(id, query, workspaceId);
  }

  @Doc({
    summary: 'Get an internal network by ID',
    description: 'Retrieves a single internal network by its ID.',
    response: {
      serialization: GetInternalNetworkResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('network.read')
  @Get(':id')
  getInternalNetworkById(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ): Promise<GetInternalNetworkResponseDto> {
    return this.internalNetworksService.getInternalNetworkById(id, workspaceId);
  }

  @Doc({
    summary: 'Update an internal network by ID',
    description:
      'Updates the name of an existing internal network. Only the workspace owner can perform this action.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @Patch(':id')
  @WorkspaceAccess('network.write')
  updateInternalNetworkById(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateInternalNetworkDto,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    return this.internalNetworksService.updateInternalNetworkById(
      id,
      dto,
      user,
    );
  }

  @Doc({
    summary: 'Delete an internal network',
    description:
      'Deletes an existing internal network. Only the workspace owner can perform this action.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.network.deleted)
  @RequirePasswordConfirmation()
  @Delete(':id')
  @WorkspaceAccess('network.write')
  deleteInternalNetwork(
    @Param('id', ParseUUIDPipe) id: string,
    @UserContext() user: UserContextPayload,
  ): Promise<DefaultMessageResponseDto> {
    return this.internalNetworksService.deleteInternalNetwork(id, user);
  }
}
