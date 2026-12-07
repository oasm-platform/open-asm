import { UserContext } from '@/common/decorators/app.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import type { GetManyBaseResponseDto } from '@/common/dtos/get-many-base.dto';
import { UserContextPayload } from '@/common/interfaces/app.interface';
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
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import {
  CreateWorkspaceProxyDto,
  GetManyWorkspaceProxiesQueryDto,
  UpdateWorkspaceProxyDto,
  WorkspaceProxyResponseDto,
  WorkspaceProxySupportDto,
} from './dto/workspace-proxy.dto';
import { ProxyProtocol } from './entities/workspace-proxy.entity';
import { isAcceptableProxyHost } from './proxy-validation';
import { WorkspaceProxiesService } from './workspace-proxies.service';
import { PROXY_NAME_MAX } from './workspace-proxy.constants';

type Changes = Record<string, { after: unknown }>;

// Allow-list, not a deny-list: redactSecrets does not catch `username` or a
// URL. The interceptor also publishes failures with the raw, unvalidated
// body, so a value is copied only if the DTO would accept it (a rejected
// `host` may be a URL carrying credentials).
const AUDITED_FIELDS: Record<string, (value: unknown) => boolean> = {
  name: (v) => typeof v === 'string' && v.length <= PROXY_NAME_MAX,
  protocol: (v) =>
    (Object.values(ProxyProtocol) as unknown[]).includes(v),
  host: (v) => typeof v === 'string' && isAcceptableProxyHost(v),
  port: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535,
};

function bodyChanges(body: unknown): Changes {
  const changes: Changes = {};
  if (!body || typeof body !== 'object') return changes;
  const dto = body as Record<string, unknown>;
  for (const [field, accepts] of Object.entries(AUDITED_FIELDS)) {
    if (accepts(dto[field])) changes[field] = { after: dto[field] };
  }
  return changes;
}

function toggleChanges(enabled: boolean) {
  return (_body: unknown, result: unknown): Changes => {
    const name = (result as WorkspaceProxyResponseDto | undefined)?.name;
    return {
      ...(name !== undefined ? { name: { after: name } } : {}),
      enabled: { after: enabled },
    };
  };
}

const resultId = (result: unknown) =>
  (result as WorkspaceProxyResponseDto | undefined)?.id;

@Controller('workspace-proxies')
export class WorkspaceProxiesController {
  constructor(private readonly proxiesService: WorkspaceProxiesService) {}

  @Doc({
    summary: 'List upstream proxies',
    description:
      'Lists the upstream proxies of the workspace. Credentials are never returned; `hasCredentials` tells whether they are set.',
    response: { serialization: GetManyResponseDto(WorkspaceProxyResponseDto) },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('proxy.read')
  @Get()
  list(
    @Query() query: GetManyWorkspaceProxiesQueryDto,
    @WorkspaceId() workspaceId: string,
  ): Promise<GetManyBaseResponseDto<WorkspaceProxyResponseDto>> {
    return this.proxiesService.list(workspaceId, query);
  }

  @Doc({
    summary: 'Upstream proxy support',
    description:
      'Enabled proxy count, tools that cannot route through upstream proxies and online workers able to apply them.',
    response: { serialization: WorkspaceProxySupportDto },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('proxy.read')
  @Get('support')
  support(
    @WorkspaceId() workspaceId: string,
  ): Promise<WorkspaceProxySupportDto> {
    return this.proxiesService.support(workspaceId);
  }

  @Doc({
    summary: 'Create an upstream proxy',
    description:
      'Adds a disabled upstream proxy. Username and password are write-only and stored encrypted.',
    response: { serialization: WorkspaceProxyResponseDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.proxy.created, {
    resourceId: resultId,
    changes: bodyChanges,
  })
  @WorkspaceAccess('proxy.write')
  @Post()
  create(
    @Body() dto: CreateWorkspaceProxyDto,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: UserContextPayload,
  ): Promise<WorkspaceProxyResponseDto> {
    return this.proxiesService.create(workspaceId, dto, user.id);
  }

  @Doc({
    summary: 'Update an upstream proxy',
    description:
      'Changes the given fields. Omitted credentials are kept; `clearCredentials` removes them.',
    response: { serialization: WorkspaceProxyResponseDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.proxy.updated, {
    resourceId: resultId,
    changes: bodyChanges,
  })
  @WorkspaceAccess('proxy.write')
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWorkspaceProxyDto,
    @WorkspaceId() workspaceId: string,
  ): Promise<WorkspaceProxyResponseDto> {
    return this.proxiesService.update(workspaceId, id, dto);
  }

  @Doc({
    summary: 'Enable an upstream proxy',
    description:
      'Routes the workspace scans through this proxy. At most 10 proxies can be enabled at once.',
    response: { serialization: WorkspaceProxyResponseDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.proxy.enabled, {
    resourceId: resultId,
    resourceIdFromRoute: true,
    changes: toggleChanges(true),
  })
  @WorkspaceAccess('proxy.write')
  @Post(':id/enable')
  enable(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ): Promise<WorkspaceProxyResponseDto> {
    return this.proxiesService.setEnabled(workspaceId, id, true);
  }

  @Doc({
    summary: 'Disable an upstream proxy',
    description: 'Stops routing the workspace scans through this proxy.',
    response: { serialization: WorkspaceProxyResponseDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.proxy.disabled, {
    resourceId: resultId,
    resourceIdFromRoute: true,
    changes: toggleChanges(false),
  })
  @WorkspaceAccess('proxy.write')
  @Post(':id/disable')
  disable(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ): Promise<WorkspaceProxyResponseDto> {
    return this.proxiesService.setEnabled(workspaceId, id, false);
  }

  @Doc({
    summary: 'Delete an upstream proxy',
    description: 'Deletes the proxy and its stored credentials.',
    response: { serialization: DefaultMessageResponseDto },
    request: { getWorkspaceId: true },
  })
  @PublishEvent(EVENT_CATALOG.proxy.deleted, { resourceIdFromRoute: true })
  @WorkspaceAccess('proxy.write')
  @Delete(':id')
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ): Promise<DefaultMessageResponseDto> {
    await this.proxiesService.remove(workspaceId, id);
    return { message: 'Proxy deleted successfully' };
  }
}
