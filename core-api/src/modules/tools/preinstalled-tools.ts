import { WorkerType } from '@/common/enums/enum';
import type { EntityManager } from 'typeorm';

/**
 * Installs the preinstalled connectors (manifest `preinstalled: true`) as
 * ordinary `workspace_tools` rows: in one workspace, or in every workspace
 * when `workspaceId` is omitted. One set-based statement; the unique
 * (toolId, workspaceId) index makes it idempotent, and a row the workspace
 * already has (enabled or not) is left as it is.
 */
export async function installPreinstalledTools(
  manager: EntityManager,
  slugs: string[],
  workspaceId?: string,
): Promise<void> {
  if (slugs.length === 0) return;
  const params: unknown[] = [WorkerType.CONNECTOR, slugs];
  if (workspaceId) params.push(workspaceId);
  await manager.query(
    `INSERT INTO "workspace_tools" ("toolId", "workspaceId")
     SELECT t."id", w."id" FROM "tools" t CROSS JOIN "workspaces" w
     WHERE t."type" = $1 AND t."name" = ANY($2)${workspaceId ? ' AND w."id" = $3' : ''}
     ON CONFLICT ("toolId", "workspaceId") DO NOTHING`,
    params,
  );
}
