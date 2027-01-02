/**
 * Fixtures of the workspace credit suites.
 *
 * Importing this file turns control plane mode on, so it must be the **first**
 * import of a spec: `ConfigModule` reads the environment while `AppModule` is
 * being imported. Nothing ever calls the URL.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'http';
import type { DataSource } from 'typeorm';
import { periodStart } from '@/ee/workspace-credits/domain/credit-period';
import { cleanupE2eData, createUser, createWorkspace } from './workspace';

process.env.CONTROL_PLANE_API_URL = 'https://control-plane.invalid/api';
process.env.CONTROL_PLANE_SECRET = 'e2e-control-plane-secret-not-a-real-one';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const daysFromNow = (days: number) => new Date(Date.now() + days * MS_PER_DAY);

/** Removes the recorded mode, so that later suites run as CE again. */
export async function removeControlPlaneMode(dataSource: DataSource): Promise<void> {
  await dataSource.query(`UPDATE system_configs SET settings = settings - 'controlPlane'`);
}

/**
 * Creating a workspace gives it a plan and a credit account. Removes the
 * account, so that a spec starts from an unmetered workspace. The plan row
 * stays, so that no cron provisions the workspace again.
 */
export async function forgetCredits(
  dataSource: Pick<DataSource, 'query'>,
  workspaceId: string,
): Promise<void> {
  await dataSource.query(
    `DELETE FROM ee_workspace_credit_allocations WHERE "grantId" IN
       (SELECT id FROM ee_workspace_credit_grants WHERE "workspaceId" = $1)`,
    [workspaceId],
  );
  for (const table of [
    'ee_workspace_credit_grants',
    'ee_workspace_credit_transactions',
    'ee_workspace_credits',
  ]) {
    await dataSource.query(`DELETE FROM ${table} WHERE "workspaceId" = $1`, [workspaceId]);
  }
}

