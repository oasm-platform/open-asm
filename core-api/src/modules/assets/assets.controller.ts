import { UserId, WorkspaceId } from '@/common/decorators/app.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { csvCell } from '@/common/utils/csv.util';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { NodeResponse } from '@nestjs/platform-node';
import { AssetGraphService } from './asset-graph.service';
import { AssetHistoryService } from './asset-history.service';
import { AssetQueryService } from './asset-query.service';
import { AssetTaggingService } from './asset-tagging.service';
import { AssetsService } from './assets.service';
import {
  AssetHistoryEventDto,
  GetAssetHistoryQueryDto,
} from './dto/asset-history.dto';
import { GetAssetsQueryDto, GetAssetsResponseDto } from './dto/assets.dto';
import { GetIpAssetsDTO } from './dto/get-ip-assets.dto';
import { GetPortAssetsDTO } from './dto/get-port-assets.dto';
import { GetUrlAssetsDTO } from './dto/get-url-assets.dto';
import { GetStatusCodeAssetsDTO } from './dto/get-status-code-assets.dto';
import { GetTechnologyAssetsDTO } from './dto/get-technology-assets.dto';
import { ToggleAssetDto } from './dto/toggle-asset.dto';
import {
  GetAssetGraphQueryDto,
  AssetGraphResponseDto,
} from './dto/graph.dto';
import { GetTlsResponseDto, GetTlsQueryDto } from './dto/tls.dto';
import { UpdateAssetDto } from './dto/update-asset.dto';
import {
  GenerateServiceTagsDto,
  GenerateServiceTagsResponseDto,
} from './dto/generate-service-tags.dto';
import { GetHostAssetsDTO } from './dto/get-host-assets.dto';
import { GetTagAssetsDTO } from './dto/get-tag-assets.dto';
import { DiscoverUrlsDto } from './dto/discover-urls.dto';
import { UrlDiscoveryService } from './url-discovery.service';

@ApiTags('Assets')
@Controller('assets')
export class AssetsController {
  constructor(
    private readonly assetsService: AssetsService,
    private readonly urlDiscoveryService: UrlDiscoveryService,
    private readonly assetGraph: AssetGraphService,
    private readonly assetQuery: AssetQueryService,
    private readonly assetTagging: AssetTaggingService,
    private readonly assetHistory: AssetHistoryService,
  ) {}

