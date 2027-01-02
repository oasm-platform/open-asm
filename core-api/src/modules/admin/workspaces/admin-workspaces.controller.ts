import { Admin } from '../admin.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import { ArtifactQuotaService } from '@/modules/artifacts/artifact-quota.service';
import {
  UpdateStorageQuotaDto,
  WorkspaceStorageQuotaDto,
} from '@/modules/artifacts/dto/artifacts.dto';
import { EVENT_CATALOG } from '@/modules/event-bridge/contracts/event-catalog';
import { PublishEvent } from '@/modules/event-bridge/publishing/publish-event.decorator';
import {
  ListCreditGrantsQueryDto,
  ListCreditTransactionsQueryDto,
} from '@/modules/workspace-credits/dto/workspace-credits.dto';
import { WorkspaceCreditsEnabledGuard } from '@/modules/workspace-credits/workspace-credits-enabled.guard';
import { ArchiveWorkspaceDto } from '@/modules/workspaces/dto/workspaces.dto';
import { GetManyResponseDto } from '@/common/utils/get-many-response.util';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AdminWorkspaceCreditsService } from './admin-workspace-credits.service';
import { AdminWorkspacesService } from './admin-workspaces.service';
import {
  AdminCreditGrantResultDto,
  AdminCreditRevokeResultDto,
  AdminCreditTransactionPageDto,
  AdminWorkspaceCreditsDto,
  CreateCreditGrantDto,
  CreditGrantParamsDto,
  RevokeCreditGrantDto,
} from './dto/admin-workspace-credits.dto';
import {
  AdminWorkspaceDto,
  BanWorkspaceDto,
  GetManyAdminWorkspacesDto,
  UpdateAdminWorkspaceDto,
} from './dto/admin-workspaces.dto';
import { RequirePasswordConfirmation } from '@/common/decorators/require-password-confirmation.decorator';
import { UserId } from '@/common/decorators/app.decorator';

/**
 * Admin routes carry no workspace guard, so the request has no workspaceId.
 * Attribute the audit event to the workspace that was changed instead, and
 * flag it so the workspace's audit trail shows it came from a platform admin.
 */
const auditTarget = {
  workspaceId: (result: unknown) => (result as AdminWorkspaceDto | undefined)?.id,
  resourceId: (result: unknown) => (result as AdminWorkspaceDto | undefined)?.id,
  metadata: () => ({ platformAdmin: true }),
};

/** A credit write, attributed to the changed workspace like `auditTarget`. */
const creditAuditTarget = {
  workspaceId: (result: unknown) =>
    (result as AdminCreditGrantResultDto | undefined)?.workspaceId,
  resourceId: (result: unknown) =>
    (result as AdminCreditGrantResultDto | undefined)?.workspaceId,
  metadata: (_body: unknown, result: unknown) => {
    const grantId = (result as AdminCreditGrantResultDto | undefined)?.grant.id;
    return {
      platformAdmin: true,
      ...(grantId ? { creditGrantId: grantId } : {}),
    };
  },
};

/** The reason as sent and the balance it led to, for the audit detail. */
const creditAuditContext = (body: unknown, result: unknown) => {
  const reason = (body as { reason?: unknown } | undefined)?.reason;
  const balance = (result as AdminCreditGrantResultDto | undefined)?.balance;
  return {
    ...(typeof reason === 'string' && reason.trim()
      ? { creditsReason: { after: reason.trim() } }
      : {}),
    ...(balance?.available !== undefined
      ? { creditsAvailable: { after: balance.available } }
      : {}),
  };
};

/**
 * Platform-wide workspace overview. Unlike /workspaces, results are not
 * limited to workspaces the caller is a member of.
 */
@ApiTags('Admin')
@Controller('admin/workspaces')
@Admin()
export class AdminWorkspacesController {
  constructor(
    private readonly adminWorkspacesService: AdminWorkspacesService,
    private readonly artifactQuotaService: ArtifactQuotaService,
    private readonly creditsService: AdminWorkspaceCreditsService,
  ) {}

