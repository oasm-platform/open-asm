import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { CanActivate } from '@nestjs/common';
import { WORKSPACE_CREDITS_PORT } from './workspace-credits.port';
import type { WorkspaceCreditsPort } from './workspace-credits.port';

/**
 * Answers 404 on a credit route while nothing is metered. A guard, so that it
 * runs before validation and the password prompt: the route reads as absent.
 */
@Injectable()
export class WorkspaceCreditsEnabledGuard implements CanActivate {
  constructor(
    @Inject(WORKSPACE_CREDITS_PORT)
    private readonly credits: WorkspaceCreditsPort,
  ) {}

  canActivate(): boolean {
    if (!this.credits.isEnabled()) throw new NotFoundException();
    return true;
  }
}