  @Doc({
    summary: 'Get assets in target',
    description: 'Retrieves a list of assets associated with the given target.',
    response: {
      serialization: GetManyResponseDto(GetAssetsResponseDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get()
  getAssetsInWorkspace(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getManyAsssetServices(query, workspaceId);
  }

  @Doc({
    summary: 'Get IP asset',
    description: 'Retrieves a list of ip with number of assets.',
    response: {
      serialization: GetManyResponseDto(GetIpAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/ip')
  getIpAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getIpAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get host asset',
    description:
      'Retrieves every discovered host with its number of services, hosts without services included (0). GIT_ORG repository assets are not hosts.',
    response: {
      serialization: GetManyResponseDto(GetHostAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/host')
  getHostAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getHostAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get ports and number of assets',
    description: 'Retrieves a list of port with number of assets.',
    response: {
      serialization: GetManyResponseDto(GetPortAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/port')
  getPortAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getPortAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get urls along with number of assets',
    description:
      'Retrieves a list of discovered urls with number of asset services.',
    response: {
      serialization: GetManyResponseDto(GetUrlAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/url')
  getUrlAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getUrlAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Discover urls',
    description:
      'Runs the url_discovery workflow (gau) on one or more domain targets. URLs are collected from the live HTTP services of each target.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.write')
  @Post('/url/discover')
  discoverUrls(
    @Body() dto: DiscoverUrlsDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.urlDiscoveryService.discover(dto.targetIds, workspaceId);
  }

  @Doc({
    summary: 'Get technologies along with number of assets',
    description: 'Retrieves a list of technologies with number of assets.',
    response: {
      serialization: GetManyResponseDto(GetTechnologyAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/tech')
  getTechnologyAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getTechnologyAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get technologies along with number of assets',
    description: 'Retrieves a list of technologies with number of assets.',
    response: {
      serialization: GetManyResponseDto(GetStatusCodeAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/status-code')
  getStatusCodeAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getStatusCodeAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get TLS certificates',
    description:
      'Retrieves a paginated list of TLS certificates with filtering and sorting support.',
    response: {
      serialization: GetManyResponseDto(GetTlsResponseDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/tls')
  getTlsAssets(
    @Query() query: GetTlsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetsService.getManyTls(query, workspaceId);
  }

  @Doc({
    summary: 'Get tags along with number of assets',
    description:
      'Retrieves distinct service tags in the workspace with number of assets.',
    response: {
      serialization: GetManyResponseDto(GetTagAssetsDTO),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/tags')
  getTagAssets(
    @Query() query: GetAssetsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetQuery.getTagAssets(query, workspaceId);
  }

  @Doc({
    summary: 'Get asset topology graph',
    description:
      'Returns nodes and edges for the attack surface topology graph, workspace-scoped and optionally filtered by targetId.',
    response: {
      serialization: AssetGraphResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('/graph')
  getAssetGraph(
    @Query() query: GetAssetGraphQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetGraph.getAssetGraph(query, workspaceId);
  }

  @Doc({
    summary: 'Generate AI tags for a service',
    description:
      'Analyzes the service data (HTTP responses, tech stack, TLS, etc.) using AI and generates descriptive tags. Replaces existing tags with AI-generated ones.',
    response: {
      serialization: GenerateServiceTagsResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.write')
  @Post('service/tag/generate')
  async generateServiceTags(
    @Body() dto: GenerateServiceTagsDto,
    @WorkspaceId() workspaceId: string,
    @UserId() userId: string,
  ) {
    const tags = await this.assetTagging.generateServiceTags(
      dto.assetServiceId,
      workspaceId,
      userId,
    );
    return { tags };
  }

  @Doc({
    summary: 'Get service nodes of an asset',
    description:
      'Returns the service nodes (and the asset→service runs_on edges) for a ' +
      'single asset, used by the graph view to lazily expand a domain node.',
    response: {
      serialization: AssetGraphResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get(':assetId/services')
  getAssetServiceGraph(
    @Param('assetId') assetId: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetGraph.getAssetServiceGraph(assetId, workspaceId);
  }

  @Doc({
    summary: 'History of a host',
    description:
      'What changed on the host, newest first, a page at a time: ports, websites, certificates and IP addresses as its scans saw them, vulnerabilities found and no longer found, and linked issues. Takes a host id, not a service id.',
    response: { serialization: GetManyResponseDto(AssetHistoryEventDto) },
    request: { getWorkspaceId: true },
  })
  @WorkspaceAccess('asset.read', 'vulnerability.read', 'workspace.read')
  @Get(':assetId/history')
  getAssetHistory(
    @Param('assetId', ParseUUIDPipe) assetId: string,
    @Query() query: GetAssetHistoryQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetHistory.history(assetId, workspaceId, query);
  }

  @Doc({
    summary: 'Get asset by ID',
    description: 'Retrieves a single asset by its ID.',
    response: {
      serialization: GetAssetsResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get(':id')
  getAssetById(@Param('id') id: string, @WorkspaceId() workspaceId: string) {
    return this.assetQuery.getAssetById(id, workspaceId);
  }

  @Doc({
    summary: 'Update asset by ID',
    description: 'Updates an asset by its ID. Only tags can be updated.',
    response: {
      serialization: GetAssetsResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.write')
  @Patch(':id')
  updateAssetById(
    @Param('id') id: string,
    @Body() updateAssetDto: UpdateAssetDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetsService.updateAssetById(id, updateAssetDto, workspaceId);
  }

  @Doc({
    summary: 'Toggle asset enabled/disabled',
    description: 'Toggle the enabled/disabled status of an asset.',
    response: {
      serialization: GetAssetsResponseDto,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.write')
  @Post('/toggle')
  toggleAsset(
    @Body() toggleAssetDto: ToggleAssetDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.assetsService.toggleAsset(
      toggleAssetDto.assetId,
      toggleAssetDto.isEnabled,
      workspaceId,
    );
  }

  @Doc({
    summary: 'Export services to CSV',
    description:
      'Exports all services in a workspace to a CSV file containing value, ports, technologies, and TLS information for reporting and analysis purposes.',
    response: {
      description: 'CSV file containing services data',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('asset.read')
  @Get('services/export')
  async exportServicesToCSV(
    @WorkspaceId() workspaceId: string,
    @Res() res: NodeResponse,
  ) {
    // Helper function to format date as DD-MM-YYYY
    const formatDate = (date: Date | null | undefined): string => {
      if (!date) return '';
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0'); // Month is 0-indexed
      const year = date.getFullYear();
      return `${day}-${month}-${year}`;
    };

    // Get services data for CSV export
    const services = await this.assetsService.exportServicesForCSV(workspaceId);

    // Create CSV content
    const csvRows: string[] = [];
    // Add header row
    csvRows.push(
      'value,ports,techs,tls_host,tls_sni,tls_subject_dn,tls_not_after,tls_not_before,tls_connection',
    );

    // Add data rows
    for (const service of services) {
      const portsFormatted = service.ports ? service.ports.join(',') : '';
      const techsFormatted = service.techs ? service.techs.join(',') : '';
      const tlsHost = service.tls?.host || '';
      const tlsSni = service.tls?.sni || '';
      const tlsSubjectDn = service.tls?.subject_dn || '';
      const tlsNotAfter = service.tls?.not_after
        ? formatDate(new Date(service.tls.not_after))
        : '';
      const tlsNotBefore = service.tls?.not_before
        ? formatDate(new Date(service.tls.not_before))
        : '';
      const tlsConnection = service.tls?.tls_connection || '';

      const row = [
        service.value,
        portsFormatted,
        techsFormatted,
        tlsHost,
        tlsSni,
        tlsSubjectDn,
        tlsNotAfter,
        tlsNotBefore,
        tlsConnection,
      ]
        .map(csvCell)
        .join(',');
      csvRows.push(row);
    }

    // Set response headers for CSV download
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="services_${workspaceId}.csv"`,
    );
    res.setHeader('Content-Length', Buffer.byteLength(csvRows.join('\n')));

    // Send CSV content
    res.send(csvRows.join('\n'));
  }
}
