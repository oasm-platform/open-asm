import { NotFoundError } from '@/common/errors/domain.errors';
import type { EntityManager } from 'typeorm';
import { UnmeteredWorkspaceCredits } from './unmetered-workspace-credits';
import type { WorkspaceCreditsPort } from './workspace-credits.port';

const workspaceId = '0b7d3f0a-6f0e-4f4e-9d5a-1c2b3a4d5e6f';

/** Fails on any use, so a single query through it fails the test. */
const untouchableManager = () => {
  const touched: PropertyKey[] = [];
  const manager = new Proxy({} as EntityManager, {
    get: (_target, property) => {
      touched.push(property);
      throw new Error(`EntityManager.${String(property)} was used`);
    },
  });
  return { manager, touched };
};

describe('UnmeteredWorkspaceCredits', () => {
  const credits: WorkspaceCreditsPort = new UnmeteredWorkspaceCredits();

  it('is not enabled', () => {
    expect(credits.isEnabled()).toBe(false);
  });

  it('debits nothing and runs no query', async () => {
    const { manager, touched } = untouchableManager();

    await expect(
      credits.debit(manager, {
        workspaceId,
        amount: 1_000_000_000,
        idempotencyKey: 'run-1',
        reason: 'nuclei',
      }),
    ).resolves.toEqual({ metered: false });
    expect(touched).toEqual([]);
  });

  it('records no grant and no refund', async () => {
    const { manager, touched } = untouchableManager();

    await expect(
      credits.requestGrant(manager, {
        workspaceId,
        amount: 100,
        category: 'bonus',
        expiresInDays: 30,
        idempotencyKey: 'gift-1',
        reason: 'gift',
        actorId: null,
      }),
    ).resolves.toBeNull();
    await expect(
      credits.requestRefund(manager, {
        workspaceId,
        sourceTransactionId: workspaceId,
        amount: 1,
        idempotencyKey: 'refund-1',
        reason: 'job failed',
        actorId: null,
      }),
    ).resolves.toBeNull();
    expect(touched).toEqual([]);
  });

  it('affords any amount and reports no balance', async () => {
    await expect(credits.canAfford(workspaceId, 1_000_000_000)).resolves.toBe(true);
    await expect(credits.getBalance(workspaceId)).resolves.toEqual({ metered: false });
    await expect(credits.applyNow(workspaceId)).resolves.toEqual({ metered: false });
    expect(() => credits.publish(workspaceId)).not.toThrow();
  });

  it('changes no allowance and revokes nothing', async () => {
    const { manager, touched } = untouchableManager();

    await expect(
      credits.setAllowance({
        workspaceId,
        monthlyAllowance: 500,
        actorId: null,
        manager,
      }),
    ).resolves.toEqual({ metered: false });
    await expect(
      credits.revokeGrant({ workspaceId, grantId: workspaceId, actorId: null }),
    ).resolves.toEqual({ balance: { metered: false }, creditsRevoked: 0 });
    expect(touched).toEqual([]);
  });

  it('has no grants and no history', async () => {
    await expect(credits.listGrants(workspaceId, {})).resolves.toEqual([]);
    await expect(credits.listTransactions(workspaceId, {})).resolves.toEqual({
      data: [],
      nextCursor: null,
    });
    await expect(credits.getTransaction(workspaceId, workspaceId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
