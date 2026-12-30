import { Module } from '@nestjs/common';
import { ControlPlaneModule } from '../control-plane/control-plane.module';
import { CreditApplierService } from './credit-applier.service';
import { CreditHistoryService } from './credit-history.service';
import { CreditLedgerService } from './credit-ledger.service';
import { CreditOutboxService } from './credit-outbox.service';
import { PENDING_POSTER } from './pending-poster';
import { WorkspaceCreditsCrons } from './workspace-credits.crons';
import { WorkspaceCreditsProcessor } from './workspace-credits.processor';
import { WorkspaceCreditsQueue } from './workspace-credits.queue';
import { WorkspaceCreditsService } from './workspace-credits.service';

/**
 * The metered implementation and what runs on its own (queue worker, crons).
 * The core reaches it through the binding only.
 */
@Module({
  imports: [ControlPlaneModule],
  providers: [
    CreditLedgerService,
    CreditOutboxService,
    CreditApplierService,
    CreditHistoryService,
    WorkspaceCreditsQueue,
    WorkspaceCreditsProcessor,
    WorkspaceCreditsCrons,
    { provide: PENDING_POSTER, useExisting: CreditApplierService },
    WorkspaceCreditsService,
  ],
  exports: [WorkspaceCreditsService, CreditLedgerService],
})
export class EeWorkspaceCreditsModule {}
