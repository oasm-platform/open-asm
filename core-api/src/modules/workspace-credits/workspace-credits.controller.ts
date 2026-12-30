import { WorkspaceAccess } from '@/common/decorators/workspace-access.decorator';
import { WorkspaceId } from '@/common/decorators/workspace-id.decorator';
import { Doc } from '@/common/doc/doc.decorator';
import { IdQueryParamDto } from '@/common/dtos/id-query-param.dto';
import {
  Controller,
  Get,
  Inject,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  CreditBalanceDto,
  CreditGrantDto,
  CreditTransactionDetailDto,
  CreditTransactionPageDto,
  ListCreditGrantsQueryDto,
  ListCreditTransactionsQueryDto,
} from './dto/workspace-credits.dto';
import { WorkspaceCreditsEnabledGuard } from './workspace-credits-enabled.guard';
import {
  toCreditGrantDto,
  toCreditTransactionDto,
} from './workspace-credits.mappers';
import { WORKSPACE_CREDITS_PORT } from './workspace-credits.port';
import type { WorkspaceCreditsPort } from './workspace-credits.port';

/** Read access of a workspace to its own credits. */
@ApiTags('Workspace Credits')
@Controller('workspace-credits')
export class WorkspaceCreditsController {
  constructor(
    @Inject(WORKSPACE_CREDITS_PORT)
    private readonly credits: WorkspaceCreditsPort,
  ) {}

  @Doc({
    summary: 'Get the credit balance',
    description:
      'What the workspace can spend now. `{ "metered": false }` on an instance that does not meter credits.',
    response: {
      serialization: CreditBalanceDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @WorkspaceAccess('workspace.read')
  @Get()
  getBalance(@WorkspaceId() workspaceId: string): Promise<CreditBalanceDto> {
    if (!this.credits.isEnabled()) return Promise.resolve({ metered: false });
    return this.credits.getBalance(workspaceId);
  }

  @Doc({
    summary: 'List credit grants',
    description:
      'The grants of the workspace; spent, expired and revoked ones only with `includeClosed`. 404 on an instance that does not meter credits.',
    response: {
      serialization: CreditGrantDto,
      isArray: true,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @WorkspaceAccess('workspace.read')
  @Get('grants')
  async listGrants(
    @WorkspaceId() workspaceId: string,
    @Query() query: ListCreditGrantsQueryDto,
  ): Promise<CreditGrantDto[]> {
    const grants = await this.credits.listGrants(workspaceId, query);
    return grants.map(toCreditGrantDto);
  }

  @Doc({
    summary: 'List credit transactions',
    description:
      'The credit history of the workspace, newest first. 404 on an instance that does not meter credits.',
    response: {
      serialization: CreditTransactionPageDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @WorkspaceAccess('workspace.read')
  @Get('transactions')
  async listTransactions(
    @WorkspaceId() workspaceId: string,
    @Query() query: ListCreditTransactionsQueryDto,
  ): Promise<CreditTransactionPageDto> {
    const page = await this.credits.listTransactions(workspaceId, query);
    return {
      data: page.data.map(toCreditTransactionDto),
      nextCursor: page.nextCursor,
    };
  }

  @Doc({
    summary: 'Get a credit transaction',
    description:
      'One transaction with the grants it moved credits from or to. 404 on an instance that does not meter credits.',
    response: {
      serialization: CreditTransactionDetailDto,
    },
    request: {
      getWorkspaceId: true,
    },
  })
  @UseGuards(WorkspaceCreditsEnabledGuard)
  @WorkspaceAccess('workspace.read')
  @Get('transactions/:id')
  async getTransaction(
    @WorkspaceId() workspaceId: string,
    @Param() { id }: IdQueryParamDto,
  ): Promise<CreditTransactionDetailDto> {
    const transaction = await this.credits.getTransaction(workspaceId, id);
    return {
      ...toCreditTransactionDto(transaction),
      allocations: transaction.allocations.map(({ grantId, amount }) => ({
        grantId,
        amount,
      })),
    };
  }
}
