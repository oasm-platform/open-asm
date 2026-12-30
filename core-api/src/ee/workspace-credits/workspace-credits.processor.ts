import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CONTROL_PLANE_MODE } from '../control-plane/control-plane-mode';
import type { ControlPlaneMode } from '../control-plane/control-plane-mode';
import { CreditApplierService } from './credit-applier.service';
import { WorkspaceCreditsQueue, type CreditJobData } from './workspace-credits.queue';

/** Starts the queue in control plane mode and runs its jobs. */
@Injectable()
export class WorkspaceCreditsProcessor implements OnApplicationBootstrap {
  constructor(
    @Inject(CONTROL_PLANE_MODE) private readonly mode: ControlPlaneMode,
    private readonly config: ConfigService,
    private readonly queue: WorkspaceCreditsQueue,
    private readonly applier: CreditApplierService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.mode.enabled) return;
    this.queue.start(this.config.get<string>('REDIS_URL'), (job) => this.process(job));
  }

  process(job: { data: CreditJobData }): Promise<void> {
    return this.applier.applyPending(job.data.workspaceId);
  }
}
