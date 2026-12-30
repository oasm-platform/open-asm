import { NotFoundError } from '@/common/errors/domain.errors';
import { Injectable } from '@nestjs/common';
import type {
  CreditBalance,
  CreditGrant,
  CreditTransaction,
  CreditTransactionDetail,
  CreditTransactionPage,
  DebitResult,
  RevokedGrant,
  WorkspaceCreditsPort,
} from './workspace-credits.port';

/** The CE default: every workspace has unlimited credits and nothing is written. */
@Injectable()
export class UnmeteredWorkspaceCredits implements WorkspaceCreditsPort {
  isEnabled(): boolean {
    return false;
  }

  getBalance(): Promise<CreditBalance> {
    return Promise.resolve({ metered: false });
  }

  canAfford(): Promise<boolean> {
    return Promise.resolve(true);
  }

  debit(): Promise<DebitResult> {
    return Promise.resolve({ metered: false });
  }

  requestGrant(): Promise<CreditTransaction | null> {
    return Promise.resolve(null);
  }

  requestRefund(): Promise<CreditTransaction | null> {
    return Promise.resolve(null);
  }

  publish(): void {}

  applyNow(): Promise<CreditBalance> {
    return this.getBalance();
  }

  async revokeGrant(): Promise<RevokedGrant> {
    return { balance: await this.getBalance(), creditsRevoked: 0 };
  }

  setAllowance(): Promise<CreditBalance> {
    return this.getBalance();
  }

  listGrants(): Promise<CreditGrant[]> {
    return Promise.resolve([]);
  }

  listTransactions(): Promise<CreditTransactionPage> {
    return Promise.resolve({ data: [], nextCursor: null });
  }

  getTransaction(): Promise<CreditTransactionDetail> {
    return Promise.reject(new NotFoundError());
  }
}
