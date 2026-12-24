import { UserContext, WorkspaceId } from '@/common/decorators/app.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import {
  RequestWithMetadata,
  UserContextPayload,
} from '@/common/interfaces/app.interface';
import { csvCell } from '@/common/utils/csv.util';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import { AuditService } from '../audit/audit.service';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { NodeResponse } from '@nestjs/platform-node';
import {
  BulkTargetResultDto,
  CreateMultipleTargetsDto,
  GetManyTargetResponseDto,
  GetManyWorkspaceQueryParamsDto,
  GetTargetRepositoriesQueryDto,
  TargetRepositoryDto,
  UpdateTargetDto,
} from './dto/targets.dto';
import {
  GetTargetChangesQueryDto,
  GetTargetRunsQueryDto,
  TargetChangeDto,
  TargetOverviewDto,
  TargetRunDto,
  TargetsSummaryDto,
} from './dto/target-overview.dto';
import { Target } from './entities/target.entity';
import { TargetOverviewService } from './target-overview.service';
import { TargetsService } from './targets.service';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';

@Controller('targets')
export class TargetsController {
  constructor(
    private readonly targetsService: TargetsService,
    private readonly auditService: AuditService,
    private readonly overviewService: TargetOverviewService,
  ) {}

  @Doc({
    summary: 'Create multiple targets in bulk',
    description:
      'Creates multiple security testing targets in a single request, skipping any duplicates that already exist in the workspace. Supports both DOMAIN (root domain) and CIDR (/24 to /32 range) types. Returns detailed results including created targets and skipped values.',
    response: {
      serialization: BulkTargetResultDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.target.created, {
    // Best-effort changes from the body — record the requested target values,
    // never echo back the full created entities.
    changes: (body) => {
      const dto = body as CreateMultipleTargetsDto | undefined;
      const changes: Record<string, { after?: unknown }> = {};
      if (dto?.targets && dto.targets.length > 0) {
        changes.targets = { after: dto.targets.map((t) => t.value) };
      }
      return changes;
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.write')
  @Post('bulk')
  createMultipleTargets(
    @Body() dto: CreateMultipleTargetsDto,
    @UserContext() userContext: UserContextPayload,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.targetsService.createMultipleTargets(
      dto,
      workspaceId,
      userContext,
    );
  }

  @Doc({
    summary: 'Get all targets in a workspace',
    description:
      'Fetches a comprehensive list of all registered security testing targets within the specified workspace for vulnerability management and assessment tracking.',
    response: {
      serialization: GetManyResponseDto(GetManyTargetResponseDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get()
  async getTargetsInWorkspace(
    @Query() query: GetManyWorkspaceQueryParamsDto,
    @WorkspaceId() workspaceId: string,
  ) {
    const page = await this.targetsService.getTargetsInWorkspace(
      query,
      workspaceId,
    );
    return {
      ...page,
      data: await this.overviewService.withListDetails(page.data),
    };
  }

  @Doc({
    summary: 'Export targets to CSV',
    description:
      'Exports all targets in a workspace to a CSV file containing value, type (DOMAIN or CIDR), last discovered date, and creation date for reporting and analysis purposes.',
    response: {
      description: 'CSV file containing targets data',
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get('export')
  async exportTargetsToCSV(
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

    // Get targets data for CSV export
    const targets = await this.targetsService.exportTargetsForCSV(workspaceId);
    // Create CSV content
    const csvRows: string[] = [];
    // Add header row
    csvRows.push('value,type,lastDiscoveredAt,createdAt');

    // Add data rows
    for (const target of targets) {
      const lastDiscoveredAtFormatted = target.lastDiscoveredAt
        ? formatDate(target.lastDiscoveredAt)
        : '';
      const createdAtFormatted = target.createdAt
        ? formatDate(target.createdAt)
        : '';
      const row = [
        target.value,
        target.type,
        lastDiscoveredAtFormatted,
        createdAtFormatted,
      ]
        .map(csvCell)
        .join(',');
      csvRows.push(row);
    }

    // Set response headers for CSV download
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="targets_${workspaceId}.csv"`,
    );
    res.setHeader('Content-Length', Buffer.byteLength(csvRows.join('\n')));

    // Send CSV content
    res.send(csvRows.join('\n'));
  }

  @Doc({
    summary: 'List repositories of a Git organization target',
    description:
      'Lists the repositories synced into a GIT_ORG target (its assets), with provider details. Disabled repositories (archived, forks, or gone from the provider) are listed after the scanned ones.',
    response: {
      serialization: GetManyResponseDto(TargetRepositoryDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get(':id/repositories')
  getTargetRepositories(
    @Param() { id }: IdQueryParamDto,
    @Query() query: GetTargetRepositoriesQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.targetsService.getTargetRepositories(id, workspaceId, query);
  }

  @Doc({
    summary: 'Targets summary',
    description:
      'Counts across the targets of the workspace: scanning, with an open critical vulnerability, scheduled, not discovered in 30 days, and open vulnerabilities by severity.',
    response: { serialization: TargetsSummaryDto },
    request: { getWorkspaceId: true },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get('summary')
  getTargetsSummary(@WorkspaceId() workspaceId: string) {
    return this.overviewService.summary(workspaceId);
  }

  @Doc({
    summary: 'Target overview',
    description:
      'Dashboard of one target: asset, service and vulnerability counts with their 7-day change, runs in progress, weekly new vulnerabilities, top open vulnerabilities, exposure, what needs attention, and the projects and issues it belongs to.',
    response: { serialization: TargetOverviewDto },
    request: { getWorkspaceId: true },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get(':id/overview')
  getTargetOverview(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.overviewService.overview(id, workspaceId);
  }

  @Doc({
    summary: 'Target runs',
    description:
      'Runs that scanned assets of the target, newest first, with their job progress on it.',
    response: { serialization: GetManyResponseDto(TargetRunDto) },
    request: { getWorkspaceId: true },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get(':id/runs')
  getTargetRuns(
    @Param() { id }: IdQueryParamDto,
    @Query() query: GetTargetRunsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.overviewService.runs(id, workspaceId, query);
  }

  @Doc({
    summary: 'Target changes',
    description:
      'Assets, services and vulnerabilities found on the target, and vulnerabilities confirmed fixed, newest first, a page at a time.',
    response: { serialization: GetManyResponseDto(TargetChangeDto) },
    request: { getWorkspaceId: true },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get(':id/changes')
  getTargetChanges(
    @Param() { id }: IdQueryParamDto,
    @Query() query: GetTargetChangesQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.overviewService.changes(id, workspaceId, query);
  }

  @Doc({
    summary: 'Get a target by ID',
    description:
      'Fetches detailed information about a specific security testing target using its unique identifier, including configuration and assessment status.',
    response: {
      serialization: Target,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.read')
  @Get(':id')
  getTargetById(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.targetsService.getTargetById(id, workspaceId);
  }

  @Doc({
    summary: 'Delete a target permanently',
    description:
      'Permanently deletes a security testing target and all its associated data (assets, vulnerabilities, jobs, and related records) from the specified workspace.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  // target.deleted is written explicitly in TargetsService.deleteTarget (the
  // interceptor cannot see the deleted entity), with the actor context built
  // here from the request — see AuditService.buildActorContext.
  @ApiKeyAccess()
  @RequirePasswordConfirmation()
  @WorkspaceAccess('target.write')
  @Delete(':id')
  deleteTarget(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
    @UserContext() userContext: UserContextPayload,
    @Req() req: RequestWithMetadata,
  ) {
    return this.targetsService.deleteTarget(
      id,
      workspaceId,
      userContext,
      this.auditService.buildActorContext(req),
    );
  }

  @Doc({
    summary: 'Rescan a target',
    description:
      'Initiates a comprehensive security re-assessment of the specified target, triggering new vulnerability scans to identify potential security risks.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.write')
  @Post(':id/re-scan')
  reScanTarget(
    @Param() { id }: IdQueryParamDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.targetsService.reScan(id, workspaceId);
  }

  @Doc({
    summary: 'Update a target',
    description:
      'Modifies the configuration and properties of an existing security testing target, allowing for dynamic adjustments to assessment parameters.',
    response: {
      serialization: Target,
    },
  })
  @PublishEvent(EVENT_CATALOG.target.updated, {
    // Best-effort changes from the body — only fields present in the request.
    changes: (body) => {
      const dto = body as UpdateTargetDto | undefined;
      const changes: Record<string, { after?: unknown }> = {};
      if (dto?.scanSchedule !== undefined) {
        changes.scanSchedule = { after: dto.scanSchedule };
      }
      return changes;
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('target.write')
  @Patch(':id')
  updateTarget(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: UpdateTargetDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.targetsService.updateTarget(id, dto, workspaceId);
  }
}
