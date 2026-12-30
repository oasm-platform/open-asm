import { Module } from '@nestjs/common';
import { CreditLedgerService } from './credit-ledger.service';
import { NoopPendingPoster, PENDING_POSTER } from './pending-poster';
import { WorkspaceCreditsService } from './workspace-credits.service';

/** The metered implementation; the core reaches it through the binding only. */
@Module({
  providers: [
    CreditLedgerService,
    { provide: PENDING_POSTER, useClass: NoopPendingPoster },
    WorkspaceCreditsService,
  ],
  exports: [WorkspaceCreditsService],
})
export class EeWorkspaceCreditsModule {}
