import { NotFoundError } from '@/common/errors/domain.errors';
import { Injectable } from '@nestjs/common';
import type {
  WorkspacePlanPort,
  WorkspacePlanView,
} from './workspace-plan.port';

/** The CE default: there are no plans and no control plane is ever called. */
@Injectable()
export class DisabledWorkspacePlan implements WorkspacePlanPort {
  isEnabled(): boolean {
    return false;
  }

  refresh(): Promise<WorkspacePlanView> {
    return Promise.reject(new NotFoundError());
  }
}
