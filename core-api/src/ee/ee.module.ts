import { Module } from '@nestjs/common';
import { ControlPlaneModule } from './control-plane/control-plane.module';
import { EeWorkspaceCreditsModule } from './workspace-credits/workspace-credits.module';

/** Root of the commercial features. */
@Module({
  imports: [ControlPlaneModule, EeWorkspaceCreditsModule],
})
export class EeModule {}
