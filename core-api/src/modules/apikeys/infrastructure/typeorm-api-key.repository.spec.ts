import { IsNull, MoreThan } from 'typeorm';
import { ApiKey } from '../domain/api-key.aggregate';
import { ApiKeyEntity } from '../entities/api-key.entity';
import { toApiKeyEntity } from './api-key.mapper';
import { TypeOrmApiKeyRepository } from './typeorm-api-key.repository';

const NOW = new Date('2026-06-01T12:00:00Z');

const issued = () =>
  ApiKey.issue(
    {
      workspaceId: 'ws-1',
      ownerMemberId: 'member-1',
      ownerUserId: 'user-1',
      name: 'CI',
      scopes: ['asset.read'],
    },
    ['*'],
    ['asset.read'],
    NOW,
  ).apiKey;

/** A row as the joined query returns it: the owner user id comes with it. */
const row = (apiKey: ApiKey): ApiKeyEntity =>
  Object.assign(toApiKeyEntity(apiKey), {
    member: { id: apiKey.ownerMemberId, user: { id: apiKey.ownerUserId } },
  });

function setup() {
  const qb = {
    innerJoin: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(),
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    returning: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    updateEntity: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
    getOne: jest.fn().mockResolvedValue(null),
    getMany: jest.fn().mockResolvedValue([]),
    getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
  };
  const typeorm = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    count: jest.fn().mockResolvedValue(0),
    save: jest.fn().mockResolvedValue(undefined),
  };
  // What runs inside `manager.transaction`: the same repository calls, plus the raw lock query
  const order: string[] = [];
  const tx = {
    query: jest.fn().mockImplementation(() => {
      order.push('lock');
      return Promise.resolve([]);
    }),
    getRepository: jest.fn().mockReturnValue({
      count: typeorm.count.mockImplementation(() => {
        order.push('count');
        return Promise.resolve(0);
      }),
      save: typeorm.save.mockImplementation(() => {
        order.push('save');
        return Promise.resolve(undefined);
      }),
    }),
  };
  const transaction = jest
    .fn()
    .mockImplementation((run: (manager: typeof tx) => Promise<unknown>) => run(tx));
  const repo = new TypeOrmApiKeyRepository({
    ...typeorm,
    manager: { transaction },
  } as never);
  return { repo, typeorm, qb, tx, transaction, order };
}

