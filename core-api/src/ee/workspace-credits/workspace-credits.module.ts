import { Module } from '@nestjs/common';
import { WorkspaceCreditsService } from './workspace-credits.service';

/** The metered implementation; the core reaches it through the binding only. */
@Module({
  providers: [WorkspaceCreditsService],
  exports: [WorkspaceCreditsService],
})
export class EeWorkspaceCreditsModule {}
