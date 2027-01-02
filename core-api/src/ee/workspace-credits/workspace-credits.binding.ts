import { UnmeteredWorkspaceCredits } from '@/modules/workspace-credits/unmetered-workspace-credits';
import type { WorkspaceCreditsBinding } from '@/modules/workspace-credits/workspace-credits.module';
import type { WorkspaceCreditsPort } from '@/modules/workspace-credits/workspace-credits.port';
import { CONTROL_PLANE_MODE } from '../control-plane/control-plane-mode';
import type { ControlPlaneMode } from '../control-plane/control-plane-mode';
import { ControlPlaneModule } from '../control-plane/control-plane.module';
import { EeWorkspaceCreditsModule } from './workspace-credits.module';
import { WorkspaceCreditsService } from './workspace-credits.service';

/** Metered in control plane mode, otherwise exactly the CE default. */
export const workspaceCreditsBinding: WorkspaceCreditsBinding = {
  imports: [ControlPlaneModule, EeWorkspaceCreditsModule],
  inject: [CONTROL_PLANE_MODE, WorkspaceCreditsService],
  useFactory: (mode: ControlPlaneMode, metered: WorkspaceCreditsService): WorkspaceCreditsPort =>
    mode.enabled ? metered : new UnmeteredWorkspaceCredits(),
};
