import { ConflictError, NotFoundError } from '@/common/errors/domain.errors';
import { Workspace } from '@/modules/workspaces/entities/workspace.entity';
import type {
  ListCreditGrantsQueryDto,
  ListCreditTransactionsQueryDto,
} from '@/modules/workspace-credits/dto/workspace-credits.dto';
import {
  toCreditGrantDto,
  toCreditTransactionDto,
} from '@/modules/workspace-credits/workspace-credits.mappers';
import { WORKSPACE_CREDITS_PORT } from '@/modules/workspace-credits/workspace-credits.port';
import type {
  CreditGrant,
  CreditRejectReason,
  WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ADMIN_IDEMPOTENCY_PREFIX,
  type AdminCreditGrantResultDto,
  type AdminCreditRevokeResultDto,
  type AdminCreditTransactionPageDto,
  type AdminWorkspaceCreditsDto,
  type CreateCreditGrantDto,
} from './dto/admin-workspace-credits.dto';

const grantRejected = (rejectReason: CreditRejectReason | null) =>
  new ConflictError(`The credit grant was rejected: ${rejectReason}`);

/** Platform admins' access to the credits of any workspace. */
@Injectable()
export class AdminWorkspaceCreditsService {
  constructor(
    @InjectRepository(Workspace)
    private readonly workspaces: Repository<Workspace>,
    @Inject(WORKSPACE_CREDITS_PORT)
    private readonly credits: WorkspaceCreditsPort,
  ) {}

  async getCredits(
    workspaceId: string,
    query: ListCreditGrantsQueryDto,
  ): Promise<AdminWorkspaceCreditsDto> {
    await this.assertWorkspace(workspaceId);
    const balance = await this.credits.getBalance(workspaceId);
    const grants = await this.credits.listGrants(workspaceId, query);
    return { balance, grants: grants.map(toCreditGrantDto) };
  }

  async listTransactions(
    workspaceId: string,
    query: ListCreditTransactionsQueryDto,
  ): Promise<AdminCreditTransactionPageDto> {
    await this.assertWorkspace(workspaceId);
    const page = await this.credits.listTransactions(workspaceId, query);
    return {
      data: page.data.map((transaction) => ({
        ...toCreditTransactionDto(transaction),
        createdBy: transaction.createdBy,
        metadata: transaction.metadata,
      })),
      nextCursor: page.nextCursor,
    };
  }

  /**
   * Gives a `bonus` grant: recorded in a transaction, posted right after the
   * commit. The same idempotency key never grants twice.
   * @throws ConflictError when the ledger refused it.
   */
  async grant(
    workspaceId: string,
    dto: CreateCreditGrantDto,
    actorId: string,
  ): Promise<AdminCreditGrantResultDto> {
    await this.assertWorkspace(workspaceId);

    const { amount, reason, startsAt, expiresAt, expiresInDays } = dto;
    const base = {
      workspaceId,
      amount,
      category: 'bonus' as const,
      reason,
      idempotencyKey: `${ADMIN_IDEMPOTENCY_PREFIX}${dto.idempotencyKey}`,
      actorId,
      ...(startsAt ? { startsAt } : {}),
    };
    const requested = await this.workspaces.manager.transaction((manager) =>
      this.credits.requestGrant(
        manager,
        expiresAt
          ? { ...base, expiresAt }
          : // The DTO guarantees one of the two
            { ...base, expiresInDays: expiresInDays as number },
      ),
    );
    if (!requested) {
      throw grantRejected('not-metered');
    }

    const balance = await this.credits.applyNow(workspaceId);
    const transaction = await this.credits.getTransaction(
      workspaceId,
      requested.id,
    );
    if (transaction.status === 'rejected') {
      throw grantRejected(transaction.rejectReason);
    }

    const grants = await this.credits.listGrants(workspaceId, {
      category: 'bonus',
      includeClosed: true,
    });
    const grant = grants.find((item) => item.transactionId === transaction.id);
    if (!grant) {
      throw new ConflictError(
        'The credit grant is not posted yet; send the request again with the same idempotencyKey',
      );
    }
    return { workspaceId, balance, grant: toCreditGrantDto(grant) };
  }

  /** Takes back what is left of a grant; revoking twice changes nothing. */
  async revoke(
    workspaceId: string,
    grantId: string,
    reason: string | undefined,
    actorId: string,
  ): Promise<AdminCreditRevokeResultDto> {
    await this.assertWorkspace(workspaceId);

    // Read first: the revoked grant no longer says how much it still held
    const before = await this.findGrant(workspaceId, grantId);
    const creditsRevoked =
      before && !before.revokedAt && before.expiresAt.getTime() > Date.now()
        ? before.remaining
        : 0;

    const balance = await this.credits.revokeGrant({
      workspaceId,
      grantId,
      reason,
      actorId,
    });
    const grant = await this.findGrant(workspaceId, grantId);
    if (!grant) throw new NotFoundError();

    return {
      workspaceId,
      balance,
      grant: toCreditGrantDto(grant),
      creditsRevoked,
    };
  }

  private async findGrant(
    workspaceId: string,
    grantId: string,
  ): Promise<CreditGrant | undefined> {
    const grants = await this.credits.listGrants(workspaceId, {
      includeClosed: true,
    });
    return grants.find((grant) => grant.id === grantId);
  }

  /** Soft-deleted workspaces are excluded, so they read as not found. */
  private async assertWorkspace(id: string): Promise<void> {
    if (!(await this.workspaces.existsBy({ id }))) {
      throw new NotFoundError('Workspace not found');
    }
  }
}
