import type {
  WorkspacePlanPort,
  WorkspacePlanView,
} from '@/modules/workspace-plan/workspace-plan.port';
import { Injectable } from '@nestjs/common';

/** Plans of workspaces in control plane mode. */
@Injectable()
export class WorkspacePlanService implements WorkspacePlanPort {
  isEnabled(): boolean {
    return true;
  }

  refresh(): Promise<WorkspacePlanView> {
    return Promise.reject(
      new Error('Refreshing the workspace plan is not implemented yet'),
    );
  }
}
