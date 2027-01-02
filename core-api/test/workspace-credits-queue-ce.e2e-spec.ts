/**
 * Without control plane mode the metered code is loaded but idle: no queue, no
 * worker, no Redis key, and the crons write nothing.
 */
import { WorkspaceCreditsCrons } from '@/ee/workspace-credits/workspace-credits.crons';
import { WorkspaceCreditsQueue } from '@/ee/workspace-credits/workspace-credits.queue';
import { UnmeteredWorkspaceCredits } from '@/modules/workspace-credits/unmetered-workspace-credits';
import { WORKSPACE_CREDITS_PORT } from '@/modules/workspace-credits/workspace-credits.port';
import { RedisLockService } from '@/services/redis/distributed-lock.service';
import { RedisService } from '@/services/redis/redis.service';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import type { TestApp } from './helpers/app';
import { cleanupE2eData, createUser, createWorkspace } from './helpers/workspace';

// Blank beats whatever `.env` holds; read while AppModule is being imported
process.env.CONTROL_PLANE_API_URL = '';
process.env.CONTROL_PLANE_SECRET = '';

const QUEUE_KEYS = 'bull:workspace-credits:*';

describe('workspace credits without control plane mode (e2e)', () => {
  let testApp: TestApp;
  let dataSource: DataSource;
  let redis: RedisService['client'];
  let close: () => Promise<void>;
  const workspaceIds: string[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    const helpers = await import('./helpers/app');
    const { dataSourceOptions } = await import('@/database/database-config');
    // A suite that was interrupted may have left the mode recorded
    const setup = new DataSource({
      ...dataSourceOptions,
      database: process.env.POSTGRES_DB,
      cache: false,
      logger: undefined,
      logging: false,
    } as ConstructorParameters<typeof DataSource>[0]);
    await setup.initialize();
    await setup.query(`UPDATE system_configs SET settings = settings - 'controlPlane'`);
    await setup.destroy();
    const { default: Redis } = await import('ioredis');
    const before = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    const left = await before.keys(QUEUE_KEYS);
    if (left.length > 0) await before.del(...left);
    await before.quit();

    testApp = await helpers.createTestApp();
    dataSource = testApp.dataSource;
    redis = testApp.app.get(RedisService, { strict: false }).client;
    close = () => helpers.closeTestApp(testApp.app);
  });

  afterAll(async () => {
    if (!testApp) return;
    for (const table of ['grants', 'transactions']) {
      await dataSource.query(
        `DELETE FROM ee_workspace_credit_${table} WHERE "workspaceId" = ANY($1)`,
        [workspaceIds],
      );
    }
    await cleanupE2eData(dataSource, { workspaceIds, userIds });
    await close();
  });

  it('creates no queue, no worker and no Redis key', async () => {
    const port = testApp.app.get<unknown>(WORKSPACE_CREDITS_PORT, { strict: false });
    const queue = testApp.app.get(WorkspaceCreditsQueue, { strict: false });

    expect(port).toBeInstanceOf(UnmeteredWorkspaceCredits);
    expect(queue.isRunning).toBe(false);
    queue.publish(randomUUID());
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await redis.keys(QUEUE_KEYS)).toEqual([]);
  });

  it('runs no cron: nothing is locked and nothing is written', async () => {
    const user = await createUser(testApp.server);
    userIds.push(user.userId);
    const { id: workspaceId } = await createWorkspace(testApp.server, user);
    workspaceIds.push(workspaceId);
    // What the crons would act on if they ran
    await dataSource.query(
      `INSERT INTO ee_workspace_credits
         ("workspaceId", "monthlyAllowance", "periodAnchor", "periodStart", "periodEnd")
       VALUES ($1, 10, now() - interval '70 days', now() - interval '70 days',
               now() - interval '40 days')`,
      [workspaceId],
    );
    await dataSource.query(
      `INSERT INTO ee_workspace_credit_transactions
         (id, "workspaceId", type, status, amount, "idempotencyKey", "createdAt")
       VALUES ($1, $2, 'grant', 'pending', 5, 'ce', now() - interval '1 hour')`,
      [randomUUID(), workspaceId],
    );
    const books = () =>
      Promise.all(
        ['ee_workspace_credits', 'ee_workspace_credit_grants', 'ee_workspace_credit_transactions']
          .map((table) =>
            dataSource.query<unknown[]>(`SELECT * FROM ${table} WHERE "workspaceId" = $1`, [
              workspaceId,
            ]),
          ),
      );
    const before = await books();
    const crons = testApp.app.get(WorkspaceCreditsCrons, { strict: false });
    const lock = jest.spyOn(RedisLockService.current, 'withLock');

    await crons.republishPending();
    await crons.sweep();
    expect(await crons.reconcile()).toBeUndefined();

    expect(lock).not.toHaveBeenCalled();
    expect(await books()).toEqual(before);
    expect(await redis.keys(QUEUE_KEYS)).toEqual([]);
  });
});
