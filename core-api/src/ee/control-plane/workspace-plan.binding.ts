import { DisabledWorkspacePlan } from '@/modules/workspace-plan/disabled-workspace-plan';
import type { WorkspacePlanBinding } from '@/modules/workspace-plan/workspace-plan.module';
import type { WorkspacePlanPort } from '@/modules/workspace-plan/workspace-plan.port';
import { CONTROL_PLANE_MODE } from './control-plane-mode';
import type { ControlPlaneMode } from './control-plane-mode';
import { ControlPlaneModule } from './control-plane.module';
import { WorkspacePlanService } from './workspace-plan.service';

/** The control plane's plans in control plane mode, otherwise the CE default. */
export const workspacePlanBinding: WorkspacePlanBinding = {
  imports: [ControlPlaneModule],
  inject: [CONTROL_PLANE_MODE, WorkspacePlanService],
  useFactory: (
    mode: ControlPlaneMode,
    plans: WorkspacePlanService,
  ): WorkspacePlanPort => (mode.enabled ? plans : new DisabledWorkspacePlan()),
};
