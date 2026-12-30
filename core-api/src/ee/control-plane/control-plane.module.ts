import { SystemConfigsModule } from '@/modules/admin/system-configs/system-configs.module';
import { Module } from '@nestjs/common';
import { CONTROL_PLANE_MODE, controlPlaneModeProvider } from './control-plane-mode';

@Module({
  imports: [SystemConfigsModule],
  providers: [controlPlaneModeProvider],
  exports: [CONTROL_PLANE_MODE],
})
export class ControlPlaneModule {}
