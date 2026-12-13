import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ExplorationSettings } from '../application/exploration-settings';

/**
 * Reads `workspaces.settings.agents.explorationEngine` (default off). The
 * workspaces module does not expose this key yet (`getAgentSettings` only
 * returns `httpLogTlsIntercept`), so this is a single-column read; switch to
 * `WorkspacesService.getAgentSettings` once its DTO carries the flag.
 */
@Injectable()
export class WorkspaceExplorationSettings extends ExplorationSettings {
  constructor(private readonly dataSource: DataSource) {
    super();
  }

  async isEnabled(workspaceId: string): Promise<boolean> {
    const rows = await this.dataSource.query<Array<{ enabled: string | null }>>(
      `SELECT settings #>> '{agents,explorationEngine}' AS enabled FROM workspaces WHERE id = $1`,
      [workspaceId],
    );
    return rows[0]?.enabled === 'true';
  }
}
