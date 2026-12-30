import { SystemConfigsModule } from '@/modules/admin/system-configs/system-configs.module';
import { Module } from '@nestjs/common';
import { CONTROL_PLANE_MODE, controlPlaneModeProvider } from './control-plane-mode';
import { ControlPlaneClient } from './control-plane.client';
import { WorkspacePlanService } from './workspace-plan.service';

@Module({
  imports: [SystemConfigsModule],
  providers: [
    controlPlaneModeProvider,
    ControlPlaneClient,
    WorkspacePlanService,
  ],
  exports: [CONTROL_PLANE_MODE, ControlPlaneClient, WorkspacePlanService],
})
export class ControlPlaneModule {}
