import { UserContext } from '@/common/decorators/app.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { ApiKeyAccess } from '@/common/decorators/api-key-access.decorator';
import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { DefaultMessageResponseDto } from '@/common/dtos/default-message-response.dto';
import { VulnerabilitySourceChannel } from '@/common/enums/enum';
import type { RequestWithMetadata } from '@/common/interfaces/app.interface';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { User } from '../auth/entities/user.entity';
import { AnalyzeVulnerabilityDto } from './dto/analyze-vulnerability.dto';
import {
  BulkDismissVulnerabilitiesDto,
  BulkReopenVulnerabilitiesDto,
  ClaimFixDto,
} from './dto/bulk-vulnerability.dto';
import {
  GetVulnerabilitiesStatisticsQueryDto,
  GetVulnerabilitiesStatisticsResponseDto,
} from './dto/get-vulnerability-statistics.dto';
import { GetVulnerabilitiesQueryDto } from './dto/get-vulnerability.dto';
import {
  GetVulnerabilityActivityQueryDto,
  VulnerabilityActivityDto,
} from './dto/vulnerability-activity.dto';
import {
  BulkReviewResultDto,
  ClaimFixResponseDto,
  MergeVulnerabilityResponseDto,
  ReopenVulnerabilitiesResponseDto,
  VulnerabilityDetailDto,
  VulnerabilityDuplicatesResponseDto,
  VulnerabilityListItemDto,
  VulnerabilityReviewResultDto,
  VulnerabilityTimelineResponseDto,
} from './dto/vulnerability-response.dto';
import {
  ApproveVulnerabilityDto,
  BulkApproveVulnerabilitiesDto,
  BulkRejectVulnerabilitiesDto,
  MergeVulnerabilityDto,
  RejectVulnerabilityDto,
} from './dto/vulnerability-review.dto';
import {
  UpdateVulnerabilitySettingsDto,
  VulnerabilitySettingsDto,
} from './dto/vulnerability-settings.dto';
import {
  CreateVulnerabilityDto,
  CreateVulnerabilityResponseDto,
} from './dto/create-vulnerability.dto';
import { ScanDto } from './dto/scan.dto';
import { VulnerabilityDismissal } from './entities/vulnerability-dismissal.entity';
import { EVENT_CATALOG } from '../event-bridge/contracts/event-catalog';
import { PublishEvent } from '../event-bridge/publishing/publish-event.decorator';
import { VulnerabilitiesService } from './vulnerabilities.service';
import { VulnerabilityIntakeService } from './vulnerability-intake.service';
import {
  CveEnrichmentResponseDto,
  type CveRecordDto,
} from '../enrichment/targets/cve/dto/cve-enrichment.dto';
import { GetEnrichmentQueryDto } from '../enrichment/dto/enrichment.dto';
import { EnrichmentService } from '../enrichment/enrichment.service';
import { EnrichmentTarget } from '@/common/enums/enum';
import { cveIdsOfFinding } from '../enrichment/targets/cve/cve.target';
import { VulnerabilityLifecycleService } from './vulnerability-lifecycle.service';
import { VulnerabilityReviewService } from './vulnerability-review.service';

/** Ids of a bulk body, for the audit metadata. */
const bodyIds = (body: unknown, key = 'ids'): string[] => {
  const value = (body as Record<string, unknown> | undefined)?.[key];
  return Array.isArray(value) ? (value as string[]) : [];
};

/** Audit metadata of a bulk review: the ids actually decided. */
const reviewedMetadata = (result: unknown) => {
  const ids =
    (result as BulkReviewResultDto | undefined)?.reviewed?.map((r) => r.id) ??
    [];
  return { action: 'bulk', count: ids.length, ids };
};

@Controller('vulnerabilities')
export class VulnerabilitiesController {
  constructor(
    private readonly vulnerabilitiesService: VulnerabilitiesService,
    private readonly lifecycleService: VulnerabilityLifecycleService,
    private readonly reviewService: VulnerabilityReviewService,
    private readonly intakeService: VulnerabilityIntakeService,
    private readonly enrichmentService: EnrichmentService,
  ) {}