  @Doc({
    summary: 'List workspaces',
    description:
      'Lists every workspace on the platform with its owner, target count and member count. `search` matches the workspace name or the owner name/email.',
    response: {
      serialization: GetManyResponseDto(AdminWorkspaceDto),
    },
  })
  @Get()
  getWorkspaces(@Query() query: GetManyAdminWorkspacesDto) {
    return this.adminWorkspacesService.getWorkspaces(query);
  }

  @Doc({
    summary: 'Get workspace by ID',
    description:
      'Returns a single workspace with its owner, target count and member count. List its members with GET /admin/users?workspaceId=.',
    response: {
      serialization: AdminWorkspaceDto,
    },
  })
  @Get(':id')
  getWorkspace(@Param() { id }: IdQueryParamDto) {
    return this.adminWorkspacesService.getWorkspace(id);
  }

  @Doc({
    summary: 'Update workspace',
    description:
      'Changes the name, description or discovery settings of any workspace. Omitted fields are left unchanged.',
    response: {
      serialization: AdminWorkspaceDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.workspace.updated, {
    ...auditTarget,
    // Fields come from the body (what the admin sent), values from the result
    // (what was saved, e.g. the trimmed name). A failed call has no result, so
    // it falls back to the raw body value.
    changes: (body, result) => {
      const sent = (body ?? {}) as Record<string, unknown>;
      const saved = result as Record<string, unknown> | undefined;
      const changes: Record<string, { after?: unknown }> = {};
      for (const field of [
        'name',
        'description',
        'isAssetsDiscovery',
        'isAutoEnableAssetAfterDiscovered',
      ]) {
        if (sent[field] !== undefined) {
          changes[field] = { after: saved?.[field] ?? sent[field] };
        }
      }
      return changes;
    },
  })
  @RequirePasswordConfirmation()
  @Patch(':id')
  updateWorkspace(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: UpdateAdminWorkspaceDto,
  ) {
    return this.adminWorkspacesService.updateWorkspace(id, dto);
  }

  @Doc({
    summary: 'Archive or restore workspace',
    description:
      'Archives (deactivates) a workspace or restores it. Archived workspaces drop out of their members\' workspace list; data is kept.',
    response: {
      serialization: AdminWorkspaceDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.workspace.updated, {
    ...auditTarget,
    changes: (body) => ({
      isArchived: {
        after: (body as { isArchived?: boolean } | undefined)?.isArchived,
      },
    }),
  })
  @RequirePasswordConfirmation()
  @Patch(':id/archived')
  setArchived(
    @Param() { id }: IdQueryParamDto,
    @Body() { isArchived }: ArchiveWorkspaceDto,
  ) {
    return this.adminWorkspacesService.setArchived(id, isArchived);
  }

  @Doc({
    summary: 'Ban or unban workspace',
    description:
      'Bans a workspace with a reason (and an optional expiry, in seconds) or lifts the ban. A banned workspace runs no workflows. Data is kept.',
    response: {
      serialization: AdminWorkspaceDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.workspace.updated, {
    ...auditTarget,
    changes: (body) => {
      const { isBanned, banReason } = (body ?? {}) as Partial<BanWorkspaceDto>;
      return {
        isBanned: { after: isBanned },
        ...(isBanned && banReason ? { banReason: { after: banReason } } : {}),
      };
    },
  })
  @RequirePasswordConfirmation()
  @Patch(':id/banned')
  setBanned(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: BanWorkspaceDto,
  ) {
    return this.adminWorkspacesService.setBanned(id, dto);
  }

  @Doc({
    summary: 'Set workspace storage quota',
    description:
      'Overrides the storage quota of one workspace. `null` resets it to the default quota.',
    response: {
      serialization: WorkspaceStorageQuotaDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.storage.quota.updated, {
    workspaceId: (result) =>
      (result as WorkspaceStorageQuotaDto | undefined)?.workspaceId,
    resourceId: (result) =>
      (result as WorkspaceStorageQuotaDto | undefined)?.workspaceId,
    metadata: () => ({ platformAdmin: true }),
    changes: (body) => ({
      quotaBytes: {
        after: (body as UpdateStorageQuotaDto | undefined)?.quotaBytes,
      },
    }),
  })
  @RequirePasswordConfirmation()
  @Patch(':id/storage-quota')
  updateStorageQuota(
    @Param() { id }: IdQueryParamDto,
    @Body() { quotaBytes }: UpdateStorageQuotaDto,
  ): Promise<WorkspaceStorageQuotaDto> {
    return this.artifactQuotaService.setQuota(id, quotaBytes);
  }

  @Doc({
    summary: 'Get workspace credits',
    description:
      'The credit balance of one workspace and its grants; spent, expired and revoked ones only with `includeClosed`. 404 on an instance that does not meter credits.',
    response: {
      serialization: AdminWorkspaceCreditsDto,
    },
  })
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @Get(':id/credits')
  getCredits(
    @Param() { id }: IdQueryParamDto,
    @Query() query: ListCreditGrantsQueryDto,
  ): Promise<AdminWorkspaceCreditsDto> {
    return this.creditsService.getCredits(id, query);
  }

  @Doc({
    summary: 'List workspace credit transactions',
    description:
      'The credit history of one workspace, newest first, with who made each transaction. 404 on an instance that does not meter credits.',
    response: {
      serialization: AdminCreditTransactionPageDto,
    },
  })
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @Get(':id/credits/transactions')
  getCreditTransactions(
    @Param() { id }: IdQueryParamDto,
    @Query() query: ListCreditTransactionsQueryDto,
  ): Promise<AdminCreditTransactionPageDto> {
    return this.creditsService.listTransactions(id, query);
  }

  @Doc({
    summary: 'Grant bonus credits to a workspace',
    description:
      'Gives a workspace bonus credits that expire. Needs exactly one of `expiresAt` and `expiresInDays`. Sending the same `idempotencyKey` again grants nothing more. 409 when the grant is rejected, 404 on an instance that does not meter credits.',
    response: {
      serialization: AdminCreditGrantResultDto,
      httpStatus: HttpStatus.CREATED,
    },
  })
  @PublishEvent(EVENT_CATALOG.workspace.updated, {
    ...creditAuditTarget,
    changes: (body, result) => {
      const grant = (result as AdminCreditGrantResultDto | undefined)?.grant;
      return {
        ...(grant
          ? {
              creditsGranted: { after: grant.amount },
              creditsExpireAt: { after: grant.expiresAt.toISOString() },
            }
          : {}),
        ...creditAuditContext(body, result),
      };
    },
  })
  @RequirePasswordConfirmation()
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @Post(':id/credits/grants')
  grantCredits(
    @Param() { id }: IdQueryParamDto,
    @Body() dto: CreateCreditGrantDto,
    @UserId() actorId: string,
  ): Promise<AdminCreditGrantResultDto> {
    return this.creditsService.grant(id, dto, actorId);
  }

  @Doc({
    summary: 'Revoke a credit grant',
    description:
      'Takes back the unspent credits of one grant. 404 on an instance that does not meter credits.',
    response: {
      serialization: AdminCreditRevokeResultDto,
    },
  })
  @PublishEvent(EVENT_CATALOG.workspace.updated, {
    ...creditAuditTarget,
    changes: (body, result) => {
      const revoked = (result as AdminCreditRevokeResultDto | undefined)
        ?.creditsRevoked;
      return {
        ...(revoked !== undefined
          ? { creditsRevoked: { after: revoked } }
          : {}),
        ...creditAuditContext(body, result),
      };
    },
  })
  @RequirePasswordConfirmation()
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @HttpCode(HttpStatus.OK)
  @Post(':id/credits/grants/:grantId/revoke')
  revokeCreditGrant(
    @Param() { id, grantId }: CreditGrantParamsDto,
    @Body() dto: RevokeCreditGrantDto,
    @UserId() actorId: string,
  ): Promise<AdminCreditRevokeResultDto> {
    return this.creditsService.revoke(id, grantId, dto?.reason, actorId);
  }
}
