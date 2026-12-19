import { WorkerScope, WorkerType } from '@/common/enums/enum';
import { WorkerInstance } from '@/modules/workers/entities/worker.entity';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

/**
 * Registers a node-mode worker in `workspaceId`, the way a worker started with
 * `--mode node` appears after its Join.
 *
 * Every connector — subfinder, httpx and naabu included — runs in a container
 * on such a worker, so `createNewJob` refuses to plan a connector job in a
 * workspace that has none (`hasConnectorWorker`). Specs that create jobs for a
 * connector seed one; nothing here claims or runs those jobs.
 *
 * `structuredConnectorData` is on because subdomains and http_probe jobs also
 * need a worker that reports their items as structured data, and
 * `singleDataFromFindings` because screenshot jobs need one that takes the
 * image from the connector's finding.
 */
export async function seedConnectorWorker(
  dataSource: DataSource,
  workspaceId: string,
): Promise<WorkerInstance> {
  return dataSource.getRepository(WorkerInstance).save({
    token: randomUUID(),
    name: 'e2e-connector-worker',
    type: WorkerType.BUILT_IN,
    scope: WorkerScope.WORKSPACE,
    workspaceId,
    runMode: 'node',
    structuredConnectorData: true,
    singleDataFromFindings: true,
    // Written from node, like every heartbeat: the column's database default
    // is in the server's zone and reads back shifted on a non-UTC host.
    lastSeenAt: new Date(),
  });
}

/** Removes the workers of a workspace that a spec seeded. */
export async function removeConnectorWorkers(
  dataSource: DataSource,
  workspaceId: string,
): Promise<void> {
  await dataSource.getRepository(WorkerInstance).delete({ workspaceId });
}