  @Doc({
    summary: 'Create a vulnerability manually',
    description:
      'Records a finding by hand (pentest, bug bounty, audit). It always waits in the review queue (pending review) and only counts as a finding once a reviewer approves it. Channel is derived from the principal and cannot be set in the body.',
    response: {
      serialization: CreateVulnerabilityResponseDto,
      httpStatus: HttpStatus.CREATED,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.created, {
    resourceId: (result) =>
      (result as CreateVulnerabilityResponseDto | undefined)?.vulnerabilityId,
    metadata: (_body, result) => {
      const row = result as CreateVulnerabilityResponseDto | undefined;
      return row
        ? { status: row.status, reviewStatus: row.reviewStatus }
        : undefined;
    },
    skipWhen: (result) => {
      const status = (result as CreateVulnerabilityResponseDto | undefined)
        ?.status;
      return status === 'previously_rejected' || status === 'already_recorded';
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  )
  createVulnerability(
    @Body() dto: CreateVulnerabilityDto,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Req() req: RequestWithMetadata,
  ): Promise<CreateVulnerabilityResponseDto> {
    const channel = req.apiKey
      ? VulnerabilitySourceChannel.API
      : VulnerabilitySourceChannel.CONSOLE;
    const upper = (values?: string[]) =>
      values?.length
        ? [...new Set(values.map((v) => v.trim().toUpperCase()))]
        : undefined;
    return this.intakeService.createManual(
      {
        assetId: dto.assetId,
        name: dto.name.trim(),
        severity: dto.severity,
        description: dto.description,
        synopsis: dto.synopsis,
        solution: dto.solution,
        affectedUrl: dto.affectedUrl?.trim() || undefined,
        ipAddress: dto.ipAddress,
        ports: dto.ports,
        cveId: upper(dto.cveId),
        cweId: upper(dto.cweId),
        cvssScore: dto.cvssScore,
        cvssMetric: dto.cvssMetric,
        references: dto.references,
        tags: dto.tags,
        evidence: dto.evidence ? { ...dto.evidence } : undefined,
        externalRef: dto.externalRef,
      },
      {
        workspaceId,
        actorUserId: user.id,
        channel,
        apiKeyId: req.apiKey?.apiKeyId,
        // REST interceptor owns the audit event
        publishEvent: false,
      },
    );
  }

  @Doc({
    summary: 'Scan targets',
    description:
      'Initiates a vulnerability scan for one or more targets. Domain, CIDR and IP targets run the vulnerability_scan_basic workflow (nuclei); Git organization targets run the repository_scan workflow.',
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('scan')
  scan(@Body() scanDto: ScanDto, @WorkspaceId() workspaceId: string) {
    return this.vulnerabilitiesService.scan(scanDto.targetIds, workspaceId);
  }

  @Doc({
    summary: 'Get vulnerabilities',
    description:
      'Lists the findings of the workspace. status defaults to open (approved, still detected, not dismissed); pending_review and rejected list AI proposals. Each row carries its lifecycle and review fields, dismissal, a compact source summary and the issue still tracking it.',
    response: {
      serialization: GetManyResponseDto(VulnerabilityListItemDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get()
  async getVulnerabilities(
    @Query() query: GetVulnerabilitiesQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.getVulnerabilities(query, workspaceId);
  }

  @Doc({
    summary: 'Get vulnerabilities statistics',
    description:
      'Open findings per severity, plus lifecycle counts: per detection status, new in 7 days, resurfaced and fixed in 30 days, overdue, AI proposals pending review, and mean time to remediate per severity (findings fixed in the last 90 days).',
    response: {
      serialization: GetVulnerabilitiesStatisticsResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get('statistics')
  async getVulnerabilitiesStatistics(
    @Query() query: GetVulnerabilitiesStatisticsQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.getVulnerabilitiesStatistics(
      query,
      workspaceId,
    );
  }

  @Doc({
    summary: 'Get vulnerability activity',
    description:
      'Timeline events of every finding in the workspace, newest first: detection, status changes, dismissals, fix claims, review decisions. Each carries the finding, its asset and who caused it.',
    response: {
      serialization: GetManyResponseDto(VulnerabilityActivityDto),
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get('activity')
  getActivity(
    @Query() query: GetVulnerabilityActivityQueryDto,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.getActivity(query, workspaceId);
  }

  @Doc({
    summary: 'Get vulnerability management settings',
    description:
      'SLA days per severity, SLA restart on resurface, auto-close of findings covering scans no longer report, and the longest allowed risk acceptance.',
    response: {
      serialization: VulnerabilitySettingsDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get('settings')
  getSettings(@WorkspaceId() workspaceId: string) {
    return this.lifecycleService.getSettings(workspaceId);
  }

  @Doc({
    summary: 'Update vulnerability management settings',
    description:
      'Partial update; keys left out keep their value. Changing the SLA policy recomputes the due date of every open finding.',
    response: {
      serialization: VulnerabilitySettingsDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.settings.updated, {
    changes: (body) =>
      Object.fromEntries(
        Object.entries((body as Record<string, unknown>) ?? {}).map(
          ([key, value]) => [key, { after: value }],
        ),
      ),
  })
  @WorkspaceAccess('workspace.config')
  @Put('settings')
  updateSettings(
    @WorkspaceId() workspaceId: string,
    @Body() dto: UpdateVulnerabilitySettingsDto,
  ) {
    return this.lifecycleService.updateSettings(workspaceId, dto);
  }

  @Doc({
    summary: 'Claim findings fixed',
    description:
      'Records that the findings were fixed. They stay open until the next scan of the same scope no longer reports them; that scan closes them and notes the claim was verified.',
    response: {
      serialization: ClaimFixResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.status.updated, {
    metadata: (body) => {
      const ids = bodyIds(body, 'vulnerabilityIds');
      return { action: 'claim_fix', count: ids.length, ids };
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('claim-fix')
  @HttpCode(HttpStatus.OK)
  claimFix(
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: ClaimFixDto,
  ) {
    return this.vulnerabilitiesService.claimFix(
      dto.vulnerabilityIds,
      workspaceId,
      user,
      dto.note,
    );
  }

  @Doc({
    summary: 'Get vulnerability by id',
    description:
      'One finding (AI proposals included) with its lifecycle and review fields, dismissal, open issue and every source with its evidence.',
    response: {
      serialization: VulnerabilityDetailDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get(':id')
  getVulnerabilityById(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.getVulnerability(id, workspaceId);
  }

  @Doc({
    summary: 'Get CVE details of a vulnerability',
    description:
      "Looks the finding's CVE ids up at the CVE enrichment providers an admin enabled and merges the answers (description, CVSS, CWE, affected products, CISA KEV, EPSS, references). Answers are cached per provider; refresh=true asks again. `enabled` is false and `records` empty while enrichment is off.",
    response: {
      serialization: CveEnrichmentResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get(':id/cve-enrichment')
  async getVulnerabilityCveEnrichment(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
    @Query() query: GetEnrichmentQueryDto,
  ): Promise<CveEnrichmentResponseDto> {
    const finding = await this.vulnerabilitiesService.getVulnerabilityCveFields(
      id,
      workspaceId,
    );
    return this.enrichmentService.enrich<CveRecordDto>(
      EnrichmentTarget.CVE,
      cveIdsOfFinding(finding),
      { refresh: query.refresh },
    );
  }

  @Doc({
    summary: 'Get vulnerability timeline',
    description:
      'What happened to the finding, newest first: detection, status changes, dismissals, fix claims, review decisions.',
    response: {
      serialization: VulnerabilityTimelineResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get(':id/timeline')
  getVulnerabilityTimeline(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.getVulnerabilityTimeline(
      id,
      workspaceId,
    );
  }

  @Doc({
    summary: 'Approve an AI proposal',
    description:
      'Turns a pending AI proposal into a finding detected now, optionally with another severity.',
    response: {
      serialization: VulnerabilityReviewResultDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.review.approved, {
    resourceIdFromRoute: true,
    metadata: (body) => {
      const severity = (body as ApproveVulnerabilityDto | undefined)?.severity;
      const metadata: Record<string, string> = {};
      if (severity) metadata.severity = severity;
      return metadata;
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post(':id/review/approve')
  @HttpCode(HttpStatus.OK)
  approveProposal(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: ApproveVulnerabilityDto,
  ) {
    return this.reviewService.approve(id, dto, user, workspaceId);
  }

  @Doc({
    summary: 'Reject an AI proposal',
    description: 'Rejects a pending AI proposal; the reason is required.',
    response: {
      serialization: VulnerabilityReviewResultDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.review.rejected, {
    resourceIdFromRoute: true,
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post(':id/review/reject')
  @HttpCode(HttpStatus.OK)
  rejectProposal(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: RejectVulnerabilityDto,
  ) {
    return this.reviewService.reject(id, dto, user, workspaceId);
  }

  @Doc({
    summary: 'Merge an AI proposal into a finding',
    description:
      'Moves the proposal’s sources (agent evidence, tools) to an approved finding of the workspace and deletes the proposal.',
    response: {
      serialization: MergeVulnerabilityResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.review.merged, {
    resourceIdFromRoute: true,
    metadata: (body) => ({
      targetVulnerabilityId:
        (body as MergeVulnerabilityDto | undefined)?.targetVulnerabilityId ??
        '',
    }),
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post(':id/review/merge')
  @HttpCode(HttpStatus.OK)
  mergeProposal(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: MergeVulnerabilityDto,
  ) {
    return this.reviewService.merge(id, dto, user, workspaceId);
  }

  @Doc({
    summary: 'Possible duplicates of an AI proposal',
    description:
      'Approved findings on the same asset sharing a CWE or CVE, the affected URL, or key words of the name.',
    response: {
      serialization: VulnerabilityDuplicatesResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.read')
  @Get(':id/review/duplicates')
  getProposalDuplicates(
    @Param('id', ParseUUIDPipe) id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.reviewService.duplicates(id, workspaceId);
  }

  @Doc({
    summary: 'Bulk approve AI proposals',
    description:
      'Approves each pending AI proposal in ids, keeping its proposed severity. Ids not found in the workspace or no longer pending are returned under skipped.',
    response: {
      serialization: BulkReviewResultDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.review.approved, {
    metadata: (_body, result) => reviewedMetadata(result),
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('review/approve')
  @HttpCode(HttpStatus.OK)
  bulkApproveProposals(
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: BulkApproveVulnerabilitiesDto,
  ) {
    return this.reviewService.bulkApprove(dto.ids, dto, user, workspaceId);
  }

  @Doc({
    summary: 'Bulk reject AI proposals',
    description:
      'Rejects each pending AI proposal in ids with the same note (required). Ids not found in the workspace or no longer pending are returned under skipped.',
    response: {
      serialization: BulkReviewResultDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.review.rejected, {
    metadata: (_body, result) => reviewedMetadata(result),
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('review/reject')
  @HttpCode(HttpStatus.OK)
  bulkRejectProposals(
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: BulkRejectVulnerabilitiesDto,
  ) {
    return this.reviewService.bulkReject(dto.ids, dto, user, workspaceId);
  }

  @Doc({
    summary: 'Analyze a vulnerability',
    description:
      'Initiates an AI-powered analysis of a specific security vulnerability to provide detailed insights and recommendations.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @WorkspaceAccess('vulnerability.write')
  @Post(':id/analyze')
  @HttpCode(HttpStatus.OK)
  async analyzeVulnerability(
    @Param('id') id: string,
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: AnalyzeVulnerabilityDto,
  ) {
    return this.vulnerabilitiesService.analyzeVulnerability(
      id,
      workspaceId,
      user.id,
      dto.forceRerun ?? false,
    );
  }

  @Doc({
    summary: 'Delete vulnerability analysis result',
    description:
      'Removes the AI analysis result from a vulnerability and resets its status to not analyzed.',
    response: {
      serialization: DefaultMessageResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @WorkspaceAccess('vulnerability.write')
  @Delete(':id/analyze')
  async deleteVulnerabilityAnalysis(
    @Param('id') id: string,
    @WorkspaceId() workspaceId: string,
  ) {
    return this.vulnerabilitiesService.deleteVulnerabilityAnalysis(
      id,
      workspaceId,
    );
  }

  @Doc({
    summary: 'Bulk dismiss vulnerabilities',
    description:
      'Dismisses findings: false positive, used in test, won’t fix, or risk accepted until expiresAt (at most riskAcceptMaxDays ahead; the finding reopens afterwards).',
    response: {
      serialization: VulnerabilityDismissal,
      isArray: true,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.status.updated, {
    metadata: (body) => {
      const ids = bodyIds(body);
      const dto = body as Partial<BulkDismissVulnerabilitiesDto> | undefined;
      return {
        action: 'dismiss',
        count: ids.length,
        ids,
        ...(dto?.reason ? { reason: dto.reason } : {}),
        ...(dto?.expiresAt ? { expiresAt: dto.expiresAt } : {}),
      };
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('dismiss')
  bulkDismissVulnerabilities(
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: BulkDismissVulnerabilitiesDto,
  ) {
    return this.vulnerabilitiesService.bulkDismissVulnerabilities(
      dto.ids,
      workspaceId,
      user,
      dto,
    );
  }

  @Doc({
    summary: 'Bulk reopen vulnerabilities',
    description:
      'Removes the dismissal of the given findings (vulnerability ids), so they count as open again.',
    response: {
      serialization: ReopenVulnerabilitiesResponseDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @PublishEvent(EVENT_CATALOG.vulnerability.bulk_updated, {
    metadata: (body) => {
      const ids = bodyIds(body);
      return { action: 'reopen', count: ids.length, ids };
    },
  })
  @ApiKeyAccess()
  @WorkspaceAccess('vulnerability.write')
  @Post('reopen')
  bulkReopenVulnerabilities(
    @WorkspaceId() workspaceId: string,
    @UserContext() user: User,
    @Body() dto: BulkReopenVulnerabilitiesDto,
  ) {
    return this.vulnerabilitiesService.bulkReopenVulnerabilities(
      dto.ids,
      workspaceId,
      user,
    );
  }
}