/** Resolves once `condition` holds; for work done by the queue. */
export async function waitFor(
  condition: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('the condition was never met');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export interface TransactionRow {
  id: string;
  workspaceId: string;
  type: string;
  status: string;
  amount: number;
  balanceAfter: number | null;
  idempotencyKey: string;
  sourceTransactionId: string | null;
  grantCategory: string | null;
  grantStartsAt: Date | null;
  grantExpiresAt: Date | null;
  rejectReason: string | null;
  createdAt: Date;
  postedAt: Date | null;
}

export interface GrantRow {
  id: string;
  category: 'plan' | 'bonus';
  amount: number;
  remaining: number;
  startsAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  transactionId: string;
}

/** Workspaces of a suite and reads of their books. */
export function creditBooks(testApp: { server: Server; dataSource: DataSource }) {
  const { server, dataSource } = testApp;
  const workspaceIds: string[] = [];
  const userIds: string[] = [];

  return {
    workspaceIds,

    /** An owner each: one user may only own a handful of workspaces. */
    async newWorkspace(): Promise<string> {
      const user = await createUser(server, { name: 'E2E credits' });
      userIds.push(user.userId);
      const { id } = await createWorkspace(server, user);
      workspaceIds.push(id);
      await forgetCredits(dataSource, id);
      return id;
    },

    transactionsOf(workspaceId: string, type?: string): Promise<TransactionRow[]> {
      return dataSource.query(
        `SELECT * FROM ee_workspace_credit_transactions
          WHERE "workspaceId" = $1 AND ($2::text IS NULL OR type = $2)
          ORDER BY seq`,
        [workspaceId, type ?? null],
      );
    },

    async transaction(id: string): Promise<TransactionRow> {
      const [row] = await dataSource.query<TransactionRow[]>(
        `SELECT * FROM ee_workspace_credit_transactions WHERE id = $1`,
        [id],
      );
      return row;
    },

    grantsOf(workspaceId: string): Promise<GrantRow[]> {
      return dataSource.query(
        `SELECT * FROM ee_workspace_credit_grants WHERE "workspaceId" = $1 ORDER BY seq`,
        [workspaceId],
      );
    },

    async cleanup(): Promise<void> {
      for (const workspaceId of workspaceIds) {
        await forgetCredits(dataSource, workspaceId);
      }
      await dataSource.query(`DELETE FROM ee_workspace_plans WHERE "workspaceId" = ANY($1)`, [
        workspaceIds,
      ]);
      await cleanupE2eData(dataSource, { workspaceIds, userIds });
    },
  };
}

export interface SeededGrant {
  category?: 'plan' | 'bonus';
  amount: number;
  startsAt?: Date;
  expiresAt?: Date;
}

/** A posted grant written as rows, independently of the code under test. */
export async function seedGrant(
  dataSource: Pick<DataSource, 'query'>,
  workspaceId: string,
  grant: SeededGrant,
): Promise<string> {
  const transactionId = randomUUID();
  const grantId = randomUUID();
  const category = grant.category ?? 'bonus';
  const startsAt = grant.startsAt ?? daysFromNow(-1);
  const expiresAt = grant.expiresAt ?? daysFromNow(90);

  await dataSource.query(
    `INSERT INTO ee_workspace_credit_transactions
       (id, "workspaceId", type, status, amount, "balanceAfter", "idempotencyKey",
        "grantCategory", "grantStartsAt", "grantExpiresAt", "postedAt")
     VALUES ($1, $2, 'grant', 'posted', $3, $3, $4, $5, $6, $7, now())`,
    [transactionId, workspaceId, grant.amount, `seed:${grantId}`, category, startsAt, expiresAt],
  );
  await dataSource.query(
    `INSERT INTO ee_workspace_credit_grants
       (id, "workspaceId", category, amount, remaining, "startsAt", "expiresAt", "transactionId")
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7)`,
    [grantId, workspaceId, category, grant.amount, startsAt, expiresAt, transactionId],
  );
  await dataSource.query(
    `INSERT INTO ee_workspace_credit_allocations ("transactionId", "grantId", amount)
     VALUES ($1, $2, $3)`,
    [transactionId, grantId, grant.amount],
  );
  return grantId;
}

/**
 * Time travel for a workspace with one plan grant: the account and that grant
 * now look as if period `index` of `anchor` had been the last one opened.
 */
export async function rewindToPeriod(
  dataSource: DataSource,
  workspaceId: string,
  anchor: Date,
  index: number,
): Promise<void> {
  const start = periodStart(anchor, index);
  const end = periodStart(anchor, index + 1);

  await dataSource.query(
    `UPDATE ee_workspace_credits SET "periodStart" = $2, "periodEnd" = $3
      WHERE "workspaceId" = $1`,
    [workspaceId, start, end],
  );
  await dataSource.query(
    `UPDATE ee_workspace_credit_grants SET "startsAt" = $2, "expiresAt" = $3
      WHERE "workspaceId" = $1 AND category = 'plan'`,
    [workspaceId, start, end],
  );
  await dataSource.query(
    `UPDATE ee_workspace_credit_transactions
        SET "idempotencyKey" = $2, "grantStartsAt" = $3, "grantExpiresAt" = $4
      WHERE "workspaceId" = $1 AND "grantCategory" = 'plan'`,
    [workspaceId, `plan:${start.toISOString()}`, start, end],
  );
}

/**
 * The invariants that must hold after any operation: B1 (a grant holds the sum
 * of its allocations) and B2 (a posted transaction equals the sum of its own,
 * any other has none). Returns the offending ids.
 */
export async function brokenInvariants(
  dataSource: DataSource,
  workspaceIds: string[],
): Promise<{ b1: string[]; b2: string[] }> {
  const b1 = await dataSource.query<{ id: string }[]>(
    `SELECT g.id FROM ee_workspace_credit_grants g
       LEFT JOIN ee_workspace_credit_allocations a ON a."grantId" = g.id
      WHERE g."workspaceId" = ANY($1)
      GROUP BY g.id
     HAVING g.remaining <> COALESCE(SUM(a.amount), 0)`,
    [workspaceIds],
  );
  const b2 = await dataSource.query<{ id: string }[]>(
    `SELECT t.id FROM ee_workspace_credit_transactions t
       LEFT JOIN ee_workspace_credit_allocations a ON a."transactionId" = t.id
      WHERE t."workspaceId" = ANY($1)
      GROUP BY t.id
     HAVING (t.status = 'posted' AND t.amount <> COALESCE(SUM(a.amount), 0))
         OR (t.status <> 'posted' AND COUNT(a."transactionId") > 0)`,
    [workspaceIds],
  );
  return { b1: b1.map((row) => row.id), b2: b2.map((row) => row.id) };
}
