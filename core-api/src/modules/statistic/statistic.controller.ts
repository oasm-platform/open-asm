import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { Controller, Get } from '@nestjs/common';
import { ApiTags, getSchemaPath } from '@nestjs/swagger';
import { IssuesTimelineResponseDto } from './dto/issues-timeline.dto';
import { TopPortsResponseDto } from './dto/top-ports.dto';
import { TopTechnologiesResponseDto } from './dto/top-technologies.dto';
import { StatisticResponseDto } from './dto/statistic.dto';
import { TimelineResponseDto } from './dto/timeline.dto';
import { TlsStatisticResponseDto } from './dto/tls-statistic.dto';
import { TopAssetVulnerabilities } from './dto/top-assets-vulnerabilities.dto';
import { TopTagAsset } from './dto/top-tags-assets.dto';
import { AssetLocationDto } from './dto/asset-location.dto';
import { WorkspaceAttentionResponseDto } from './dto/attention.dto';
import { StatisticService } from './statistic.service';

@ApiTags('Statistic')
@Controller('statistic')
export class StatisticController {
  constructor(private readonly statisticService: StatisticService) {}

  @Doc({
    summary: 'Get workspace statistics',
    description:
      'Retrieves statistics for a workspace including total targets, assets, vulnerabilities, and unique technologies.',
    response: {
      serialization: StatisticResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get()
  getStatistics(
    @WorkspaceId() workspaceId: string,
  ): Promise<StatisticResponseDto> {
    return this.statisticService.getStatistics(workspaceId);
  }

  @Doc({
    summary: 'Get timeline statistics for a workspace',
    description:
      'Retrieves statistics for a workspace over the last 3 months, showing trends and changes over time.',
    response: {
      serialization: TimelineResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('timeline')
  getTimelineStatistics(
    @WorkspaceId() workspaceId: string,
  ): Promise<TimelineResponseDto> {
    return this.statisticService.getTimelineStatistics(workspaceId);
  }

  @Doc({
    summary: 'Get issues timeline statistics for a workspace',
    description:
      'Retrieves issues timeline statistics for a workspace, showing the number of vulnerabilities over time.',
    response: {
      serialization: IssuesTimelineResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('issues-timeline')
  getIssuesTimeline(
    @WorkspaceId() workspaceId: string,
  ): Promise<IssuesTimelineResponseDto> {
    return this.statisticService.getIssuesTimeline(workspaceId);
  }

  @Doc({
    summary: 'Get top 10 tags with the most assets in a workspace',
    description:
      'Retrieves the top 10 tags with the most assets in a workspace.',
    response: {
      extraModels: [TopTagAsset],
      dataSchema: {
        type: 'array',
        items: { $ref: getSchemaPath(TopTagAsset) },
      },
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('top-tags-assets')
  getTopTagsAssets(@WorkspaceId() workspaceId: string): Promise<TopTagAsset[]> {
    return this.statisticService.getTopTagsAssets(workspaceId);
  }

  @Doc({
    summary: 'Get asset locations',
    description:
      'Retrieves the number of IP addresses per country for a workspace, most IPs first, from the stored IP geolocations. IPs whose location is not resolved yet are not counted.',
    response: {
      extraModels: [AssetLocationDto],
      dataSchema: {
        type: 'array',
        items: { $ref: getSchemaPath(AssetLocationDto) },
      },
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('asset-locations')
  getAssetLocations(
    @WorkspaceId() workspaceId: string,
  ): Promise<AssetLocationDto[]> {
    return this.statisticService.getAssetLocations(workspaceId);
  }

  @Doc({
    summary: 'Get TLS certificate statistics for a workspace',
    description:
      'Retrieves TLS certificate statistics grouped by expiration status using not_after field, and counts newly discovered certificates within the last 30 days.',
    response: {
      serialization: TlsStatisticResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('tls')
  getTlsStatistics(
    @WorkspaceId() workspaceId: string,
  ): Promise<TlsStatisticResponseDto> {
    return this.statisticService.getTlsStatistics(workspaceId);
  }

  @Doc({
    summary: 'Get what needs attention in a workspace',
    description:
      'Open critical and SLA-overdue findings, runs with a failed job in 7 days, TLS certificates expired or expiring within 30 days, targets not discovered for 30 days or without a scan schedule, and AI proposals waiting for review. Worst first; kinds with a zero count are left out.',
    response: {
      serialization: WorkspaceAttentionResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('attention')
  getAttention(
    @WorkspaceId() workspaceId: string,
  ): Promise<WorkspaceAttentionResponseDto> {
    return this.statisticService.getAttention(workspaceId);
  }

  @Doc({
    summary: 'Get top 10 assets with the most vulnerabilities in a workspace',
    description:
      'Retrieves the top 10 assets with the most vulnerabilities in a workspace.',
    response: {
      extraModels: [TopAssetVulnerabilities],
      dataSchema: {
        type: 'array',
        items: { $ref: getSchemaPath(TopAssetVulnerabilities) },
      },
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('top-assets-vulnerabilities')
  getTopAssetsWithMostVulnerabilities(
    @WorkspaceId() workspaceId: string,
  ): Promise<TopAssetVulnerabilities[]> {
    return this.statisticService.getTopAssetsWithMostVulnerabilities(
      workspaceId,
    );
  }

  @Doc({
    summary: 'Get top exposed ports for a workspace',
    description:
      'Retrieves the top 10 ports by number of exposed services, classified as standard (IANA) or non-standard, plus distinct port totals.',
    response: {
      serialization: TopPortsResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('top-ports')
  getTopPorts(@WorkspaceId() workspaceId: string): Promise<TopPortsResponseDto> {
    return this.statisticService.getTopPorts(workspaceId);
  }

  @Doc({
    summary: 'Get top technologies for a workspace',
    description:
      'Retrieves the top 10 technologies detected on the latest HTTP response of each service, ranked by number of services.',
    response: {
      serialization: TopTechnologiesResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('workspace.read')
  @Get('top-technologies')
  getTopTechnologies(
    @WorkspaceId() workspaceId: string,
  ): Promise<TopTechnologiesResponseDto> {
    return this.statisticService.getTopTechnologies(workspaceId);
  }
}