describe('TypeOrmApiKeyRepository', () => {
  describe('lookups', () => {
    it('returns null for an unknown public id', async () => {
      const { repo, qb } = setup();

      await expect(repo.findByPublicId('abcdefghijkl')).resolves.toBeNull();

      expect(qb.where).toHaveBeenCalledWith('key.publicId = :publicId', {
        publicId: 'abcdefghijkl',
      });
    });

    it('rebuilds the aggregate, owner user included, for a known public id', async () => {
      const { repo, qb } = setup();
      const apiKey = issued();
      qb.getOne.mockResolvedValue(row(apiKey));

      const found = await repo.findByPublicId(apiKey.publicId);

      expect(found?.snapshot()).toEqual(apiKey.snapshot());
      expect(qb.innerJoin).toHaveBeenCalledWith('key.member', 'member');
      expect(qb.innerJoin).toHaveBeenCalledWith('member.user', 'owner');
    });

    it('scopes findById to the workspace', async () => {
      const { repo, qb } = setup();

      await repo.findById('ws-1', 'k-1');

      expect(qb.where).toHaveBeenCalledWith('key.id = :id', { id: 'k-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('key.workspaceId = :workspaceId', {
        workspaceId: 'ws-1',
      });
    });

    it('findByIdUnscoped has no workspace condition', async () => {
      const { repo, qb } = setup();

      await repo.findByIdUnscoped('k-1');

      expect(qb.where).toHaveBeenCalledWith('key.id = :id', { id: 'k-1' });
      expect(qb.andWhere).not.toHaveBeenCalled();
    });
  });

  describe('listByOwner', () => {
    it('lists the keys of one member newest first', async () => {
      const { repo, qb } = setup();
      const apiKey = issued();
      qb.getMany.mockResolvedValue([row(apiKey)]);

      const keys = await repo.listByOwner('ws-1', 'member-1');

      expect(keys.map((key) => key.id)).toEqual([apiKey.id]);
      expect(qb.where).toHaveBeenCalledWith('key.workspaceId = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('key.memberId = :memberId', {
        memberId: 'member-1',
      });
      expect(qb.orderBy).toHaveBeenCalledWith('key.createdAt', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('key.id', 'DESC');
    });
  });

  describe('listByWorkspace', () => {
    it('pages the workspace keys and maps them', async () => {
      const { repo, qb } = setup();
      const apiKey = issued();
      qb.getManyAndCount.mockResolvedValue([[row(apiKey)], 41]);

      const page = await repo.listByWorkspace('ws-1', { page: 3, limit: 10 }, { now: NOW });

      expect(qb.skip).toHaveBeenCalledWith(20);
      expect(qb.take).toHaveBeenCalledWith(10);
      expect(qb.andWhere).not.toHaveBeenCalled();
      expect(page).toMatchObject({ total: 41, page: 3, limit: 10 });
      expect(page.data.map((key) => key.id)).toEqual([apiKey.id]);
    });

    it('orders by createdAt then id, both newest first, so pages never repeat or skip a row', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace('ws-1', { page: 1, limit: 10 }, { now: NOW });

      expect(qb.orderBy).toHaveBeenCalledWith('key.createdAt', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('key.id', 'DESC');
    });

    it('adds no condition beyond the workspace without filters', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace('ws-1', { page: 1, limit: 10 }, { now: NOW });

      expect(qb.where).toHaveBeenCalledWith('key.workspaceId = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).not.toHaveBeenCalled();
    });

    it('filters by member when asked', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace(
        'ws-1',
        { page: 1, limit: 10 },
        { memberId: 'member-7', now: NOW },
      );

      expect(qb.andWhere).toHaveBeenCalledWith('key.memberId = :memberId', {
        memberId: 'member-7',
      });
    });

    it('searches the name or the public id with an escaped contains pattern', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace(
        'ws-1',
        { page: 1, limit: 10 },
        { search: '50%_\\x', now: NOW },
      );

      expect(qb.andWhere).toHaveBeenCalledTimes(1);
      expect(qb.andWhere).toHaveBeenCalledWith(
        "(key.name ILIKE :pattern ESCAPE '\\' OR key.publicId ILIKE :pattern ESCAPE '\\')",
        { pattern: '%50\\%\\_\\\\x%' },
      );
    });

    it('never puts the search text into the SQL string', async () => {
      const { repo, qb } = setup();
      const hostile = "x' OR 1=1 --";

      await repo.listByWorkspace('ws-1', { page: 1, limit: 10 }, { search: hostile, now: NOW });

      const sql = qb.andWhere.mock.calls.map(([text]) => text as string).join(' ');
      expect(sql).not.toContain('OR 1=1');
      expect(qb.andWhere).toHaveBeenCalledWith(expect.any(String), {
        pattern: `%${hostile}%`,
      });
    });

    it('ignores an empty search', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace('ws-1', { page: 1, limit: 10 }, { search: '', now: NOW });

      expect(qb.andWhere).not.toHaveBeenCalled();
    });

    it.each([
      [
        'active',
        [
          '(key.disabledAt IS NULL AND (key.expiresAt IS NULL OR key.expiresAt > :now))',
          { now: NOW },
        ],
      ],
      [
        'disabled',
        [
          '(key.disabledAt IS NOT NULL AND (key.expiresAt IS NULL OR key.expiresAt > :now))',
          { now: NOW },
        ],
      ],
      [
        'expired',
        ['(key.expiresAt IS NOT NULL AND key.expiresAt <= :now)', { now: NOW }],
      ],
    ] as const)('filters the %s status with the given time', async (status, args) => {
      const { repo, qb } = setup();

      await repo.listByWorkspace('ws-1', { page: 1, limit: 10 }, { status, now: NOW });

      expect(qb.andWhere).toHaveBeenCalledTimes(1);
      expect(qb.andWhere).toHaveBeenCalledWith(...args);
    });

    it('combines member, search and status, keeps the order and the page window', async () => {
      const { repo, qb } = setup();
      qb.getManyAndCount.mockResolvedValue([[], 7]);

      const page = await repo.listByWorkspace(
        'ws-1',
        { page: 2, limit: 5 },
        { memberId: 'member-7', search: 'ci', status: 'active', now: NOW },
      );

      expect(qb.andWhere).toHaveBeenCalledTimes(3);
      expect(qb.orderBy).toHaveBeenCalledWith('key.createdAt', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('key.id', 'DESC');
      expect(qb.skip).toHaveBeenCalledWith(5);
      expect(qb.take).toHaveBeenCalledWith(5);
      expect(page).toMatchObject({ total: 7, page: 2, limit: 5 });
    });

    it('keeps a hostile page window inside safe bounds', async () => {
      const { repo, qb } = setup();

      await repo.listByWorkspace('ws-1', { page: -5, limit: 1e9 }, { now: NOW });

      expect(qb.skip).toHaveBeenCalledWith(0);
      expect(qb.take).toHaveBeenCalledWith(100);
    });
  });

  describe('saveWithinActiveLimit', () => {
    const lockQuery = 'SELECT pg_advisory_xact_lock(hashtext($1))';

    it('takes the per-member advisory lock before it counts, in one transaction', async () => {
      const { repo, tx, transaction, order } = setup();

      await repo.saveWithinActiveLimit(issued(), 25, NOW);

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(tx.query).toHaveBeenCalledWith(lockQuery, ['member-1']);
      expect(order).toEqual(['lock', 'count', 'save']);
    });

    it('counts the keys that are not expired, disabled ones included, so enabling never needs a check', async () => {
      const { repo, typeorm } = setup();

      await repo.saveWithinActiveLimit(issued(), 25, NOW);

      expect(typeorm.count).toHaveBeenCalledWith({
        where: [
          { workspaceId: 'ws-1', memberId: 'member-1', expiresAt: IsNull() },
          { workspaceId: 'ws-1', memberId: 'member-1', expiresAt: MoreThan(NOW) },
        ],
      });
    });

    it('saves and answers true below the limit', async () => {
      const { repo, typeorm } = setup();
      typeorm.count.mockResolvedValue(24);
      const apiKey = issued();

      await expect(repo.saveWithinActiveLimit(apiKey, 25, NOW)).resolves.toBe(true);

      expect(typeorm.save).toHaveBeenCalledTimes(1);
      expect((typeorm.save.mock.calls[0][0] as ApiKeyEntity).id).toBe(apiKey.id);
    });

    it('saves nothing and answers false at the limit', async () => {
      const { repo, typeorm } = setup();
      typeorm.count.mockResolvedValue(25);

      await expect(repo.saveWithinActiveLimit(issued(), 25, NOW)).resolves.toBe(false);

      expect(typeorm.save).not.toHaveBeenCalled();
    });
  });

  describe('inserts only', () => {
    it('has no whole-row save for an existing key: a stale copy must not overwrite a disable or an enable', () => {
      const { repo } = setup();

      expect((repo as unknown as { save?: unknown }).save).toBeUndefined();
    });

    it('persists the columns of the aggregate through the limited insert', async () => {
      const { repo, typeorm } = setup();
      const apiKey = issued();

      await repo.saveWithinActiveLimit(apiKey, 25, NOW);

      const saved = typeorm.save.mock.calls[0][0] as ApiKeyEntity;
      expect(saved).toBeInstanceOf(ApiKeyEntity);
      expect(saved).toMatchObject({
        id: apiKey.id,
        memberId: 'member-1',
        secretHash: apiKey.secretHash,
        lastChars: apiKey.lastChars,
      });
    });
  });

  describe('findByIds', () => {
    it('reads the keys among the ids, limited to the workspace, joined like every read', async () => {
      const { repo, qb } = setup();
      qb.getMany.mockResolvedValue([row(issued())]);

      const found = await repo.findByIds('ws-1', ['k-1', 'k-2']);

      expect(found).toHaveLength(1);
      expect(qb.where).toHaveBeenCalledWith('key.workspaceId = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('key.id IN (:...ids)', { ids: ['k-1', 'k-2'] });
      expect(qb.innerJoin).toHaveBeenCalledWith('key.member', 'member');
    });

    it('asks nothing for an empty list', async () => {
      const { repo, qb } = setup();

      await expect(repo.findByIds('ws-1', [])).resolves.toEqual([]);
      expect(qb.getMany).not.toHaveBeenCalled();
    });
  });

  describe('setDisabledMany', () => {
    const ids = ['k-1', 'k-2'];

    it('disables with ONE UPDATE limited to the workspace, the ids and keys not disabled yet, and returns the changed ids', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 1, raw: [{ id: 'k-2' }] });

      const changed = await repo.setDisabledMany('ws-1', ids, {
        disabled: true,
        byUserId: 'user-9',
        at: NOW,
      });

      expect(changed).toEqual(['k-2']);
      expect(qb.update).toHaveBeenCalledWith(ApiKeyEntity);
      expect(qb.set).toHaveBeenCalledWith({ disabledAt: NOW, disabledById: 'user-9' });
      expect(qb.where).toHaveBeenCalledWith('"workspaceId" = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('"id" = ANY(CAST(:ids AS uuid[]))', { ids });
      expect(qb.andWhere).toHaveBeenCalledWith('"disabledAt" IS NULL');
      expect(qb.returning).toHaveBeenCalledWith('"id"');
      expect(qb.execute).toHaveBeenCalledTimes(1);
    });

    it('enables with ONE UPDATE that only touches disabled keys that have not expired at the given time', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 2, raw: [{ id: 'k-1' }, { id: 'k-2' }] });

      const changed = await repo.setDisabledMany('ws-1', ids, { disabled: false, at: NOW });

      expect(changed).toEqual(['k-1', 'k-2']);
      expect(qb.set).toHaveBeenCalledWith({ disabledAt: null, disabledById: null });
      expect(qb.where).toHaveBeenCalledWith('"workspaceId" = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('"id" = ANY(CAST(:ids AS uuid[]))', { ids });
      expect(qb.andWhere).toHaveBeenCalledWith('"disabledAt" IS NOT NULL');
      expect(qb.andWhere).toHaveBeenCalledWith(
        '("expiresAt" IS NULL OR "expiresAt" > :now)',
        { now: NOW },
      );
    });

    it('never writes the other columns', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ raw: [] });

      await repo.setDisabledMany('ws-1', ids, { disabled: true, byUserId: 'user-9', at: NOW });
      await repo.setDisabledMany('ws-1', ids, { disabled: false, at: NOW });

      for (const [values] of qb.set.mock.calls as [Record<string, unknown>][]) {
        expect(Object.keys(values).sort()).toEqual(['disabledAt', 'disabledById']);
      }
    });

    it('answers no ids when no row changed (already so, expired, or not in the workspace)', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 0, raw: [] });

      await expect(
        repo.setDisabledMany('ws-1', ids, { disabled: true, byUserId: 'user-9', at: NOW }),
      ).resolves.toEqual([]);
    });

    it('refuses to disable without saying who does it, and issues no statement', async () => {
      const { repo, qb } = setup();

      await expect(
        repo.setDisabledMany('ws-1', ids, { disabled: true, at: NOW }),
      ).rejects.toThrow('byUserId is required');
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('changes nothing for an empty list, and issues no statement', async () => {
      const { repo, qb } = setup();

      await expect(
        repo.setDisabledMany('ws-1', [], { disabled: false, at: NOW }),
      ).resolves.toEqual([]);
      expect(qb.execute).not.toHaveBeenCalled();
    });
  });

  describe('deleteMany', () => {
    it('is ONE DELETE limited to the workspace and the ids, and returns the deleted ids', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 1, raw: [{ id: 'k-1' }] });

      const deleted = await repo.deleteMany('ws-1', ['k-1', 'k-2']);

      expect(deleted).toEqual(['k-1']);
      expect(qb.delete).toHaveBeenCalledTimes(1);
      expect(qb.from).toHaveBeenCalledWith(ApiKeyEntity);
      expect(qb.where).toHaveBeenCalledWith('"workspaceId" = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('"id" = ANY(CAST(:ids AS uuid[]))', {
        ids: ['k-1', 'k-2'],
      });
      expect(qb.returning).toHaveBeenCalledWith('"id"');
      expect(qb.execute).toHaveBeenCalledTimes(1);
    });

    it('answers no ids when nothing was deleted (gone, or in another workspace)', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 0, raw: [] });

      await expect(repo.deleteMany('ws-1', ['k-1'])).resolves.toEqual([]);
    });

    it('treats a driver answer without rows as nothing deleted', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({});

      await expect(repo.deleteMany('ws-1', ['k-1'])).resolves.toEqual([]);
    });

    it('deletes nothing for an empty list, and issues no statement', async () => {
      const { repo, qb } = setup();

      await expect(repo.deleteMany('ws-1', [])).resolves.toEqual([]);
      expect(qb.execute).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('is one UPDATE of the name only when only the name is given', async () => {
      const { repo, qb } = setup();

      const changed = await repo.update('ws-1', 'k-1', { name: 'deploy' });

      expect(changed).toBe(true);
      expect(qb.update).toHaveBeenCalledWith(ApiKeyEntity);
      expect(qb.set).toHaveBeenCalledWith({ name: 'deploy' });
      expect(qb.where).toHaveBeenCalledWith('"id" = :id', { id: 'k-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('"workspaceId" = :workspaceId', {
        workspaceId: 'ws-1',
      });
    });

    it('writes the scopes only when only the scopes are given', async () => {
      const { repo, qb } = setup();

      await repo.update('ws-1', 'k-1', { scopes: ['asset.read'] });

      expect(qb.set).toHaveBeenCalledWith({ scopes: ['asset.read'] });
    });

    it('writes both in one statement', async () => {
      const { repo, qb } = setup();

      await repo.update('ws-1', 'k-1', { name: 'deploy', scopes: ['asset.read'] });

      expect(qb.set).toHaveBeenCalledTimes(1);
      expect(qb.set).toHaveBeenCalledWith({ name: 'deploy', scopes: ['asset.read'] });
    });

    it('has no state condition and never writes disabled*, lastUsedAt or expiresAt: it cannot undo a disable', async () => {
      const { repo, qb } = setup();

      await repo.update('ws-1', 'k-1', { name: 'deploy', scopes: ['asset.read'] });

      const conditions = [
        ...qb.where.mock.calls.map(([text]) => text as string),
        ...qb.andWhere.mock.calls.map(([text]) => text as string),
      ].join(' ');
      expect(conditions).not.toContain('disabledAt');
      expect(conditions).not.toContain('expiresAt');
      const written = Object.keys(qb.set.mock.calls[0][0] as object);
      expect(written).not.toEqual(expect.arrayContaining(['lastUsedAt']));
      expect(written).not.toEqual(expect.arrayContaining(['disabledAt']));
    });

    it('refuses an empty patch instead of issuing an UPDATE with nothing to set', async () => {
      const { repo, qb } = setup();

      await expect(repo.update('ws-1', 'k-1', {})).rejects.toThrow('Nothing to update');
      expect(qb.execute).not.toHaveBeenCalled();
    });

    it('answers false when no row changed', async () => {
      const { repo, qb } = setup();
      qb.execute.mockResolvedValue({ affected: 0 });

      await expect(repo.update('ws-1', 'k-1', { name: 'deploy' })).resolves.toBe(false);
    });
  });

  describe('no revoke', () => {
    it('has neither revoke nor rename any more', () => {
      const { repo } = setup();

      expect((repo as unknown as { revoke?: unknown }).revoke).toBeUndefined();
      expect((repo as unknown as { rename?: unknown }).rename).toBeUndefined();
    });
  });

  describe('no single-id lifecycle writes', () => {
    it('changes and deletes keys only through setDisabledMany and deleteMany', () => {
      const { repo } = setup();

      expect((repo as unknown as { setDisabled?: unknown }).setDisabled).toBeUndefined();
      expect((repo as unknown as { delete?: unknown }).delete).toBeUndefined();
    });
  });

  describe('touchLastUsed', () => {
    it('is one conditional UPDATE that only moves lastUsedAt forward past the threshold', async () => {
      const { repo, qb } = setup();
      const notBefore = new Date(NOW.getTime() - 60_000);

      await repo.touchLastUsed('ws-1', 'k-1', NOW, notBefore);

      expect(qb.update).toHaveBeenCalledWith(ApiKeyEntity);
      expect(qb.set).toHaveBeenCalledWith({ lastUsedAt: NOW });
      expect(qb.where).toHaveBeenCalledWith('"id" = :id', { id: 'k-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('"workspaceId" = :workspaceId', {
        workspaceId: 'ws-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith(
        '("lastUsedAt" IS NULL OR "lastUsedAt" < :notBefore)',
        { notBefore },
      );
      expect(qb.execute).toHaveBeenCalledTimes(1);
    });
  });
});
