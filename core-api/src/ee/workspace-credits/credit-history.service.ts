/** Reads of the history of one workspace. */
import { NotFoundError } from '@/common/errors/domain.errors';
import {
  DEFAULT_CREDIT_PAGE_SIZE,
  MAX_CREDIT_PAGE_SIZE,
} from '@/modules/workspace-credits/dto/workspace-credits.dto';
import type {
  CreditTransactionDetail,
  CreditTransactionPage,
  ListTransactionsQuery,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { decodeCreditCursor, encodeCreditCursor } from './credit-cursor';
import { toCreditTransaction } from './credit-mappers';
import { WorkspaceCreditAllocation } from './entities/workspace-credit-allocation.entity';
import { WorkspaceCreditTransaction } from './entities/workspace-credit-transaction.entity';

@Injectable()
export class CreditHistoryService {
  constructor(private readonly dataSource: DataSource) {}

  /**
   * Newest first, in the order the rows were written. Keyed on `seq`, so rows
   * added while paging neither repeat nor shift the pages. `from` and `to` are
   * both inclusive.
   */
  async listTransactions(
    workspaceId: string,
    query: ListTransactionsQuery,
  ): Promise<CreditTransactionPage> {
    const { type, status, from, to, cursor } = query;
    const limit = Math.min(
      Math.max(Math.trunc(query.limit ?? DEFAULT_CREDIT_PAGE_SIZE), 1),
      MAX_CREDIT_PAGE_SIZE,
    );
    const builder = this.dataSource.manager
      .createQueryBuilder(WorkspaceCreditTransaction, 'transaction')
      .where('transaction.workspaceId = :workspaceId', { workspaceId })
      .orderBy('transaction.seq', 'DESC')
      // One more tells whether there is a next page
      .limit(limit + 1);
    if (type) builder.andWhere('transaction.type = :type', { type });
    if (status) builder.andWhere('transaction.status = :status', { status });
    if (from) builder.andWhere('transaction.createdAt >= :from', { from });
    if (to) builder.andWhere('transaction.createdAt <= :to', { to });
    if (cursor !== undefined) {
      builder.andWhere('transaction.seq < :seq', { seq: decodeCreditCursor(cursor) });
    }

    const rows = await builder.getMany();
    const page = rows.slice(0, limit);
    return {
      data: page.map(toCreditTransaction),
      nextCursor:
        rows.length > limit ? encodeCreditCursor(page[page.length - 1].seq) : null,
    };
  }

  async getTransaction(workspaceId: string, id: string): Promise<CreditTransactionDetail> {
    const { manager } = this.dataSource;
    const transaction = await manager.findOneBy(WorkspaceCreditTransaction, {
      id,
      workspaceId,
    });
    if (!transaction) throw new NotFoundError();

    const allocations = await manager.find(WorkspaceCreditAllocation, {
      where: { transactionId: transaction.id },
      order: { amount: 'ASC', grantId: 'ASC' },
    });
    return {
      ...toCreditTransaction(transaction),
      allocations: allocations.map(({ grantId, amount }) => ({ grantId, amount })),
    };
  }
}
