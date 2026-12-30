import type {
  CreditBalance,
  CreditGrant,
  CreditTransaction,
  CreditTransactionDetail,
  CreditTransactionPage,
  DebitResult,
  WorkspaceCreditsPort,
} from '@/modules/workspace-credits/workspace-credits.port';
import { Injectable } from '@nestjs/common';

const notImplemented = (operation: keyof WorkspaceCreditsPort) =>
  new Error(`Metered workspace credits: ${operation} is not implemented yet`);

/** The metered port, used in control plane mode. Only its shell so far. */
@Injectable()
export class WorkspaceCreditsService implements WorkspaceCreditsPort {
  isEnabled(): boolean {
    return true;
  }

  getBalance(): Promise<CreditBalance> {
    return Promise.reject(notImplemented('getBalance'));
  }

  canAfford(): Promise<boolean> {
    return Promise.reject(notImplemented('canAfford'));
  }

  debit(): Promise<DebitResult> {
    return Promise.reject(notImplemented('debit'));
  }

  requestGrant(): Promise<CreditTransaction | null> {
    return Promise.reject(notImplemented('requestGrant'));
  }

  requestRefund(): Promise<CreditTransaction | null> {
    return Promise.reject(notImplemented('requestRefund'));
  }

  publish(): void {
    throw notImplemented('publish');
  }

  applyNow(): Promise<CreditBalance> {
    return Promise.reject(notImplemented('applyNow'));
  }

  revokeGrant(): Promise<CreditBalance> {
    return Promise.reject(notImplemented('revokeGrant'));
  }

  setAllowance(): Promise<CreditBalance> {
    return Promise.reject(notImplemented('setAllowance'));
  }

  listGrants(): Promise<CreditGrant[]> {
    return Promise.reject(notImplemented('listGrants'));
  }

  listTransactions(): Promise<CreditTransactionPage> {
    return Promise.reject(notImplemented('listTransactions'));
  }

  getTransaction(): Promise<CreditTransactionDetail> {
    return Promise.reject(notImplemented('getTransaction'));
  }
}
