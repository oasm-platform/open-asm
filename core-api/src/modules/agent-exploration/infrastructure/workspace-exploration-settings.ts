import { isNotFound } from '@/common/errors/error-checks';
import { WorkspacesService } from '@/modules/workspaces/workspaces.service';
import { Injectable } from '@nestjs/common';
import { ExplorationSettings } from '../application/exploration-settings';

/**
 * `workspaces.settings.agents.explorationEngine` (default off), read through
 * `WorkspacesService.getAgentSettings`, which owns that JSON. An unknown
 * workspace has the engine off.
 */
@Injectable()
export class WorkspaceExplorationSettings extends ExplorationSettings {
  constructor(private readonly workspaces: WorkspacesService) {
    super();
  }

  async isEnabled(workspaceId: string): Promise<boolean> {
    try {
      return (await this.workspaces.getAgentSettings(workspaceId)).explorationEngine;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }
}
